import { EventEmitter } from "node:events";
import type { ChatStore, ProjectChat } from "./chats.ts";
import type { Db } from "./state.ts";
import type { SwitchStore } from "./switches.ts";

/**
 * Tags and guests (0.4.0 P4 D1–D7). Each agent in a project has one hidden guest channel for it: an ordinary wired
 * Ghostly chat with the work identity (D1). A tag in a project chat sends the tagging message there; the one reply is
 * copied back into the chat, labelled (D3). The owner's tags wait for approval (5.3); calls to one guest queue (D4);
 * twelve hours after a channel's last activity its messages and session clear (D2, D5).
 */

export const TWELVE_HOURS = 12 * 60 * 60 * 1000;
/** Copy-backs and notes the server posts carry these marks, so they are never read as Mainiak's tags (one hop). */
export const REPLY_MARK = "↳ ";
export const NOTE_MARK = "⚑ ";
/**
 * 0.5.1: a line for the owner under a message that is not for them (a guest's tag, a guest's relayed answer). The agent
 * reads it; the page does not show it (`bare`).
 */
const ASIDE = "\n\n⚑ Tidal: ";
export function bare(text: string): string {
  const at = text.lastIndexOf(ASIDE);
  return at > 0 && !text.slice(at + 2).includes("\n") ? text.slice(0, at) : text;
}
/** Ghostly marks the identity's own messages `from: "me"`; both spellings mean the work identity (Mainiak or Tidal). */
export const SELF = "me";
/** Defence in depth: at most this many guest calls start from one chat per minute; further tags are dropped quietly. */
export const CALLS_PER_MINUTE = 10;

export interface GuestMessage { id: string; from: string; text: string; timestamp: number }

/** What the store needs from Ghostly and NanoClaw. Fakes in tests; `ghostlyChats` (with `clear`) on the host. */
export interface GuestControl {
  open(agent: string, name: string): Promise<{ chat: string; agentChat: string }>;
  wire(agent: string, agentChat: string, name: string): Promise<void>;
  unwire(agent: string, agentChat: string): Promise<void>;
  remove(agent: string, chat: string, agentChat: string): Promise<void>;
  /** Sends as the work identity; answers the message id when known. */
  send(chat: string, text: string): Promise<string | void>;
  history(chat: string, limit: number): Promise<GuestMessage[]>;
  /** D2: deletes the channel's messages and resets the guest's NanoClaw session for it. May answer a fresh channel. */
  clear(agent: string, chat: string, agentChat: string): Promise<{ chat: string; agentChat: string } | void>;
}

export interface GuestChannel { project: string; agent: string; chat: string; agentChat: string; lastActivity: number; cleared: boolean }

export type CallState = "pending" | "sent" | "queued" | "answered" | "declined" | "refused" | "dropped";

export interface GuestCall {
  id: number; chat: string; project: string; message: string; guest: string; byOwner: boolean; state: CallState;
  text: string; reply: string | null; replyMessage: string | null; linked: number | null; queuedBehind: string | null; createdAt: number;
}

export class GuestError extends Error {}

/** Tags in a message: `@name` for a known agent, in order, once each. */
export function tagsIn(text: string, known: readonly string[]): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(^|[\s(])@([A-Za-z][\w-]*)/g)) {
    const name = known.find((k) => k.toLowerCase() === m[2].toLowerCase());
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

export class GuestStore extends EventEmitter {
  private readonly db: Db;
  private readonly control: GuestControl;
  private readonly switches: SwitchStore;
  private readonly chats: ChatStore;
  private readonly projects: () => string[];
  private readonly agents: () => string[];
  private readonly work: string;
  private readonly now: () => number;
  /** Provide context length (5.5; setting). */
  contextLength: () => number;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: { db: Db; control: GuestControl; switches: SwitchStore; chats: ChatStore; projects: () => string[]; agents: () => string[];
    work: string; now?: () => number; contextLength?: () => number }) {
    super();
    this.db = opts.db;
    this.control = opts.control;
    this.switches = opts.switches;
    this.chats = opts.chats;
    this.projects = opts.projects;
    this.agents = opts.agents;
    this.work = opts.work;
    this.now = opts.now ?? Date.now;
    this.contextLength = opts.contextLength ?? (() => 20);
  }

  /** Everything that touches Ghostly runs one at a time, in order (the queue, D4, depends on it). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  channels(): GuestChannel[] {
    return (this.db.prepare("SELECT * FROM guest_channels ORDER BY project, agent").all() as Array<Record<string, unknown>>).map((r) => ({
      project: r.project as string, agent: r.agent as string, chat: r.chat as string, agentChat: r.agent_chat as string,
      lastActivity: r.last_activity as number, cleared: !!r.cleared,
    }));
  }

  private channel(project: string, agent: string): GuestChannel | undefined {
    return this.channels().find((c) => c.project === project && c.agent === agent);
  }

  calls(chat?: string): GuestCall[] {
    const rows = (chat ? this.db.prepare("SELECT * FROM guest_calls WHERE chat = ? ORDER BY id").all(chat) : this.db.prepare("SELECT * FROM guest_calls ORDER BY id").all()) as Array<Record<string, unknown>>;
    return rows.map(toCall);
  }

  private call(id: number): GuestCall {
    const r = this.db.prepare("SELECT * FROM guest_calls WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!r) throw new GuestError(`no guest call ${id}`);
    return toCall(r);
  }

  private setCall(id: number, fields: Partial<Record<"state" | "reply" | "reply_message" | "queued_behind", string | null>>): void {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE guest_calls SET ${keys.map((k) => `${k} = @${k}`).join(", ")} WHERE id = @id`).run({ ...fields, id });
  }

  private touch(c: GuestChannel, at = this.now()): void {
    this.db.prepare("UPDATE guest_channels SET last_activity = MAX(last_activity, ?), cleared = 0 WHERE project = ? AND agent = ?").run(at, c.project, c.agent);
  }

  // ── channel lifecycle (5.1, D1, D6) ──

  /** One channel per agent in each project; removal and delete take it away (D6). Off and archive keep it. */
  sync(): Promise<void> {
    return this.serial(async () => {
      const want = new Set<string>();
      for (const p of this.projects()) for (const s of this.switches.list(p)) want.add(`${p}\u0000${s.agent}`);
      for (const c of this.channels()) {
        if (want.has(`${c.project}\u0000${c.agent}`)) continue;
        await this.control.unwire(c.agent, c.agentChat).catch(() => {});
        await this.control.remove(c.agent, c.chat, c.agentChat).catch(() => {});
        this.db.prepare("DELETE FROM guest_channels WHERE project = ? AND agent = ?").run(c.project, c.agent);
        this.db.prepare("UPDATE guest_calls SET state = 'dropped' WHERE project = ? AND guest = ? AND state IN ('pending', 'sent', 'queued')").run(c.project, c.agent);
      }
      await this.dropDeleted();
      const have = new Set(this.channels().map((c) => `${c.project}\u0000${c.agent}`));
      for (const key of want) {
        if (have.has(key)) continue;
        const [project, agent] = key.split("\u0000");
        const name = `${project} · guest`;
        const { chat, agentChat } = await this.control.open(agent, name);
        try { await this.control.wire(agent, agentChat, name); } catch (err) {
          await this.control.remove(agent, chat, agentChat).catch(() => {});
          this.emit("error", err);
          continue;
        }
        this.db.prepare("INSERT INTO guest_channels (project, agent, chat, agent_chat, last_activity, cleared) VALUES (?, ?, ?, ?, ?, 0)").run(project, agent, chat, agentChat, this.now());
      }
      this.emit("change");
    });
  }

  /** Calls still open for a chat that no longer exists are dropped; a guest freed by that takes its next queued call. */
  private async dropDeleted(): Promise<void> {
    const live = new Set(this.chats.list().map((c) => c.id));
    const gone = this.calls().filter((c) => !live.has(c.chat) && (c.state === "pending" || c.state === "sent" || c.state === "queued"));
    for (const c of gone) this.setCall(c.id, { state: "dropped" });
    for (const c of gone) {
      if (c.state !== "sent") continue;
      const next = this.calls().find((x) => x.project === c.project && x.guest === c.guest && x.state === "queued");
      if (next && !this.calls().some((x) => x.project === c.project && x.guest === c.guest && x.state === "sent")) await this.fire(next.id);
    }
  }

  /** D2, D5: twelve hours after last activity, messages and session clear together. */
  sweep(): Promise<number> {
    return this.serial(async () => {
      let n = 0;
      for (const c of this.channels()) {
        if (c.cleared || this.now() - c.lastActivity < TWELVE_HOURS) continue;
        if (this.calls().some((x) => x.project === c.project && x.guest === c.agent && (x.state === "sent" || x.state === "queued"))) continue;
        const fresh = await this.control.clear(c.agent, c.chat, c.agentChat);
        this.db.prepare("UPDATE guest_channels SET cleared = 1, chat = ?, agent_chat = ? WHERE project = ? AND agent = ?")
          .run(fresh ? fresh.chat : c.chat, fresh ? fresh.agentChat : c.agentChat, c.project, c.agent);
        n++;
      }
      return n;
    });
  }

  /** Agents a tag may name in a chat (5.2 step 1): switched on, not the owner. */
  eligible(chat: ProjectChat): string[] {
    return this.switches.list(chat.project).filter((s) => s.state !== "off" && s.agent !== chat.owner).map((s) => s.agent);
  }

  /** 0.5.1: Mainiak's message as it leaves. One that opens with guests' tags and does not name the owner is not the owner's. */
  address(id: string, text: string): string {
    const chat = this.chats.list().find((c) => c.id === id);
    if (!chat || this.archived(chat)) return text;
    const lead = /^\s*(?:@[A-Za-z][\w-]*[\s,:;]*(?:and\s+(?=@))?)+/.exec(text)?.[0];
    if (!lead) return text;
    const on = this.eligible(chat);
    const named = tagsIn(lead, this.agents());
    if (!named.length || !named.every((a) => on.includes(a)) || tagsIn(text, [chat.owner]).length) return text;
    return `${text}${ASIDE}for ${named.join(" and ")}, on for this project as guest; delivered there. ${chat.owner}: no reply needed.`;
  }

  // ── messages in (5.2–5.4) ──

  /** A work-identity chat changed: a project chat (scan new messages for tags) or a guest channel (take the reply). */
  observe(chat: string): Promise<void> {
    return this.serial(async () => {
      const project = this.chats.list().find((c) => c.id === chat);
      const guest = this.channels().find((c) => c.chat === chat);
      if (!project && !guest) return;
      const seen = (this.db.prepare("SELECT last FROM guest_seen WHERE chat = ?").get(chat) as { last: number } | undefined)?.last
        ?? (project ? project.createdAt : guest!.lastActivity);
      const fresh = (await this.history(chat, 50)).filter((m) => m.timestamp > seen).sort((a, b) => a.timestamp - b.timestamp);
      if (!fresh.length) return;
      this.db.prepare("INSERT INTO guest_seen (chat, last) VALUES (?, ?) ON CONFLICT(chat) DO UPDATE SET last = excluded.last").run(chat, fresh[fresh.length - 1].timestamp);
      if (project) for (const m of fresh) await this.scan(project, m);
      else await this.reply(guest!, fresh);
      this.emit("change");
    });
  }

  /** History with the work identity's own messages under one name, whichever spelling the source used. */
  private async history(chat: string, limit: number): Promise<GuestMessage[]> {
    return (await this.control.history(chat, limit)).map((m) => ({ ...m, text: bare(m.text), from: m.from === SELF ? this.work : m.from }));
  }

  private async scan(chat: ProjectChat, m: GuestMessage): Promise<void> {
    if (this.archived(chat)) return; // 0.4.2: nothing is posted into an archived chat; it takes no tags
    const mine = m.from === this.work;
    if (mine && (m.text.startsWith(REPLY_MARK) || m.text.startsWith(NOTE_MARK))) return; // one hop (5.2 step 5)
    const byOwner = !mine;
    for (const guest of tagsIn(m.text, this.agents())) {
      if (guest === chat.owner) continue;
      // One call (and so at most one note) per message and guest, and a per-chat rate cap, so no mismatch can loop.
      if (this.db.prepare("SELECT 1 FROM guest_calls WHERE chat = ? AND message = ? AND guest = ?").get(chat.id, m.id, guest)) continue;
      const recent = (this.db.prepare("SELECT COUNT(*) AS n FROM guest_calls WHERE chat = ? AND created_at > ?").get(chat.id, this.now() - 60_000) as { n: number }).n;
      if (recent >= CALLS_PER_MINUTE) { this.emit("error", new GuestError(`tag to ${guest} in chat ${chat.id} dropped: more than ${CALLS_PER_MINUTE} guest calls in a minute`)); continue; }
      const id = this.insert(chat, m, guest, byOwner);
      const why = this.refusal(chat, guest);
      if (why) {
        this.setCall(id, { state: "refused" });
        await this.control.send(chat.id, `${NOTE_MARK}${why} ${chat.owner}: no reply needed to this note.`);
      } else if (!byOwner) await this.fire(id);
    }
  }

  private insert(chat: ProjectChat, m: GuestMessage, guest: string, byOwner: boolean, linked: number | null = null, text = m.text): number {
    return Number(this.db.prepare(`INSERT INTO guest_calls (chat, project, message, guest, by_owner, state, text, linked, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(chat.id, chat.project, m.id, guest, byOwner ? 1 : 0, text, linked, this.now()).lastInsertRowid);
  }

  private archived(chat: ProjectChat): boolean {
    return chat.archived || this.chats.isArchived(chat.project);
  }

  /** D30, D6: only agents switched on, in a live project chat. */
  private refusal(chat: ProjectChat, guest: string): string | null {
    const state = this.switches.state(chat.project, guest);
    if (!state || state === "off") return `${guest} is not switched on for ${chat.project}; the tag was not sent.`;
    if (chat.archived || this.chats.isArchived(chat.project)) return `${chat.project} is archived; the tag to ${guest} was not sent.`;
    if (!this.channel(chat.project, guest)) return `${guest} has no guest channel in ${chat.project} yet; the tag was not sent.`;
    return null;
  }

  /** Sends now, or queues behind the call the guest is answering (D4). */
  private async fire(id: number): Promise<void> {
    const call = this.call(id);
    const ch = this.channel(call.project, call.guest);
    if (!ch) { this.setCall(id, { state: "dropped" }); return; }
    const ahead = this.calls().filter((c) => c.id !== id && c.project === call.project && c.guest === call.guest && (c.state === "sent" || (c.state === "queued" && c.id < id)));
    if (ahead.length) {
      const before = ahead[ahead.length - 1];
      this.setCall(id, { state: "queued", queued_behind: this.chatName(before.chat) });
      return;
    }
    const chat = this.chats.get(call.chat);
    await this.control.send(ch.chat, [
      `Guest call from the project chat "${chat.name}" in ${chat.project} (owner ${chat.owner}).`,
      "Reply once. Tags in your reply are not acted on.",
      "",
      call.text,
    ].join("\n"));
    this.setCall(id, { state: "sent", queued_behind: null });
    this.touch(ch);
  }

  private chatName(id: string): string {
    return this.chats.list().find((c) => c.id === id)?.name ?? id;
  }

  /** The guest's first message after a call answers it; copied into the chat (D3), then the next in line goes (D4). */
  private async reply(ch: GuestChannel, fresh: GuestMessage[]): Promise<void> {
    this.touch(ch, fresh[fresh.length - 1].timestamp);
    const answer = fresh.find((m) => m.from !== this.work);
    if (!answer) return;
    const active = this.calls().find((c) => c.project === ch.project && c.guest === ch.agent && c.state === "sent");
    if (!active) return;
    const target = this.chats.list().find((c) => c.id === active.chat);
    if (!target || this.archived(target)) {
      this.setCall(active.id, { state: "dropped" }); // archived or deleted meanwhile: no copy-back
      const next = this.calls().find((c) => c.project === ch.project && c.guest === ch.agent && c.state === "queued");
      if (next) await this.fire(next.id);
      return;
    }
    const posted = await this.control.send(active.chat, `${REPLY_MARK}${ch.agent} · guest, one reply${active.linked ? " (with context)" : ""}\n${answer.text}${ASIDE}from ${ch.agent}, a guest, not from Mainiak. ${target.owner}: for context only, no reply needed.`);
    this.setCall(active.id, { state: "answered", reply: answer.text, reply_message: typeof posted === "string" ? posted : null });
    const next = this.calls().find((c) => c.project === ch.project && c.guest === ch.agent && c.state === "queued");
    if (next) await this.fire(next.id);
  }

  // ── actions from the chat (5.3, 5.5) ──

  approve(id: number): Promise<void> {
    return this.serial(async () => {
      const call = this.call(id);
      if (call.state !== "pending") throw new GuestError("this tag is not waiting for approval");
      const chat = this.chats.get(call.chat);
      const why = this.refusal(chat, call.guest);
      if (why) {
        this.setCall(id, { state: "refused" });
        if (!this.archived(chat)) await this.control.send(call.chat, `${NOTE_MARK}${why} ${chat.owner}: no reply needed to this note.`);
      } else await this.fire(id);
      this.emit("change");
    });
  }

  /** Decline: a short note in the chat, which is also the owner's notice; it says not to reply (5.3 step 3). */
  decline(id: number): Promise<void> {
    return this.serial(async () => {
      const call = this.call(id);
      if (call.state !== "pending") throw new GuestError("this tag is not waiting for approval");
      const chat = this.chats.get(call.chat);
      this.setCall(id, { state: "declined" });
      if (!this.archived(chat)) await this.control.send(call.chat, `${NOTE_MARK}Mainiak declined the tag to ${call.guest}; it was not sent. ${chat.owner}: no reply needed to this note.`);
      this.emit("change");
    });
  }

  /** 5.5: re-send the tagging message with the last N chat messages before it; the answer links to the first. */
  provideContext(id: number): Promise<void> {
    return this.serial(async () => {
      const first = this.call(id);
      if (first.state !== "answered") throw new GuestError("context goes with an answered guest call");
      const chat = this.chats.get(first.chat);
      const why = this.refusal(chat, first.guest);
      if (why) throw new GuestError(why);
      const n = Math.max(1, Math.min(200, Math.floor(this.contextLength())));
      const history = (await this.history(chat.id, n + 60)).sort((a, b) => a.timestamp - b.timestamp);
      const at = history.findIndex((m) => m.id === first.message);
      const before = (at >= 0 ? history.slice(0, at) : history).slice(-n);
      const who = (m: GuestMessage) => (m.from === this.work ? (m.text.startsWith(REPLY_MARK) || m.text.startsWith(NOTE_MARK) ? "Tidal" : "Mainiak") : chat.owner);
      const text = [`Context: the last ${before.length} messages before the tag.`, ...before.map((m) => `${who(m)}: ${m.text}`), "", "The tagging message:", first.text].join("\n");
      const call = this.insert(chat, { id: first.message, from: this.work, text, timestamp: this.now() }, first.guest, false, first.id, text);
      await this.fire(call);
      this.emit("change");
    });
  }
}

function toCall(r: Record<string, unknown>): GuestCall {
  return {
    id: r.id as number, chat: r.chat as string, project: r.project as string, message: r.message as string, guest: r.guest as string,
    byOwner: !!r.by_owner, state: r.state as CallState, text: r.text as string, reply: (r.reply as string) ?? null,
    replyMessage: (r.reply_message as string) ?? null, linked: (r.linked as number) ?? null, queuedBehind: (r.queued_behind as string) ?? null,
    createdAt: r.created_at as number,
  };
}
