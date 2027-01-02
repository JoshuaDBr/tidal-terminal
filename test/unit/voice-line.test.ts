import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/app.ts";
import { resolveConfig } from "../../server/config.ts";
import type { Bridge, Message } from "../../server/ghostly/bridge.ts";
import { Metrics } from "../../server/metrics.ts";
import { openDb } from "../../server/state.ts";
import { isVoiceLine, voiceLine } from "../../server/voice-line.ts";
import { noteName } from "../../web/src/lib/marks.ts";
import { tempHome } from "./helpers.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const t0 = Date.UTC(2026, 11, 28, 20, 48, 0);
const NAME = noteName(t0, { id: "1", words: "regalis (Sounds good)" }, { id: "2", words: "Mainiak (a voice note)" }, "webm");
const LINE = "⚑ Tidal: for the voice note sent with this line: began after regalis: “Sounds good”; finished after a voice note from Mainiak. No reply needed to this line.";

async function setup() {
  const t = tempHome("a");
  const log: string[] = [];
  const messages: Message[] = [];
  const state = { sendFails: false, fileFails: false };
  const add = (m: Partial<Message>) => messages.push({ id: String(messages.length + 1), chat: "c", from: "me", text: "", timestamp: t0 + messages.length, ...m } as Message);
  const id = (name: string) => ({
    id: name,
    send: async (_chat: string, text: string) => { log.push(`${name} send`); if (state.sendFails) throw new Error("away"); add({ text }); return { messageId: "s" }; },
    sendFile: async (_chat: string, _path: string, o: { name: string }) => { log.push(`${name} file`); if (state.fileFails) throw new Error("away"); add({ text: "🎤 Voice message (0:18)", file: { name: o.name } as never }); return { messageId: "f" }; },
    history: async () => messages,
  });
  const ids: Record<string, ReturnType<typeof id>> = { work: id("work"), home: id("home") };
  const bridge = Object.assign(new EventEmitter(), { get: (n: string) => ids[n], status: () => [] }) as unknown as Bridge;
  const config = resolveConfig({ allowedLogin: "me@x", dataDir: t.home, ghostly: { bin: "x", home: t.home, identities: [{ id: "work", profile: "a" }, { id: "home", profile: "b" }] }, standing: { identity: "work", agents: [] } }, t.home);
  const db = openDb(":memory:");
  const app = await buildApp({ config, db, bridge, metrics: new Metrics(db) });
  cleanups.push(t.done, () => app.close());
  const headers = { "tailscale-user-login": "me@x" };
  return {
    log, messages, state, add,
    post: (name: string, voice = true, who = "work") => app.inject({ method: "POST", url: `/api/identities/${who}/chats/c/files?name=${encodeURIComponent(name)}${voice ? "&voice=1" : ""}`, headers: { ...headers, "content-type": "audio/webm" }, payload: Buffer.alloc(64, 1) }),
    onScreen: async () => (await app.inject({ url: "/api/identities/work/chats/c/history", headers })).json().messages as Message[],
  };
}

describe("the agent is told where a voice note began and finished", () => {
  it("a marked note takes a line with it; his screen shows the note alone, its marks once", async () => {
    const s = await setup();
    expect((await s.post(NAME)).json()).toEqual({ messageId: "f" });
    await expect.poll(() => s.messages.map((m) => m.text)).toEqual(["🎤 Voice message (0:18)", LINE]);
    const seen = await s.onScreen();
    expect(seen.map((m) => m.text)).toEqual(["🎤 Voice message (0:18)"]);
    expect(seen[0].file!.name).toBe(NAME);
  });

  it("no line for a note without marks, another file, another identity, or a note that did not go", async () => {
    const s = await setup();
    await s.post("voice-2026-12-28-20-48-00.webm");
    await s.post(NAME, false);
    await s.post(NAME, true, "home");
    s.state.fileFails = true;
    expect((await s.post(NAME)).statusCode).toBeGreaterThanOrEqual(400);
    expect(s.log).toEqual(["work file", "work file", "home file", "work file"]);
  });

  it("a line that could not go never fails the note", async () => {
    const s = await setup();
    s.state.sendFails = true;
    const r = await s.post(NAME);
    expect([r.statusCode, r.json()]).toEqual([200, { messageId: "f" }]);
    expect(s.log).toEqual(["work file", "work send"]);
  });

  it("only Tidal's own line is hidden, never words of his or the agent's", async () => {
    expect(voiceLine(NAME)).toBe(LINE);
    expect(voiceLine("song.webm")).toBeNull();
    const s = await setup();
    s.add({ text: LINE });
    s.add({ from: "peer", text: LINE });
    s.add({ text: `He wrote: ${LINE}` });
    s.add({ text: `${LINE}\nand more` });
    s.add({ text: "⚑ picta is not switched on for TT." });
    expect((await s.onScreen()).map((m) => m.id)).toEqual(["2", "3", "4", "5"]);
    expect(isVoiceLine(LINE)).toBe(true);
  });
});
