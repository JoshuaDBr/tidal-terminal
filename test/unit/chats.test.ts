import { describe, expect, it, vi } from "vitest";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ChatError, ChatStore, kickoffText, type ChatControl } from "../../server/chats.ts";
import { ProjectStore } from "../../server/projects.ts";
import { openDb } from "../../server/state.ts";
import { SwitchStore } from "../../server/switches.ts";
import { tempHome } from "./helpers.ts";

function fakeControl() {
  const calls: string[] = [];
  const sent: Array<{ chat: string; text: string }> = [];
  let n = 0;
  const last = new Map<string, number>();
  const control: ChatControl = {
    async open(owner, name) { n++; calls.push(`open ${owner} ${name}`); return { chat: `w${n}`, agentChat: `a${n}` }; },
    async wire(owner, chat) { calls.push(`wire ${owner} ${chat}`); },
    async unwire(owner, chat) { calls.push(`unwire ${owner} ${chat}`); },
    async rename(chat, name) { calls.push(`rename ${chat} ${name}`); },
    async remove(owner, chat, agentChat) { calls.push(`remove ${chat} ${agentChat}`); },
    async send(chat, text) { sent.push({ chat, text }); },
    async lastMessages() { return last; },
  };
  return { control, calls, sent, last };
}

function setup() {
  const t = tempHome();
  const projects = new ProjectStore(join(t.home, "Tidal Projects"), () => new Date("2026-12-19T15:00:00Z"));
  projects.init();
  projects.create("TT");
  projects.create("U", { parent: "TT" });
  projects.create("Other");
  const db = openDb(":memory:");
  const switches = new SwitchStore(db, () => projects.list());
  const f = fakeControl();
  let clock = 1000;
  const chats = new ChatStore(db, f.control, switches, projects, () => clock++);
  return { ...f, db, projects, switches, chats, done: t.done };
}

describe("project chats (0.4.0 P3 B1–B2)", () => {
  it("0.5.1: a kickoff nobody answered goes out once more, and only then", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      const c = await s.chats.create("TT", "regalis", "Plan");
      expect(await s.chats.repeatKickoff(c.id)).toBe(false); // no history to go by
      let said = [{ mine: true, text: s.sent[0].text }, { mine: false, text: "👋 Mainiak joined" }];
      s.control.history = async () => said;
      s.chats.working = () => true;
      expect(await s.chats.repeatKickoff(c.id)).toBe(false);
      s.chats.working = () => false;
      expect(await s.chats.repeatKickoff(c.id)).toBe(true);
      expect(s.sent.map((x) => x.text)).toEqual([s.sent[0].text, s.sent[0].text]);
      said = [...said, { mine: false, text: "Confirmed." }];
      expect(await s.chats.repeatKickoff(c.id)).toBe(false);
    } finally { s.done(); }
  });

  it("1.0.0 item 13: what he wrote while the agent was connecting goes along with the repeated kickoff", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      const c = await s.chats.create("TT", "regalis", "Plan");
      const kick = s.sent[0].text;
      let said: Array<{ mine: boolean; text: string; file?: boolean }> = [{ mine: true, text: kick }, { mine: false, text: "👋 joined" }, { mine: true, text: "Start with the menu." }, { mine: true, text: "voice.webm", file: true }, { mine: true, text: "⚑ Tidal: for the voice note sent with this line: began at the start; finished after regalis: “Hi”. No reply needed to this line." }];
      s.control.history = async () => said;
      expect(await s.chats.repeatKickoff(c.id)).toBe(true);
      const again = s.sent[1].text;
      expect(again).toBe(`${kick}\n\nAlso sent while this chat was connecting:\nStart with the menu.\n\n(1 file or voice note: ask for it again)`);
      // Still silent: the second repeat does not quote the first.
      said = [...said, { mine: true, text: again }];
      expect(await s.chats.repeatKickoff(c.id)).toBe(true);
      expect(s.sent[2].text).toBe(again);
    } finally { s.done(); }
  });

  it("1.0.0 item 18: an update has one chat; two presses at once make one", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      const both = await Promise.allSettled([s.chats.create("U", "regalis", "U"), s.chats.create("U", "regalis", "U")]);
      expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      await s.chats.archive(s.chats.list("U")[0].id);
      await expect(s.chats.create("U", "regalis", "More")).rejects.toThrow("U already has its chat");
      await s.chats.create("TT", "regalis", "One");
      await s.chats.create("TT", "regalis", "Two");
      expect(s.chats.list("TT")).toHaveLength(2);
    } finally { s.done(); }
  });

  it("T2: only a switched-on agent owns a chat; open, wire, kickoff (D1, D5, D6)", async () => {
    const s = setup();
    try {
      await expect(s.chats.create("TT", "regalis", "Plan")).rejects.toThrow(/not switched on/);
      s.switches.add("TT", "regalis");
      s.switches.add("TT", "picta");
      s.switches.set("TT", "picta", "direct");
      s.switches.add("TT", "lignorum");
      s.switches.set("TT", "lignorum", "off");
      await expect(s.chats.create("TT", "lignorum", "Plan")).rejects.toThrow(/not switched on/);
      await expect(s.chats.create("TT", "regalis", "  ")).rejects.toThrow(ChatError);
      const c = await s.chats.create("TT", "regalis", " Plan ");
      expect(c).toMatchObject({ id: "w1", agentChat: "a1", project: "TT", owner: "regalis", name: "Plan", archived: false });
      expect(s.calls).toEqual(["open regalis Plan", "wire regalis a1"]);
      expect(s.sent).toEqual([{ chat: "w1", text: kickoffText("Plan", "TT", "approval", [{ agent: "picta", state: "direct" }, { agent: "lignorum", state: "off" }]) }]);
      expect(s.sent[0].text).toContain("Also switched on: picta (Direct).");
      expect(s.chats.owned("TT", "regalis")).toEqual(["Main chat"]);
      // An inherited agent owns chats in an update.
      expect((await s.chats.create("U", "picta", "Sub")).project).toBe("U");
    } finally { s.done(); }
  });

  it("a failed wiring removes the half-made chat", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      s.control.wire = async () => { throw new Error("ncl failed"); };
      await expect(s.chats.create("TT", "regalis", "Plan")).rejects.toThrow(/ncl failed/);
      expect(s.calls).toContain("remove w1 a1");
      expect(s.chats.list()).toEqual([]);
    } finally { s.done(); }
  });

  it("a wiring stopped partway is taken back too, before the chat goes", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      s.control.wire = async (owner, chat) => { s.calls.push(`wire ${owner} ${chat}`); throw new Error("timed out"); };
      await expect(s.chats.create("TT", "regalis", "Plan")).rejects.toThrow(/timed out/);
      expect(s.calls.slice(-3)).toEqual(["wire regalis a1", "unwire regalis a1", "remove w1 a1"]);
      // A cleanup that fails as well still removes the chat and reports the first error.
      s.control.unwire = async () => { throw new Error("nothing to unwire"); };
      await expect(s.chats.create("TT", "regalis", "Plan")).rejects.toThrow(/timed out/);
      expect(s.calls.at(-1)).toBe("remove w2 a2");
      expect(s.chats.list()).toEqual([]);
    } finally { s.done(); }
  });

  it("message times that cannot be read keep their last known values, and the error is logged", async () => {
    const s = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      s.last.set("w1", 5000);
      expect([...await s.chats.lastMessages()]).toEqual([["w1", 5000]]);
      const read = s.control.lastMessages;
      s.control.lastMessages = async () => { throw new Error("no answer"); };
      expect([...await s.chats.lastMessages()]).toEqual([["w1", 5000]]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("message times"), "no answer");
      s.control.lastMessages = read;
      s.last.clear();
      s.last.set("w2", 7000);
      expect([...await s.chats.lastMessages()]).toEqual([["w2", 7000]]);
    } finally { warn.mockRestore(); s.done(); }
  });

  it("a failed kickoff send undoes the row, the wiring and the chat (P3 test 2: no orphans per retry)", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      s.control.send = async () => { throw new Error("daemon down"); };
      await expect(s.chats.create("TT", "regalis", "Plan")).rejects.toThrow(/daemon down/);
      expect(s.calls.slice(-2)).toEqual(["unwire regalis a1", "remove w1 a1"]);
      expect(s.chats.list()).toEqual([]);
    } finally { s.done(); }
  });

  it("T3: archive unwires, unarchive rewires, rename, typed delete (D2); frozen follows the owner's switch", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      await s.chats.create("TT", "regalis", "First");
      const c = await s.chats.create("TT", "regalis", "Plan");
      await s.chats.archive(c.id);
      expect(s.chats.get(c.id).archived).toBe(true);
      expect(s.chats.owned("TT", "regalis")).toEqual(["Main chat"]);
      await s.chats.unarchive(c.id);
      expect(s.calls.slice(-2)).toEqual(["unwire regalis a2", "wire regalis a2"]);
      await s.chats.rename(c.id, "Roadmap");
      expect(s.chats.get(c.id).name).toBe("Roadmap");
      expect(s.chats.frozen(s.chats.get(c.id))).toBe(false);
      s.switches.set("TT", "regalis", "off");
      expect(s.chats.frozen(s.chats.get(c.id))).toBe(true);
      await expect(s.chats.remove(c.id, "Plan")).rejects.toThrow(/type "Roadmap"/);
      await s.chats.remove(c.id, "Roadmap");
      expect(s.calls.slice(-2)).toEqual(["unwire regalis a2", "remove w2 a2"]);
      expect(s.chats.list().map((x) => x.name)).toEqual(["First"]);
    } finally { s.done(); }
  });

  it("1.0.0: a top-level project keeps its main chat; only the project's archive or delete takes it along", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      expect(s.chats.mainOf("TT")).toBeNull();
      const insert = (id: string, archived: number, at: number) => s.db.prepare("INSERT INTO project_chats (id, project, owner, name, agent_chat, archived, created_at) VALUES (?, 'TT', 'regalis', ?, ?, ?, ?)").run(id, id, id, archived, at);
      // From an older version: the oldest open chat is the main one, and an older chat brought back does not take over.
      insert("older", 1, 1); insert("first", 0, 2); insert("second", 0, 3);
      expect(s.chats.mainOf("TT")).toBe("first");
      await s.chats.unarchive("older");
      expect(s.chats.mainOf("TT")).toBe("first");
      await expect(s.chats.archive("first")).rejects.toThrow("the main chat stays with its project; archive TT instead");
      await expect(s.chats.remove("first", "first")).rejects.toThrow("the main chat stays with its project; delete TT instead");
      await s.chats.archive("older");
      // An update's one chat is no main chat.
      const sub = await s.chats.create("U", "regalis", "U");
      expect(s.chats.mainOf("U")).toBeNull();
      await s.chats.archive(sub.id);
      await s.chats.archiveProject("TT");
      expect([s.chats.get("first").archived, s.chats.mainOf("TT")]).toEqual([true, "first"]);
      await s.chats.unarchiveProject("TT");
      expect([s.chats.get("first").archived, s.chats.get("older").archived]).toEqual([false, true]);
      s.chats.renameProject("TT", "Tidal");
      expect(s.chats.mainOf("Tidal")).toBe("first");
      await s.chats.deleteProject("Tidal", "Tidal");
      expect(s.chats.list()).toEqual([]);
    } finally { s.done(); }
  });

  it("1.0.0: a project archived before the update finds the chat that was open in it", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      const insert = (id: string, archived: number, at: number) => s.db.prepare("INSERT INTO project_chats (id, project, owner, name, agent_chat, archived, created_at) VALUES (?, 'TT', 'regalis', ?, ?, ?, ?)").run(id, id, id, archived, at);
      insert("older", 1, 1); insert("first", 0, 2);
      await s.chats.archiveProject("TT");
      expect(s.chats.mainOf("TT")).toBe("first");
    } finally { s.done(); }
  });

  it("a chat whose project folder vanished outside the app reads as frozen instead of throwing (0.4.0 host fix)", async () => {
    const s = setup();
    try {
      s.switches.add("Other", "regalis");
      const c = await s.chats.create("Other", "regalis", "Orphan");
      rmSync(join(s.projects.root, "Other"), { recursive: true, force: true });
      expect(s.chats.frozen(s.chats.get(c.id))).toBe(true);
    } finally { s.done(); }
  });

  it("T4: sidebar order is saved server-side; new projects land at the end (D3, D8)", () => {
    const s = setup();
    try {
      expect(s.chats.order()).toEqual(["Other", "TT"]);
      expect(s.chats.setOrder(["TT", "Ghost", "U", "TT"])).toEqual(["TT", "Other"]);
      s.projects.create("New");
      expect(s.chats.order()).toEqual(["TT", "Other", "New"]);
      expect(() => s.chats.setOrder("nope")).toThrow(ChatError);
    } finally { s.done(); }
  });

  it("T5: archive a project: agents Off, chats archived, folder kept; unarchive restores both (D4)", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      s.switches.set("TT", "regalis", "direct");
      s.switches.add("U", "picta");
      const keep = await s.chats.create("TT", "regalis", "Plan");
      const byHand = await s.chats.create("U", "picta", "Old");
      await s.chats.archive(byHand.id);
      await s.chats.archiveProject("TT");
      expect(s.chats.isArchived("U")).toBe(true);
      expect(s.switches.state("TT", "regalis")).toBe("off");
      expect(s.switches.state("U", "picta")).toBe("off");
      expect(s.chats.get(keep.id).archived).toBe(true);
      expect(existsSync(join(s.projects.root, "TT"))).toBe(true);
      await expect(s.chats.create("TT", "regalis", "x")).rejects.toThrow(/archived/);
      await s.chats.unarchiveProject("TT");
      expect(s.switches.state("TT", "regalis")).toBe("direct");
      expect(s.switches.state("U", "picta")).toBe("approval");
      expect(s.chats.get(keep.id).archived).toBe(false);
      expect(s.chats.get(byHand.id).archived).toBe(true);
      expect(s.chats.archivedProjects()).toEqual([]);
    } finally { s.done(); }
  });

  it("T6: rename a project in one commit; switches, chats and order follow (D4)", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      const c = await s.chats.create("TT", "regalis", "Plan");
      s.chats.setOrder(["Other", "TT"]);
      s.chats.renameProject("TT", "Tidal");
      expect(s.chats.get(c.id).project).toBe("Tidal");
      expect(s.switches.state("Tidal", "regalis")).toBe("approval");
      expect(s.chats.order()).toEqual(["Other", "Tidal"]);
      expect(s.projects.git(["log", "-1", "--format=%s"]).trim()).toBe("Rename: TT → Tidal");
    } finally { s.done(); }
  });

  it("a rename onto a name whose folder was deleted by hand clears what that project left", () => {
    const s = setup();
    try {
      s.db.prepare("INSERT INTO panel_settings (project, slots, category) VALUES ('Old', 9, 'Patch'), ('TT', 7, NULL)").run();
      s.db.prepare("INSERT INTO panel_slots (project, file, updated_at) VALUES ('Old', 'a.md', 1), ('TT', 'a.md', 2)").run();
      s.chats.setOrder(["Other", "TT"]);
      s.chats.renameProject("TT", "Old");
      expect(s.db.prepare("SELECT slots, category FROM panel_settings").all()).toEqual([{ slots: 7, category: null }]);
      expect(s.db.prepare("SELECT project, updated_at FROM panel_slots").all()).toEqual([{ project: "Old", updated_at: 2 }]);
    } finally { s.done(); }
  });

  it("T7: delete a project with typed confirmation: one commit, updates and chats go with it (D4)", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "regalis");
      s.switches.add("U", "picta");
      await s.chats.create("TT", "regalis", "Plan");
      await s.chats.create("U", "picta", "Sub");
      expect(s.chats.deleteImpact("TT")).toEqual({ updates: ["U"], chats: ["Main chat", "Sub"] });
      await expect(s.chats.deleteProject("TT", "tt")).rejects.toThrow(/type "TT"/);
      const before = Number(s.projects.git(["rev-list", "--count", "HEAD"]).trim());
      await s.chats.deleteProject("TT", "TT");
      expect(Number(s.projects.git(["rev-list", "--count", "HEAD"]).trim())).toBe(before + 1);
      expect(s.projects.git(["log", "-1", "--format=%s"]).trim()).toBe("Delete: TT (with U)");
      expect(s.projects.list().map((p) => p.name)).toEqual(["Other"]);
      expect(existsSync(join(s.projects.root, "TT"))).toBe(false);
      expect(s.chats.list()).toEqual([]);
      expect(s.switches.forAgent("regalis").size).toBe(0);
    } finally { s.done(); }
  });
});
