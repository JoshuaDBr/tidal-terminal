import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_POLL_MS, FILE_POLL_MS, parseSessionTable, SessionStatus, type CliSession } from "../../server/nanoclaw.ts";
import { makeSession } from "../fixtures/sessions.ts";
import { tempHome } from "./helpers.ts";

const NOW = Date.parse("2026-12-19T16:00:00.000Z");
const TABLE = `id                         agent_group_id           messaging_group_id       thread_id                            agent_provider  status  container_status  last_active       created_at
-------------------------  -----------------------  -----------------------  -----------------------------------  --------------  ------  ----------------  ----------------  ----------------
sess-1797574646295-fwcqvc  ag-1780211143595-3wk16o  mg-1797569305793-zkdt6h  slack:C0CTRK5Q6PQ:1797574646.062389                  active  running           2026-12-19 11:26  2026-12-18 01:17
sess-1797569353763-k4xfiq  ag-1780211143595-3wk16o  mg-1797569305793-zkdt6h                                                       active  stopped           2026-12-18 01:16  2026-12-17 23:49
`;

function fakeTimers() {
  const live = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  return {
    timers: { every: (fn: () => void, ms: number) => { live.set(++id, { fn, ms }); return id; }, cancel: (h: unknown) => { live.delete(h as number); } },
    live,
    tick: (ms: number) => { for (const t of [...live.values()]) if (t.ms === ms) t.fn(); },
  };
}

function setup(rows: () => CliSession[] | Error) {
  const t = tempHome();
  const clock = fakeTimers();
  let calls = 0;
  const list = async () => { calls++; const r = rows(); if (r instanceof Error) throw r; return r; };
  const agents = [{ id: "alleniak", glyph: "al", chat: "c1", group: "ag-a" }, { id: "regalis", glyph: "re", chat: "c2", group: "ag-r" }];
  const status = new SessionStatus(agents, t.home, { list, timers: clock.timers, now: () => NOW });
  let changes = 0;
  status.on("change", () => changes++);
  return { t, clock, status, calls: () => calls, changes: () => changes };
}
const flush = () => new Promise((r) => setImmediate(r));

describe("NanoClaw status (0.4.0 P1 D9, D12–D14)", () => {
  it("parses the ncl sessions table by its header columns", () => {
    expect(parseSessionTable(TABLE)).toEqual([
      { id: "sess-1797574646295-fwcqvc", group: "ag-1780211143595-3wk16o", container: "running" },
      { id: "sess-1797569353763-k4xfiq", group: "ag-1780211143595-3wk16o", container: "stopped" },
    ]);
    expect(() => parseSessionTable("nope")).toThrow();
  });

  it("D13: polls only while a client is connected, at once on the first, then every 30 s", async () => {
    const { t, clock, status, calls } = setup(() => []);
    try {
      expect(calls()).toBe(0);
      status.watch(1); await flush();
      expect(calls()).toBe(1);
      status.watch(1); await flush();
      expect(calls()).toBe(1);
      clock.tick(CLI_POLL_MS); await flush();
      expect(calls()).toBe(2);
      status.watch(-1); status.watch(-1);
      expect(clock.live.size).toBe(0);
      status.watch(1); await flush();
      expect(calls()).toBe(3);
      status.stop();
      expect(clock.live.size).toBe(0);
    } finally { t.done(); }
  });

  it("D13: awake with a running container, sleeping without, down when the CLI fails", async () => {
    let rows: CliSession[] | Error = [{ id: "s1", group: "ag-a", container: "running" }, { id: "s2", group: "ag-r", container: "stopped" }];
    const { t, clock, status } = setup(() => rows);
    try {
      expect(status.asleep("regalis")).toBe(false);
      status.watch(1); await flush();
      expect([status.asleep("alleniak"), status.asleep("regalis"), status.down("alleniak")]).toEqual([false, true, false]);
      rows = new Error("ncl: connection refused");
      clock.tick(CLI_POLL_MS); await flush();
      expect([status.down("alleniak"), status.down("regalis"), status.asleep("regalis")]).toEqual([true, true, false]);
      rows = [];
      clock.tick(CLI_POLL_MS); await flush();
      expect([status.down("alleniak"), status.asleep("alleniak")]).toEqual([false, true]);
    } finally { status.stop(); t.done(); }
  });

  it("D12 working and T7 blockage per agent, from its group's session files", async () => {
    const { t, clock, status, changes } = setup(() => []);
    try {
      const a = makeSession(t.home, "ag-a/sess-1");
      const r = makeSession(t.home, "ag-r/sess-2");
      a.inbound("m1"); a.ack("m1", "processing");
      r.inbound("f1", { tries: 1 });
      status.watch(1); await flush();
      expect([status.working("alleniak"), status.working("regalis"), status.blocked("regalis")]).toEqual([true, true, false]);
      const before = changes();

      r.inbound("f2", { tries: 2 }); // second failed try
      clock.tick(FILE_POLL_MS);
      expect(status.blocked("regalis")).toBe(true);
      expect(status.blocked("alleniak")).toBe(false);
      expect(changes()).toBeGreaterThan(before);

      a.ack("m1", "completed");
      a.reply("o1", "m1", { at: "2026-12-19T15:01:00.000Z", status: "failed" }); // undelivered
      clock.tick(FILE_POLL_MS);
      expect([status.working("alleniak"), status.blocked("alleniak")]).toEqual([false, true]);
      a.close(); r.close();
    } finally { status.stop(); t.done(); }
  });

  it("D14: usage block from the latest reading of the agent's sessions", async () => {
    const { t, clock, status } = setup(() => []);
    try {
      makeSession(t.home, "ag-a/old").close();
      makeSession(t.home, "ag-a/new").close();
      const usage = (path: string, at: number, pct: number, st = "allowed") =>
        writeFileSync(join(t.home, path, ".usage-latest.json"), JSON.stringify({ at, status: st, fiveHour: { pct, resetsAt: 0 }, sevenDay: { pct: 10 } }));
      usage("ag-a/old", 1, 90);
      usage("ag-a/new", 2, 62);
      status.watch(1); await flush();
      expect(status.blocked("alleniak")).toBe(false);
      usage("ag-a/new", 3, 85);
      clock.tick(FILE_POLL_MS);
      expect(status.blocked("alleniak")).toBe(true);
      usage("ag-a/new", 4, 40, "rejected");
      clock.tick(FILE_POLL_MS);
      expect(status.blocked("alleniak")).toBe(true);
      usage("ag-a/new", 5, 40);
      clock.tick(FILE_POLL_MS);
      expect(status.blocked("alleniak")).toBe(false);
    } finally { status.stop(); t.done(); }
  });

  it("0.5.1: an approved override of the usage block, in any chat of the agent, clears the alert until the window resets", async () => {
    const { t, clock, status } = setup(() => []);
    try {
      makeSession(t.home, "ag-a/one").close();
      makeSession(t.home, "ag-a/two").close();
      const usage = (path: string, at: number, pct: number, override?: unknown, st = "allowed") =>
        writeFileSync(join(t.home, path, ".usage-latest.json"), JSON.stringify({ at, status: st, fiveHour: { pct, resetsAt: 100 }, override }));
      const shows = () => { clock.tick(FILE_POLL_MS); return status.blocked("alleniak"); };
      usage("ag-a/one", 1, 86, [{ resetsAt: 100, level: "wrapup" }]);
      status.watch(1); await flush();
      expect(status.blocked("alleniak")).toBe(true); // the 75% approval does not lift the block
      usage("ag-a/one", 2, 87, [{ resetsAt: 100, level: "block" }]);
      expect(shows()).toBe(false);
      usage("ag-a/two", 3, 88); // a newer reading from a chat without the approval
      expect(shows()).toBe(false);
      usage("ag-a/two", 4, 100);
      expect(shows()).toBe(true);
      usage("ag-a/two", 5, 88, undefined, "rejected");
      expect(shows()).toBe(true);
      usage("ag-a/two", 101, 86); // the next window
      expect(shows()).toBe(true);
      usage("ag-a/two", 102, 10, "nonsense");
      expect(shows()).toBe(false);
    } finally { status.stop(); t.done(); }
  });
});
