import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { ChatStore, type ChatControl } from "../../server/chats.ts";
import { bare, GuestStore, tagsIn, TWELVE_HOURS, type GuestControl, type GuestMessage } from "../../server/guests.ts";
import { ProjectStore } from "../../server/projects.ts";
import { openDb } from "../../server/state.ts";
import { SwitchStore } from "../../server/switches.ts";
import { tempHome } from "./helpers.ts";

const WORK = "mainiak";
/** Ghostly marks the work identity's own messages this way (what the live bridge returns). */
const ME = "me";

function setup() {
  const t = tempHome();
  const projects = new ProjectStore(join(t.home, "Tidal Projects"), () => new Date("2026-12-19T15:00:00Z"));
  projects.init();
  projects.create("TT");
  const db = openDb(":memory:");
  const switches = new SwitchStore(db, () => projects.list());
  let clock = 1000;
  const now = () => clock;
  const tick = (ms = 1) => (clock += ms);
  const histories = new Map<string, GuestMessage[]>();
  const log: string[] = [];
  let n = 0;
  let m = 0;
  const post = (chat: string, from: string, text: string) => {
    const msg = { id: `m${++m}`, from, text, timestamp: tick() };
    histories.set(chat, [...(histories.get(chat) ?? []), msg]);
    return msg.id;
  };
  const chatControl: ChatControl = {
    async open() { n++; return { chat: `pc${n}`, agentChat: `pa${n}` }; },
    async wire() {}, async unwire() {}, async rename() {}, async remove() {},
    async send(chat, text) { post(chat, ME, text); },
    async lastMessages() { return new Map(); },
  };
  const control: GuestControl = {
    async open(agent) { n++; log.push(`open ${agent} g${n}`); return { chat: `g${n}`, agentChat: `ga${n}` }; },
    async wire(agent, agentChat) { log.push(`wire ${agent} ${agentChat}`); },
    async unwire(agent, agentChat) { log.push(`unwire ${agent} ${agentChat}`); },
    async remove(agent, chat) { log.push(`remove ${agent} ${chat}`); },
    async send(chat, text) { return post(chat, ME, text); },
    async history(chat, limit) { return (histories.get(chat) ?? []).slice(-limit); },
    async clear(agent, chat) { log.push(`clear ${agent} ${chat}`); histories.set(chat, []); },
  };
  const chats = new ChatStore(db, chatControl, switches, projects, now);
  let context = 20;
  const guests = new GuestStore({
    db, control, switches, chats, projects: () => projects.list().map((p) => p.name), agents: () => ["regalis", "picta", "alleniak", "lignorum"],
    work: WORK, now, contextLength: () => context,
  });
  const guestChat = (agent: string) => guests.channels().find((c) => c.agent === agent)!.chat;
  const last = (chat: string) => (histories.get(chat) ?? []).at(-1)!;
  return { projects, switches, chats, guests, histories, log, post, tick, guestChat, last, setContext: (v: number) => (context = v), done: t.done };
}

async function withChat() {
  const s = setup();
  s.switches.add("TT", "regalis");
  s.switches.add("TT", "picta");
  await s.guests.sync();
  const chat = await s.chats.create("TT", "regalis", "Plan");
  await s.guests.observe(chat.id); // the kickoff: no tags
  return { ...s, chat };
}

describe("guests (0.4.0 P4)", () => {
  it("tag parsing: known agents only, in order, once", () => {
    expect(tagsIn("@picta and @Regalis, then @picta again; mail@picta.x @nobody", ["regalis", "picta"])).toEqual(["picta", "regalis"]);
  });

  it("T1: adding an agent makes one hidden channel; removal and delete remove it; re-add makes a new one", async () => {
    const s = setup();
    try {
      s.switches.add("TT", "picta");
      await s.guests.sync();
      await s.guests.sync();
      expect(s.guests.channels()).toMatchObject([{ project: "TT", agent: "picta" }]);
      const first = s.guestChat("picta");
      expect(s.log).toEqual([`open picta ${first}`, "wire picta ga1"]);
      expect(s.chats.list()).toEqual([]); // hidden: never a sidebar chat (D3)
      s.switches.remove("TT", "picta");
      await s.guests.sync();
      expect(s.guests.channels()).toEqual([]);
      expect(s.log).toContain(`remove picta ${first}`);
      s.switches.add("TT", "picta");
      await s.guests.sync();
      expect(s.guestChat("picta")).not.toBe(first);
      await s.chats.deleteProject("TT", "TT");
      await s.guests.sync();
      expect(s.guests.channels()).toEqual([]);
    } finally { s.done(); }
  });

  it("T2, T5: Off and archive keep the channel and refuse tags with a note", async () => {
    const s = await withChat();
    try {
      s.switches.set("TT", "picta", "off");
      await s.guests.sync();
      expect(s.guests.channels()).toHaveLength(2);
      s.post(s.chat.id, "mainiak", "@picta look?");
      s.post(s.chat.id, "mainiak", "@lignorum too?");
      await s.guests.observe(s.chat.id);
      expect(s.guests.calls().map((c) => c.state)).toEqual(["refused", "refused"]);
      const notes = s.histories.get(s.chat.id)!.slice(-2).map((m) => m.text);
      expect(notes[0]).toMatch(/^⚑ picta is not switched on for TT/);
      expect(notes[1]).toMatch(/^⚑ lignorum is not switched on/);
      expect(s.histories.get(s.guestChat("picta")) ?? []).toEqual([]);
      s.switches.set("TT", "picta", "approval");
      await s.chats.archiveProject("TT");
      await s.guests.sync();
      expect(s.guests.channels()).toHaveLength(2);
    } finally { s.done(); }
  });

  it("T4, T6: Mainiak's tag fires at once; one labelled reply copied in; tags in the reply are ignored", async () => {
    const s = await withChat();
    try {
      s.post(s.chat.id, "mainiak", "@picta does the sidebar copy read right?");
      await s.guests.observe(s.chat.id);
      const g = s.guestChat("picta");
      expect(s.last(g).text).toMatch(/Guest call from the project chat "Plan" in TT[\s\S]*does the sidebar copy read right\?$/);
      expect(s.guests.calls()[0].state).toBe("sent");
      s.post(g, "picta-id", "Two labels are long. Ask @alleniak.");
      await s.guests.observe(g);
      expect(s.last(s.chat.id).text).toMatch(/^↳ picta · guest, one reply\nTwo labels are long\. Ask @alleniak\.\n\n⚑ Tidal: from picta, a guest, not from Mainiak\. regalis: for context only, no reply needed\.$/);
      expect(bare(s.last(s.chat.id).text)).toBe("↳ picta · guest, one reply\nTwo labels are long. Ask @alleniak.");
      expect(s.guests.calls()[0]).toMatchObject({ state: "answered", reply: "Two labels are long. Ask @alleniak.", replyMessage: s.last(s.chat.id).id });
      await s.guests.observe(s.chat.id);
      expect(s.guests.calls()).toHaveLength(1); // one hop
    } finally { s.done(); }
  });

  it("0.5.1: a message for a guest reaches the owner marked as not theirs, and the guest without the mark", async () => {
    const s = await withChat();
    try {
      const out = s.guests.address(s.chat.id, "@picta does it read right?");
      expect(out).toBe("@picta does it read right?\n\n⚑ Tidal: for picta, on for this project as guest; delivered there. regalis: no reply needed.");
      expect(bare(out)).toBe("@picta does it read right?");
      for (const same of ["does it read right, @picta?", "@picta and @regalis: look", "@lignorum look", "hello", "@picta-x look"]) expect(s.guests.address(s.chat.id, same)).toBe(same);
      expect(s.guests.address("elsewhere", "@picta look")).toBe("@picta look");
      s.post(s.chat.id, ME, out);
      await s.guests.observe(s.chat.id);
      expect(s.guests.calls()).toHaveLength(1);
      expect(s.last(s.guestChat("picta")).text).toMatch(/does it read right\?$/);
    } finally { s.done(); }
  });

  it("T7: the owner's tag waits; Approve calls the guest; Decline posts a note to the owner", async () => {
    const s = await withChat();
    try {
      s.post(s.chat.id, "regalis-id", "I'll ask @picta to check the switch rules.");
      s.post(s.chat.id, "regalis-id", "And @picta again later.");
      await s.guests.observe(s.chat.id);
      const [a, b] = s.guests.calls();
      expect([a.state, b.state]).toEqual(["pending", "pending"]);
      expect(s.histories.get(s.guestChat("picta")) ?? []).toEqual([]);
      await s.guests.approve(a.id);
      expect(s.guests.calls()[0].state).toBe("sent");
      await s.guests.decline(b.id);
      expect(s.guests.calls()[1].state).toBe("declined");
      expect(s.last(s.chat.id).text).toMatch(/^⚑ Mainiak declined the tag to picta; it was not sent\. regalis: no reply needed/);
      await expect(s.guests.approve(b.id)).rejects.toThrow(/not waiting/);
    } finally { s.done(); }
  });

  it("T8: concurrent tags queue in tag order with \"queued behind <chat>\"", async () => {
    const s = await withChat();
    try {
      const other = await s.chats.create("TT", "picta", "Host brief");
      await s.guests.observe(other.id);
      s.switches.add("TT", "alleniak");
      await s.guests.sync();
      s.post(other.id, "mainiak", "@alleniak first?");
      await s.guests.observe(other.id);
      s.post(s.chat.id, "mainiak", "@alleniak quick check on the header?");
      s.post(s.chat.id, "mainiak", "@alleniak and a third");
      await s.guests.observe(s.chat.id);
      expect(s.guests.calls().map((c) => [c.state, c.queuedBehind])).toEqual([["sent", null], ["queued", "Host brief"], ["queued", "Plan"]]);
      const g = s.guestChat("alleniak");
      s.post(g, "alleniak-id", "one");
      await s.guests.observe(g);
      expect(s.guests.calls().map((c) => c.state)).toEqual(["answered", "sent", "queued"]);
      expect(s.last(g).text).toMatch(/quick check on the header\?$/);
      s.post(g, "alleniak-id", "two");
      await s.guests.observe(g);
      expect(s.guests.calls().map((c) => c.state)).toEqual(["answered", "answered", "sent"]);
    } finally { s.done(); }
  });

  it("T9: Provide context sends the last N messages; the new reply links to the first", async () => {
    const s = await withChat();
    try {
      for (const t of ["one", "two", "three"]) s.post(s.chat.id, "mainiak", t);
      s.post(s.chat.id, "mainiak", "@picta read right?");
      await s.guests.observe(s.chat.id);
      const g = s.guestChat("picta");
      s.post(g, "picta-id", "Yes.");
      await s.guests.observe(g);
      s.setContext(2);
      const first = s.guests.calls()[0];
      await s.guests.provideContext(first.id);
      expect(s.last(g).text).toMatch(/Context: the last 2 messages before the tag\.\nMainiak: two\nMainiak: three\n\nThe tagging message:\n@picta read right\?$/);
      const second = s.guests.calls()[1];
      expect(second).toMatchObject({ linked: first.id, state: "sent" });
      s.post(g, "picta-id", "Still yes.");
      await s.guests.observe(g);
      expect(bare(s.last(s.chat.id).text)).toBe("↳ picta · guest, one reply (with context)\nStill yes.");
    } finally { s.done(); }
  });

  it("T3: twelve hours after last activity, messages and session clear; activity restarts the clock", async () => {
    const s = await withChat();
    try {
      const g = s.guestChat("picta");
      s.tick(TWELVE_HOURS - 10);
      s.post(s.chat.id, "mainiak", "@picta ping");
      await s.guests.observe(s.chat.id);
      s.post(g, "picta-id", "pong");
      await s.guests.observe(g);
      s.tick(TWELVE_HOURS - 100);
      expect(await s.guests.sweep()).toBe(1); // regalis's channel idle since creation; picta's was touched
      expect(s.log.filter((l) => l.startsWith("clear"))).toEqual([`clear regalis ${s.guestChat("regalis")}`]);
      s.tick(200);
      expect(await s.guests.sweep()).toBe(1);
      expect(s.histories.get(g)).toEqual([]);
      expect(await s.guests.sweep()).toBe(0);
    } finally { s.done(); }
  });

  it("0.4.2: own messages come back as \"me\": notes and copy-backs start nothing, Mainiak's tag fires, Tidal's forward is not a reply", async () => {
    const s = await withChat();
    try {
      s.post(s.chat.id, ME, "@lignorum are you there?");
      s.post(s.chat.id, ME, "@lignorum again?");
      await s.guests.observe(s.chat.id);
      expect(s.guests.calls().map((c) => c.state)).toEqual(["refused", "refused"]);
      for (let i = 0; i < 3; i++) await s.guests.observe(s.chat.id); // the notes themselves start no calls: no loop
      expect(s.guests.calls()).toHaveLength(2);
      expect(s.histories.get(s.chat.id)!.filter((m) => m.text.startsWith("⚑ "))).toHaveLength(2);

      s.post(s.chat.id, ME, "@picta check this");
      await s.guests.observe(s.chat.id);
      const call = s.guests.calls()[2];
      expect(call).toMatchObject({ guest: "picta", byOwner: false, state: "sent" });
      const g = s.guestChat("picta");
      await s.guests.observe(g); // Tidal's own forward, from "me", is not the answer
      expect(s.guests.calls()[2].state).toBe("sent");
      s.post(g, "picta-id", "Looks right.");
      await s.guests.observe(g);
      expect(s.guests.calls()[2]).toMatchObject({ state: "answered", reply: "Looks right." });
      await s.guests.observe(s.chat.id); // the copy-back starts nothing
      expect(s.guests.calls()).toHaveLength(3);
    } finally { s.done(); }
  });

  it("0.4.2: a chat starts at most ten guest calls a minute", async () => {
    const s = await withChat();
    try {
      for (let i = 0; i < 12; i++) s.post(s.chat.id, ME, `@lignorum ping ${i}`);
      const errors: unknown[] = [];
      s.guests.on("error", (e) => errors.push(e));
      await s.guests.observe(s.chat.id);
      expect(s.guests.calls()).toHaveLength(10);
      expect(errors).toHaveLength(2);
    } finally { s.done(); }
  });

  it("0.4.2: deleting a chat drops its open calls and frees the guest for the next in line", async () => {
    const s = await withChat();
    try {
      const other = await s.chats.create("TT", "regalis", "Other");
      await s.guests.observe(other.id);
      s.post(s.chat.id, ME, "@picta first");
      await s.guests.observe(s.chat.id);
      s.post(other.id, ME, "@picta second");
      await s.guests.observe(other.id);
      expect(s.guests.calls().map((c) => c.state)).toEqual(["sent", "queued"]);
      await s.chats.remove(s.chat.id, "Plan");
      await s.guests.sync();
      expect(s.guests.calls().map((c) => c.state)).toEqual(["dropped", "sent"]);
      expect(s.last(s.guestChat("picta")).text).toMatch(/second$/);
    } finally { s.done(); }
  });

  it("0.4.2: an archived chat takes no tags and gets no posts; a reply that lands after archive is dropped", async () => {
    const s = await withChat();
    try {
      s.post(s.chat.id, ME, "@picta one thing");
      await s.guests.observe(s.chat.id);
      expect(s.guests.calls()[0].state).toBe("sent");
      await s.chats.archive(s.chat.id);
      const before = s.histories.get(s.chat.id)!.length;
      s.post(s.chat.id, ME, "@lignorum and you");
      await s.guests.observe(s.chat.id);
      expect(s.guests.calls()).toHaveLength(1);
      const g = s.guestChat("picta");
      s.post(g, "picta-id", "Late answer.");
      await s.guests.observe(g);
      expect(s.guests.calls()[0].state).toBe("dropped");
      expect(s.histories.get(s.chat.id)!.length).toBe(before + 1); // only Mainiak's own message
    } finally { s.done(); }
  });

  it("0.4.2: marking a chat seen tells every device once, and only when it moves forward", async () => {
    const s = await withChat();
    try {
      let n = 0;
      s.chats.on("change", () => n++);
      s.chats.markSeen(s.chat.id, 5000);
      s.chats.markSeen(s.chat.id, 5000);
      s.chats.markSeen(s.chat.id, 4000);
      expect(n).toBe(1);
      expect(s.chats.seen().get(s.chat.id)).toBe(5000);
    } finally { s.done(); }
  });
});
