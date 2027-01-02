import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import type { Bridge } from "./ghostly/bridge.ts";
import { type ProjectStore } from "./projects.ts";
import type { Db } from "./state.ts";
import { SwitchError, type Switch, type SwitchState, type SwitchStore } from "./switches.ts";
import type { GuestControl } from "./guests.ts";
import { isVoiceLine } from "./voice-line.ts";

/**
 * Project chats (0.4.0 P3 D1–D8). A project chat is its own wired conversation: a new Ghostly chat between Mainiak's
 * work identity and the owner, wired to the owner in NanoClaw (D1). The server owns the mapping chat → project, owner.
 * Also here: the sidebar drag order (D3) and project archive, rename and delete (D4), which touch chats and switches.
 */

export interface ProjectChat {
  id: string;
  project: string;
  owner: string;
  name: string;
  agentChat: string;
  archived: boolean;
  createdAt: number;
}

/** What the store needs from Ghostly and NanoClaw. Fakes in tests; `ghostlyChats` on the host. */
export interface ChatControl {
  /** A new chat between the work identity and the owner: returns both sides' chat ids. */
  open(owner: string, name: string): Promise<{ chat: string; agentChat: string }>;
  wire(owner: string, agentChat: string, name: string): Promise<void>;
  unwire(owner: string, agentChat: string): Promise<void>;
  rename(chat: string, name: string): Promise<void>;
  /** Deletes the chat and its history on both sides, for good (D2). */
  remove(owner: string, chat: string, agentChat: string): Promise<void>;
  send(chat: string, text: string): Promise<void>;
  /** Latest message time per work-identity chat id, for sorting (D3). */
  lastMessages(): Promise<Map<string, number>>;
  /** Messages of a chat, the work identity's own marked `mine`; without it the kickoff is never repeated. */
  history?(chat: string, limit: number): Promise<Array<{ mine: boolean; text: string; file?: boolean }>>;
}

/** 0.5.1: how long the owner has to answer the kickoff before it goes out once more. */
export const KICKOFF_WAIT = 45_000;
/** 1.0.0 item 13: the kickoff's fixed opening, and the line before what he wrote while the chat was connecting. */
const KICKOFF_OPENING = "Project chat opened:";
const KICKOFF_ALSO = "Also sent while this chat was connecting:";

export class ChatError extends Error {}

const STATE_TEXT: Record<SwitchState, string> = { direct: "Direct", approval: "Approval", readonly: "Read-only", off: "Off" };

/** D6: bare facts. The owner replies in one line (D5). */
export function kickoffText(chat: string, project: string, state: SwitchState, others: Array<{ agent: string; state: SwitchState }>): string {
  const on = others.filter((o) => o.state !== "off");
  return [
    `${KICKOFF_OPENING} "${chat}".`,
    `Project: ${project} (files at /workspace/extra/projects/${project}).`,
    `Your access: ${STATE_TEXT[state]}.`,
    `Also switched on: ${on.length ? on.map((o) => `${o.agent} (${STATE_TEXT[o.state]})`).join(", ") : "nobody"}.`,
    "Reply in one line to confirm.",
  ].join("\n");
}

export class ChatStore extends EventEmitter {
  private readonly db: Db;
  private readonly control: ChatControl;
  private readonly switches: SwitchStore;
  private readonly projects: ProjectStore;
  private readonly now: () => number;
  /** The owner is in a turn now: the kickoff arrived, so it is not sent again. */
  working: (agent: string) => boolean = () => false;

  private lastKnown: ReadonlyMap<string, number> = new Map();

  /** Updates whose one chat is being opened now. */
  private readonly opening = new Set<string>();

  constructor(db: Db, control: ChatControl, switches: SwitchStore, projects: ProjectStore, now: () => number = Date.now) {
    super();
    this.db = db;
    this.control = control;
    this.switches = switches;
    this.projects = projects;
    this.now = now;
  }

  list(project?: string): ProjectChat[] {
    const rows = (project
      ? this.db.prepare("SELECT * FROM project_chats WHERE project = ? ORDER BY created_at").all(project)
      : this.db.prepare("SELECT * FROM project_chats ORDER BY created_at").all()) as Array<Record<string, unknown>>;
    return rows.map(toChat);
  }

  get(id: string): ProjectChat {
    const row = this.db.prepare("SELECT * FROM project_chats WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new ChatError(`no project chat "${id}"`);
    return toChat(row);
  }

  /**
   * A top-level project's main chat: the one its row opens. The first open chat becomes it and keeps the place, so only
   * archiving or deleting the project archives or deletes it. Null for an update, or while there is no open chat.
   */
  mainOf(project: string): string | null {
    const kept = this.db.prepare("SELECT id FROM project_chats WHERE project = ? AND main = 1 ORDER BY created_at").get(project) as { id: string } | undefined;
    if (kept) return kept.id;
    const p = this.projects.list().find((x) => x.name === project);
    if (!p || p.parent) return null;
    // In an archived project, the chats that were open when it was archived count as open.
    const row = this.db.prepare("SELECT switches FROM archived_projects WHERE project = ?").get(project) as { switches: string } | undefined;
    const open = new Set(row ? (JSON.parse(row.switches) as { chats: string[] }).chats : []);
    const first = this.list(project).find((c) => !c.archived || open.has(c.id));
    if (!first) return null;
    this.db.prepare("UPDATE project_chats SET main = 1 WHERE id = ?").run(first.id);
    return first.id;
  }

  /** What a chat is called on screen: a main chat goes by its project's name, so it is only "Main chat" here. */
  label(chat: ProjectChat): string {
    return this.mainOf(chat.project) === chat.id ? "Main chat" : chat.name;
  }

  private refuseMain(c: ProjectChat, verb: string): void {
    if (this.mainOf(c.project) === c.id) throw new ChatError(`the main chat stays with its project; ${verb} ${c.project} instead`);
  }

  /** Names of the agent's open (not archived) chats in a project: the P2 Off and remove confirmations name them. */
  owned(project: string, agent: string): string[] {
    return this.list(project).filter((c) => c.owner === agent && !c.archived).map((c) => this.label(c));
  }

  /** P2 D11: a chat is frozen while its owner is Off or out of the project. Readable, no new messages. */
  frozen(chat: ProjectChat): boolean {
    // A project whose folder vanished outside the app must not break the sidebar: its chats read as frozen.
    try {
      const state = this.switches.state(chat.project, chat.owner);
      return state === null || state === "off";
    } catch (err) {
      if (err instanceof SwitchError) return true;
      throw err;
    }
  }

  /** 5.2: only agents switched on for the project may own a chat (PRD D28, D29). */
  async create(project: string, owner: string, name: string): Promise<ProjectChat> {
    const clean = name.trim();
    if (!clean) throw new ChatError("a chat needs a name");
    if (clean.length > 80) throw new ChatError("chat names are 80 characters at most");
    if (this.isArchived(project)) throw new ChatError(`${project} is archived`);
    const header = this.switches.list(project);
    const me = header.find((s) => s.agent === owner);
    if (!me || me.state === "off") throw new ChatError(`${owner} is not switched on for ${project}`);
    // 1.0.0 item 18: an update has exactly one chat, archived or not. Updates that already had several keep them.
    if (!this.projects.list().find((p) => p.name === project)?.parent) return this.open(project, owner, clean, me.state, header);
    if (this.opening.has(project) || this.list(project).length) throw new ChatError(`${project} already has its chat`);
    this.opening.add(project);
    try { return await this.open(project, owner, clean, me.state, header); } finally { this.opening.delete(project); }
  }

  private async open(project: string, owner: string, clean: string, state: SwitchState, header: Switch[]): Promise<ProjectChat> {
    const { chat, agentChat } = await this.control.open(owner, clean);
    // Any failure after open undoes the whole create, or each retry leaves a chat and a wiring behind (P3 test 2).
    try {
      await this.control.wire(owner, agentChat, `${project} · ${clean}`);
      this.db.prepare("INSERT INTO project_chats (id, project, owner, name, agent_chat, archived, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)")
        .run(chat, project, owner, clean, agentChat, this.now());
      await this.control.send(chat, kickoffText(clean, project, state, header.filter((s) => s.agent !== owner)));
    } catch (err) {
      this.db.prepare("DELETE FROM project_chats WHERE id = ?").run(chat);
      // A wiring that failed or timed out may still have been made, in part or whole: always asked to be undone.
      await this.control.unwire(owner, agentChat).catch((e) => console.warn(`chats: the wiring of the failed chat ${chat} may remain:`, e instanceof Error ? e.message : e));
      await this.control.remove(owner, chat, agentChat).catch(() => {});
      throw err;
    }
    this.changed();
    // Twice: an agent restarting for its new folder can miss the first repeat too (1.0.0 item 13).
    for (const wait of [KICKOFF_WAIT, KICKOFF_WAIT * 3]) {
      setTimeout(() => void this.repeatKickoff(chat).catch((err) => console.warn("chats: kickoff check failed:", err instanceof Error ? err.message : err)), wait).unref();
    }
    return this.get(chat);
  }

  /**
   * 0.5.1: a kickoff sent before the new wiring is live is lost, and the chat stays silent. Sent again while the agent
   * has said nothing (Ghostly's own "joined" line aside) and is not working. 1.0.0 item 13: what he wrote meanwhile was
   * lost the same way, so it goes along.
   */
  async repeatKickoff(id: string): Promise<boolean> {
    const chat = this.list().find((c) => c.id === id);
    if (!chat || chat.archived || this.frozen(chat) || !this.control.history || this.working(chat.owner)) return false;
    const said = (await this.control.history(id, 50)).filter((m) => !m.text.startsWith("👋") && !(m.mine && isVoiceLine(m.text)));
    if (!said.length || said.some((m) => !m.mine) || !said[0].text.startsWith(KICKOFF_OPENING)) return false;
    const his = said.filter((m) => !m.text.startsWith(KICKOFF_OPENING));
    const texts = his.filter((m) => !m.file).map((m) => m.text.trim()).filter(Boolean), files = his.length - texts.length;
    const also = [...texts, ...(files ? [`(${files} ${files === 1 ? "file or voice note" : "files or voice notes"}: ask for ${files === 1 ? "it" : "them"} again)`] : [])];
    await this.control.send(id, also.length ? `${said[0].text}\n\n${KICKOFF_ALSO}\n${also.join("\n\n")}` : said[0].text);
    return true;
  }

  /** D2: archived = readable, no new messages, wiring removed. */
  async archive(id: string): Promise<void> {
    const c = this.get(id);
    this.refuseMain(c, "archive");
    if (c.archived) return;
    await this.archiveChat(c);
    this.changed();
  }

  async unarchive(id: string): Promise<void> {
    const c = this.get(id);
    if (!c.archived) return;
    if (this.isArchived(c.project)) throw new ChatError(`${c.project} is archived; unarchive the project`);
    await this.control.wire(c.owner, c.agentChat, `${c.project} · ${c.name}`);
    this.db.prepare("UPDATE project_chats SET archived = 0 WHERE id = ?").run(id);
    this.changed();
  }

  async rename(id: string, name: string): Promise<void> {
    const clean = name.trim();
    if (!clean || clean.length > 80) throw new ChatError("chat names are 1 to 80 characters");
    await this.control.rename(id, clean);
    this.db.prepare("UPDATE project_chats SET name = ? WHERE id = ?").run(clean, id);
    this.changed();
  }

  /** D2: typed confirmation (the chat's name). The chat and its history are gone for good. */
  async remove(id: string, confirm: string): Promise<void> {
    const c = this.get(id);
    this.refuseMain(c, "delete");
    if (confirm !== c.name) throw new ChatError(`type "${c.name}" to delete this chat`);
    await this.dropChat(c);
    this.changed();
  }

  /** Latest message per chat, for sorting and unread marks (D3). While they cannot be read, the last known times stand: without them every chat looks read. */
  async lastMessages(): Promise<ReadonlyMap<string, number>> {
    try {
      this.lastKnown = new Map(await this.control.lastMessages());
    } catch (err) {
      console.warn("chats: the latest message times could not be read; the last known ones stand:", err instanceof Error ? err.message : err);
    }
    return this.lastKnown;
  }

  /** P3 6B: when Mainiak last saw each chat, shared by every device. */
  seen(): Map<string, number> {
    return new Map((this.db.prepare("SELECT chat, at FROM chat_seen").all() as Array<{ chat: string; at: number }>).map((r) => [r.chat, r.at]));
  }

  markSeen(id: string, at: unknown): void {
    this.get(id);
    if (typeof at !== "number" || !Number.isFinite(at)) throw new ChatError("seen needs a time");
    const before = (this.db.prepare("SELECT at FROM chat_seen WHERE chat = ?").get(id) as { at: number } | undefined)?.at ?? -Infinity;
    if (at <= before) return;
    this.db.prepare("INSERT INTO chat_seen (chat, at) VALUES (?, ?) ON CONFLICT(chat) DO UPDATE SET at = MAX(at, excluded.at)").run(id, at);
    this.changed(); // 0.4.2: every open device refreshes, so the dot clears everywhere at once
  }

  // ── sidebar order (D3, D8) ──

  /** Top-level projects in Mainiak's drag order; new ones land at the end, by creation. */
  order(): string[] {
    const saved = (this.db.prepare("SELECT project FROM sidebar_order ORDER BY pos").all() as Array<{ project: string }>).map((r) => r.project);
    const names = this.projects.list().filter((p) => !p.parent).map((p) => p.name);
    return [...saved.filter((n) => names.includes(n)), ...names.filter((n) => !saved.includes(n))];
  }

  setOrder(order: unknown): string[] {
    if (!Array.isArray(order) || order.some((n) => typeof n !== "string")) throw new ChatError("order must be a list of project names");
    const names = new Set(this.projects.list().filter((p) => !p.parent).map((p) => p.name));
    const given = [...new Set(order as string[])].filter((n) => names.has(n));
    const clean = [...given, ...this.order().filter((n) => !given.includes(n))];
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM sidebar_order").run();
      clean.forEach((n, i) => this.db.prepare("INSERT INTO sidebar_order (project, pos) VALUES (?, ?)").run(n, i));
    })();
    this.changed();
    return this.order();
  }

  // ── project actions (D4) ──

  isArchived(project: string): boolean {
    const p = this.projects.list().find((x) => x.name === project);
    const top = p?.parent ?? project;
    return !!this.db.prepare("SELECT 1 FROM archived_projects WHERE project = ?").get(top);
  }

  archivedProjects(): string[] {
    return (this.db.prepare("SELECT project FROM archived_projects ORDER BY at").all() as Array<{ project: string }>).map((r) => r.project);
  }

  /** Archive: the project and its updates leave the sidebar for "Archived"; every agent Off; chats archived; folder kept. */
  async archiveProject(project: string): Promise<void> {
    const family = this.family(project);
    if (this.isArchived(project)) return;
    const saved: Array<{ project: string; agent: string; state: SwitchState }> = [];
    for (const name of family) {
      for (const s of this.switches.list(name)) {
        if (s.source === "own" || s.source === "added here") saved.push({ project: name, agent: s.agent, state: s.state });
      }
    }
    // Chats archived as part of the project return with it; chats archived by hand stay archived.
    const open = this.list().filter((x) => family.includes(x.project) && !x.archived);
    for (const c of open) await this.archiveChat(c);
    this.db.prepare("INSERT INTO archived_projects (project, switches, at) VALUES (?, ?, ?)")
      .run(project, JSON.stringify({ switches: saved, chats: open.map((c) => c.id) }), this.now());
    for (const s of saved) if (s.state !== "off") this.switches.set(s.project, s.agent, "off");
    this.changed();
  }

  async unarchiveProject(project: string): Promise<void> {
    const row = this.db.prepare("SELECT switches FROM archived_projects WHERE project = ?").get(project) as { switches: string } | undefined;
    if (!row) return;
    const { switches, chats } = JSON.parse(row.switches) as { switches: Array<{ project: string; agent: string; state: SwitchState }>; chats: string[] };
    this.db.prepare("DELETE FROM archived_projects WHERE project = ?").run(project);
    for (const s of switches) {
      if (s.state !== "off" && this.switches.state(s.project, s.agent) !== null) this.switches.set(s.project, s.agent, s.state);
    }
    const archivedWith = new Set(chats);
    for (const c of this.list().filter((x) => archivedWith.has(x.id) && x.archived)) await this.unarchive(c.id);
    this.changed();
  }

  /** Rename: one commit (P1 D4); switches, chats, order and archive record follow; mirrors follow at the next sync. */
  renameProject(project: string, to: string): void {
    const p = this.projects.list().find((x) => x.name === project);
    if (!p) throw new ChatError(`no project named "${project}"`);
    const renamed = this.projects.rename(p.path, to);
    this.switches.renameProject(project, renamed.name);
    this.db.transaction(() => {
      // Rows that a project of the new name left when its folder was deleted by hand would block the move.
      if (renamed.name !== project) for (const t of ["sidebar_order", "archived_projects", "panel_slots", "panel_settings"]) this.db.prepare(`DELETE FROM ${t} WHERE project = ?`).run(renamed.name);
      if (renamed.name !== project) this.db.prepare("UPDATE project_chats SET main = 0 WHERE project = ?").run(renamed.name);
      for (const t of ["project_chats", "sidebar_order", "archived_projects", "guest_channels", "guest_calls", "panel_slots", "panel_settings"]) {
        this.db.prepare(`UPDATE ${t} SET project = ? WHERE project = ?`).run(renamed.name, project);
      }
    })();
    this.changed();
  }

  /** What a project delete takes with it, for the typed confirmation (mockup 3). */
  deleteImpact(project: string): { updates: string[]; chats: string[] } {
    const family = this.family(project);
    return { updates: family.slice(1), chats: this.list().filter((c) => family.includes(c.project)).map((c) => this.label(c)) };
  }

  /** Delete (typed confirmation): the folder leaves the repo in one commit; chats and updates go with it, for good. */
  async deleteProject(project: string, confirm: string): Promise<void> {
    if (confirm !== project) throw new ChatError(`type "${project}" to delete this project`);
    const p = this.projects.list().find((x) => x.name === project);
    if (!p) throw new ChatError(`no project named "${project}"`);
    const family = this.family(project);
    for (const c of this.list().filter((x) => family.includes(x.project))) await this.dropChat(c);
    // Agents leave first, so mirrors clear the copies at the next sync (P2 D14).
    for (const name of [...family].reverse()) {
      for (const s of this.switches.list(name)) if (s.source === "own" || s.source === "added here") this.switches.remove(name, s.agent);
    }
    this.projects.remove(p.path, `Delete: ${project}${family.length > 1 ? ` (with ${family.slice(1).join(", ")})` : ""}`);
    this.db.transaction(() => {
      for (const name of family) {
        this.db.prepare("DELETE FROM sidebar_order WHERE project = ?").run(name);
        this.db.prepare("DELETE FROM archived_projects WHERE project = ?").run(name);
        this.db.prepare("DELETE FROM panel_slots WHERE project = ?").run(name);
        this.db.prepare("DELETE FROM panel_settings WHERE project = ?").run(name);
      }
    })();
    this.changed();
  }

  // ── internals ──

  /** The project and, for a top-level project, its updates. */
  private family(project: string): string[] {
    const all = this.projects.list();
    const p = all.find((x) => x.name === project);
    if (!p) throw new ChatError(`no project named "${project}"`);
    return p.parent ? [project] : [project, ...all.filter((x) => x.parent === project).map((x) => x.name)];
  }

  private async archiveChat(c: ProjectChat): Promise<void> {
    await this.control.unwire(c.owner, c.agentChat);
    this.db.prepare("UPDATE project_chats SET archived = 1 WHERE id = ?").run(c.id);
  }

  private async dropChat(c: ProjectChat): Promise<void> {
    if (!c.archived) await this.control.unwire(c.owner, c.agentChat).catch(() => {});
    await this.control.remove(c.owner, c.id, c.agentChat);
    this.db.prepare("DELETE FROM project_chats WHERE id = ?").run(c.id);
  }

  private changed(): void { this.emit("change"); }
}

function toChat(r: Record<string, unknown>): ProjectChat {
  return { id: r.id as string, project: r.project as string, owner: r.owner as string, name: r.name as string, agentChat: r.agent_chat as string, archived: !!r.archived, createdAt: r.created_at as number };
}

/** NanoClaw wiring by command templates from the config (host brief §5 step 1 confirms them). */
export interface WiringCommands {
  bin: string;
  /** Arguments with {group} {identity} {chat} {name} filled in. */
  wire: string[] | null;
  unwire: string[] | null;
  /** 0.4.0 P4 D2: resets one NanoClaw session (the guest channel's); host brief §6 step 2 names it. Null = messages clear, session stays. */
  clear?: string[] | null;
}

/**
 * The host's control: Ghostly through the bridge (an invite from the work identity, joined by the owner's Tidal-run
 * identity), NanoClaw wiring through `ncl`. An owner without a Tidal-run identity cannot own a project chat yet.
 */
export function ghostlyChats(bridge: Bridge, work: string, agentIdentity: (agent: string) => string | undefined,
  group: (agent: string) => string | undefined, commands: WiringCommands): ChatControl & { guests(): GuestControl } {
  const identityOf = (owner: string) => {
    const id = agentIdentity(owner);
    if (!id) throw new ChatError(`${owner} has no Ghostly identity run by Tidal Terminal yet`);
    return id;
  };
  const run = (template: string[] | null, owner: string, chat: string, name: string) => {
    if (!template) return Promise.reject(new ChatError("NanoClaw wiring commands are not configured (host brief §5 step 1)"));
    const fill = (a: string) => a.replace(/\{(group|identity|chat|name)\}/g, (_m, k: string) => ({ group: group(owner) ?? owner, identity: identityOf(owner), chat, name } as Record<string, string>)[k]);
    return new Promise<void>((res, rej) => execFile(commands.bin, template.map(fill), { timeout: 30_000 }, (err) => (err ? rej(err) : res())));
  };
  const control: ChatControl = {
    async open(owner, name) {
      const agent = bridge.get(identityOf(owner));
      const { chat, invite } = await bridge.get(work).call<{ chat: string; invite: string }>("invite.create", { label: `${owner} · ${name}` });
      // 1.0.0 item 12: a chat the agent never joined is of no use to anyone, so it does not stay behind.
      const joined = await agent.call<{ chat: string }>("invite.join", { invite, label: name }).catch(async (err) => {
        await bridge.get(work).call("chat.remove", { chat, yes: true }).catch(() => {});
        throw new ChatError(`${owner} could not join the new chat, so it was not created: ${err instanceof Error ? err.message : err}`);
      });
      return { chat, agentChat: joined.chat };
    },
    wire: (owner, agentChat, name) => run(commands.wire, owner, agentChat, name),
    unwire: (owner, agentChat) => run(commands.unwire, owner, agentChat, ""),
    async rename(chat, name) { await bridge.get(work).call("chat.rename", { chat, name }); },
    async remove(owner, chat, agentChat) {
      await bridge.get(work).call("chat.remove", { chat, yes: true });
      await bridge.get(identityOf(owner)).call("chat.remove", { chat: agentChat, yes: true })
        .catch((err) => console.warn(`chats: the agent side of chat ${chat} was not removed:`, err instanceof Error ? err.message : err));
    },
    async send(chat, text) { await bridge.get(work).send(chat, text); },
    async history(chat, limit) { return (await bridge.get(work).history(chat, limit)).map((m) => ({ mine: m.from === "me" || m.from === work, text: m.text, ...(m.file ? { file: true } : {}) })); },
    async lastMessages() {
      return new Map((await bridge.get(work).chats()).filter((c) => c.lastMessageAt !== null).map((c) => [c.id, c.lastMessageAt as number]));
    },
  };
  return Object.assign(control, {
    /** 0.4.0 P4: the guest channels ride the same pieces (D1). */
    guests: (): GuestControl => ({
      open: control.open, wire: control.wire, unwire: control.unwire,
      remove: (agent, chat, agentChat) => control.remove(agent, chat, agentChat),
      async send(chat, text) { return (await bridge.get(work).send(chat, text)).messageId; },
      async history(chat, limit) { return (await bridge.get(work).history(chat, limit)).map((m) => ({ id: m.id, from: m.from === "me" || m.from === work ? work : m.from, text: m.text, timestamp: m.timestamp })); },
      // D2: the session resets by the host's command; the messages go with the chat itself, and a fresh channel replaces it.
      async clear(agent, chat, agentChat) {
        if (commands.clear) await run(commands.clear, agent, agentChat, "");
        await control.unwire(agent, agentChat).catch(() => {});
        await control.remove(agent, chat, agentChat).catch(() => {});
        const label = "guest";
        const fresh = await control.open(agent, label);
        await control.wire(agent, fresh.agentChat, label);
        return fresh;
      },
    }),
  });
}
