import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig } from "./config.ts";
import { findSessions, isWorking, SessionReader, HEARTBEAT_TAIL_MS, type SessionSnapshot } from "./sessions.ts";
import type { StatusSource } from "./standing.ts";

/**
 * NanoClaw's real state behind `StatusSource` (0.4.0 P1 D8, D9, D12–D14). Session files say working and blockage;
 * `ncl sessions list` says awake, sleeping and down (D13). Both are polled only while a Tidal Terminal client is
 * connected (`watch`), the CLI every 30 s with one poll at once on the first connection. Emits "change".
 */

/** One row of `ncl sessions list`. */
export interface CliSession { id: string; group: string; container: string }
export type ListSessions = () => Promise<CliSession[]>;

export const CLI_POLL_MS = 30_000;
export const FILE_POLL_MS = 2_000;
/** D14: NanoClaw blocks tools from this 5-hour percentage. */
export const USAGE_BLOCK_PCT = 85;
export const USAGE_FILE = ".usage-latest.json";

/** Parses the fixed-width table `ncl sessions list` prints: columns are found by their header offsets. */
export function parseSessionTable(text: string): CliSession[] {
  const lines = text.split("\n").filter((l) => l.trim());
  const header = lines.findIndex((l) => /\bagent_group_id\b/.test(l) && /\bcontainer_status\b/.test(l));
  if (header < 0) throw new Error("ncl sessions list: unrecognised output");
  const h = lines[header];
  const cols = [...h.matchAll(/\S+/g)].map((m) => ({ name: m[0], at: m.index! }));
  const cell = (line: string, name: string) => {
    const i = cols.findIndex((c) => c.name === name);
    return line.slice(cols[i].at, i + 1 < cols.length ? cols[i + 1].at : undefined).trim();
  };
  return lines.slice(header + 1).filter((l) => !/^[-\s]+$/.test(l))
    .map((l) => ({ id: cell(l, "id"), group: cell(l, "agent_group_id"), container: cell(l, "container_status") }))
    .filter((s) => s.id);
}

/** The real CLI. Read verb only. */
export function cliLister(bin = "ncl"): ListSessions {
  return () => new Promise((resolve, reject) => {
    execFile(bin, ["sessions", "list", "--limit", "1000"], { timeout: 15_000, maxBuffer: 4 << 20 }, (err, stdout) => {
      if (err) reject(err); else { try { resolve(parseSessionTable(stdout)); } catch (e) { reject(e); } }
    });
  });
}

interface Timers { every(fn: () => void, ms: number): unknown; cancel(h: unknown): void }
const realTimers: Timers = {
  every: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; },
  cancel: (h) => clearInterval(h as NodeJS.Timeout),
};

interface AgentState { working: boolean; blocked: boolean; awake: boolean }

export class SessionStatus extends EventEmitter implements StatusSource {
  private readonly agents: readonly AgentConfig[];
  private readonly reader: SessionReader;
  private readonly list: ListSessions;
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly tailMs: number;
  private state = new Map<string, AgentState>();
  private cliDown = false;
  private cliSeen = false;
  private watchers = 0;
  private handles: unknown[] = [];
  private polling = false;
  onError?: (err: unknown) => void;

  constructor(agents: readonly AgentConfig[], sessionsDir: string, opts: { list?: ListSessions; timers?: Timers; now?: () => number; tailMs?: number } = {}) {
    super();
    this.agents = agents;
    this.reader = new SessionReader(sessionsDir);
    this.list = opts.list ?? cliLister();
    this.timers = opts.timers ?? realTimers;
    this.now = opts.now ?? Date.now;
    this.tailMs = opts.tailMs ?? HEARTBEAT_TAIL_MS;
  }

  working(agent: string): boolean { return !!this.state.get(agent)?.working; }
  blocked(agent: string): boolean { return !!this.state.get(agent)?.blocked; }
  /** D13: the CLI failed, or NanoClaw is unreachable. */
  down(agent: string): boolean { return this.cliDown && this.agents.some((a) => a.id === agent); }
  /** D13: none of the agent's sessions has a running container. Unknown until the first poll: awake. */
  asleep(agent: string): boolean { return this.cliSeen && !this.cliDown && this.state.get(agent)?.awake === false; }

  /** A client connected (+1) or left (-1). Polling runs while any is connected. */
  watch(delta: 1 | -1): void {
    const was = this.watchers;
    this.watchers = Math.max(0, was + delta);
    if (!was && this.watchers) {
      this.handles = [this.timers.every(() => this.readFiles(), FILE_POLL_MS), this.timers.every(() => void this.pollCli(), CLI_POLL_MS)];
      this.readFiles();
      void this.pollCli();
    } else if (was && !this.watchers) {
      for (const h of this.handles) this.timers.cancel(h);
      this.handles = [];
    }
  }

  stop(): void { if (this.watchers) { this.watchers = 1; this.watch(-1); } }

  /** Session files of one agent: folders under `<sessions>/<group>/` (host layout confirmed by host brief step 4a). */
  private sessionsOf(agent: AgentConfig): string[] {
    if (!agent.group) return [];
    const base = join(this.reader.root, agent.group);
    return existsSync(base) ? findSessions(base).map((p) => (p ? `${agent.group}/${p}` : agent.group!)) : [];
  }

  /** D12 working and D9/D14 blockage, from session files. */
  readFiles(): void {
    const now = this.now();
    let changed = false;
    for (const agent of this.agents) {
      let working = false;
      let blocked = false;
      let usage: UsageReading | null = null;
      let lifted = 0;
      for (const path of this.sessionsOf(agent)) {
        let snap: SessionSnapshot;
        try { snap = this.reader.snapshot(path, now); } catch (err) { this.onError?.(err); continue; }
        if (isWorking(snap, now, this.tailMs)) working = true;
        if (snap.retrying > 0 || snap.undelivered > 0) blocked = true;
        const u = readUsage(join(this.reader.root, path, USAGE_FILE));
        if (!u) continue;
        lifted = Math.max(lifted, u.liftedUntil);
        if (!usage || u.at > usage.at) usage = u;
      }
      if (usage && usageBlocks(usage, lifted)) blocked = true;
      const prev = this.state.get(agent.id) ?? { working: false, blocked: false, awake: true };
      if (prev.working !== working || prev.blocked !== blocked) changed = true;
      this.state.set(agent.id, { ...prev, working, blocked });
    }
    if (changed) this.emit("change");
  }

  /** D13 awake / sleeping / down, from the CLI. */
  async pollCli(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    let changed = false;
    try {
      const rows = await this.list();
      const wasDown = this.cliDown;
      this.cliDown = false;
      this.cliSeen = true;
      if (wasDown) changed = true;
      for (const agent of this.agents) {
        const awake = rows.some((r) => r.group === agent.group && r.container === "running");
        const prev = this.state.get(agent.id) ?? { working: false, blocked: false, awake: true };
        if (prev.awake !== awake) changed = true;
        this.state.set(agent.id, { ...prev, awake });
      }
    } catch (err) {
      if (!this.cliDown) changed = true;
      this.cliDown = true;
      this.onError?.(err);
    } finally { this.polling = false; }
    if (changed) this.emit("change");
  }
}

export interface UsageReading { at: number; pct: number; rejected: boolean; /** End of the window whose block Mainiak lifted; 0 = not lifted. */ liftedUntil: number }

/**
 * D14: the latest reading decides: 5-hour at or past the block point, or the provider rejected.
 * 0.5.1: an approved override of the block, in any of the agent's chats, clears it until that window resets or is used up.
 */
export function usageBlocks(u: UsageReading, liftedUntil: number): boolean {
  return u.rejected || u.pct >= 100 || (u.pct >= USAGE_BLOCK_PCT && liftedUntil <= u.at);
}

export function readUsage(file: string): UsageReading | null {
  try {
    const u = JSON.parse(readFileSync(file, "utf8")) as { at?: number; status?: string; fiveHour?: { pct?: number }; override?: unknown };
    const lifts = (Array.isArray(u.override) ? u.override : []) as Array<{ resetsAt?: unknown; level?: unknown } | null>;
    const liftedUntil = Math.max(0, ...lifts.map((o) => (o?.level === "block" && typeof o.resetsAt === "number" ? o.resetsAt : 0)));
    return { at: u.at ?? 0, pct: u.fiveHour?.pct ?? 0, rejected: u.status === "rejected", liftedUntil };
  } catch { return null; }
}
