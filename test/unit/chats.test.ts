import { describe, expect, it } from "vitest";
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
      expect(s.chats.owned("TT", "regalis")).toEqual(["Plan"]);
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
      const c = await s.chats.create("TT", "regalis", "Plan");
      await s.chats.archive(c.id);
      expect(s.chats.get(c.id).archived).toBe(true);
      expect(s.chats.owned("TT", "regalis")).toEqual([]);
      await s.chats.unarchive(c.id);
      expect(s.calls.slice(-2)).toEqual(["unwire regalis a1", "wire regalis a1"]);
      await s.chats.rename(c.id, "Roadmap");
      expect(s.chats.get(c.id).name).toBe("Roadmap");
      expect(s.chats.frozen(s.chats.get(c.id))).toBe(false);
      s.switches.set("TT", "regalis", "off");
      expect(s.chats.frozen(s.chats.get(c.id))).toBe(true);
      await expect(s.chats.remove(c.id, "Plan")).rejects.toThrow(/type "Roadmap"/);
      await s.chats.remove(c.id, "Roadmap");
      expect(s.calls.slice(-2)).toEqual(["unwire regalis a1", "remove w1 a1"]);
      expect(s.chats.list()).toEqual([]);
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
      expect(s.chats.deleteImpact("TT")).toEqual({ updates: ["U"], chats: ["Plan", "Sub"] });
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
