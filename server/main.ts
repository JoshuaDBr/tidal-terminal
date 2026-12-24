import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { Bridge, IdentityBridge } from "./ghostly/bridge.ts";
import { ManagedDaemon } from "./ghostly/daemon.ts";
import { Metrics } from "./metrics.ts";
import { migrateP1 } from "./migrate.ts";
import { nanoSection } from "./nanometrics.ts";
import { ProjectStore } from "./projects.ts";
import { ObsidianWatcher } from "./watcher.ts";
import { ChatStore, ghostlyChats } from "./chats.ts";
import { GuestStore } from "./guests.ts";
import { Mirrors } from "./mirrors.ts";
import { PanelStore } from "./panel.ts";
import { socketLock } from "./mirror-lock.ts";
import { SwitchStore } from "./switches.ts";
import { SyncDriver } from "./sync.ts";
import { cliMounts, MountSetup } from "./setup.ts";
import { RelayServer } from "./relay.ts";
import { SessionStatus } from "./nanoclaw.ts";
import { RelayStatus } from "./standing.ts";
import { openDb, Settings } from "./state.ts";

const config = loadConfig();
const db = openDb(join(config.dataDir, "tidal.db"));
const settings = new Settings(db);
const metrics = new Metrics(db);
const bridge = new Bridge();
for (const identity of config.ghostly.identities) {
  const daemon = new ManagedDaemon({ bin: config.ghostly.bin, home: config.ghostly.home, profile: identity.profile });
  bridge.add(new IdentityBridge(identity.id, daemon, settings));
}

// The relay socket for NanoClaw (spec Q8): only when some identity is relayed.
const relayed = new Set(config.ghostly.identities.filter((i) => i.relay).map((i) => i.id));
const relay = relayed.size ? new RelayServer(bridge, relayed, config.relay.socket, metrics) : null;

// 0.4.0 P1 D8, D12–D14: with NanoClaw's sessions folder configured, its own state replaces relay inference.
let status: RelayStatus | SessionStatus;
if (config.sessions.dir) {
  const sessions = new SessionStatus(config.standing.agents, config.sessions.dir);
  sessions.onError = (err) => console.warn("nanoclaw status:", err instanceof Error ? err.message : err);
  status = sessions;
} else {
  const relayStatus = new RelayStatus(config.standing.agents, relayed);
  relay?.on("subscription", (identity: string, up: boolean) => relayStatus.subscription(identity, up));
  status = relayStatus;
}

// 0.4.0 P1: the projects folder, its Obsidian watcher (D6) and the Tidal Terminal pointer record (D2, D17).
let watcher: ObsidianWatcher | null = null;
let sync: SyncDriver | null = null;
let switches: SwitchStore | null = null;
let projectStore: ProjectStore | null = null;
let mirrors: Mirrors | null = null;
let panel: PanelStore | null = null;
let setup: MountSetup | null = null;
let setupPoll: NodeJS.Timeout | null = null;
let chats: ChatStore | null = null;
let guests: GuestStore | null = null;
let sweep: NodeJS.Timeout | null = null;
if (config.projects.dir) {
  const store = new ProjectStore(config.projects.dir);
  projectStore = store;
  store.init();
  const migrated = migrateP1(store, settings);
  if (migrated === "created") console.info("projects: Tidal Terminal pointer record created");
  watcher = new ObsidianWatcher(store);
  watcher.start();
  // 0.4.0 P2: header switches (D9) and agent mirrors (D1–D8), driven by turn ends and outside commits (D3, D15).
  switches = new SwitchStore(db, () => store.list());
  panel = new PanelStore(db, store);
  panel.standing = () => config.standing.agents.map((a) => a.id);
  // 0.4.0 P3 D1: project chats, opened from the work identity, wired through NanoClaw.
  if (config.standing.identity) {
    const agentOf = (id: string) => config.standing.agents.find((a) => a.id === id);
    const control = ghostlyChats(bridge, config.standing.identity, (a) => agentOf(a)?.identity, (a) => agentOf(a)?.group, config.chats);
    chats = new ChatStore(db, control, switches, store);
    chats.working = (agent) => status.working(agent);
    // 0.4.0 P4: guest channels per agent per project; tags read from the work identity's chats; a ten-minute sweep (D5).
    const work = config.standing.identity;
    guests = new GuestStore({
      db, control: control.guests(), switches, chats, work,
      projects: () => store.list().map((p) => p.name), agents: () => config.standing.agents.map((a) => a.id),
      contextLength: () => config.guests.contextLength,
    });
    const g = guests;
    g.on("error", (err) => console.warn("guests:", err instanceof Error ? err.message : err));
    bridge.on("chat", (identity: string, chat: string) => { if (identity === work) g.observe(chat).catch((err) => g.emit("error", err)); });
    sweep = setInterval(() => void g.sweep().catch((err) => g.emit("error", err)), 10 * 60_000);
    sweep.unref();
  }
  if (config.mirrors.dir) {
    const w = watcher;
    // P2 D5: the immutable-flag lock through the host's service; chmod only when the config asks for it (dev).
    const sock = config.mirrors.lockSocket;
    if (!sock) console.warn("mirrors: mirrors.lockSocket is null, so locks are chmod only and an agent can undo them (dev only)");
    else if (!existsSync(sock)) console.warn(`mirrors: lock service socket ${sock} is missing; locking will fail until it is installed`);
    mirrors = new Mirrors(config.mirrors.dir, db, store, switches, Date.now, sock ? socketLock(sock) : undefined);
    sync = new SyncDriver(mirrors, switches, status, () => config.standing.agents.map((a) => a.id), { hold: (fn) => w.hold(fn) });
    sync.onError = (err) => console.warn("mirrors:", err instanceof Error ? err.message : err);
    // 0.5.0: agents write slots through their mirrors; Mainiak's own changes go out like any outside commit.
    const slots = panel, held = mirrors;
    held.slotLocked = (project, file) => slots.isLocked(project, file);
    held.hasSlots = (project) => !slots.category(project);
    held.onCommit = (agent, files) => slots.agentCommit(agent, files);
    slots.onNote = (agent, text) => held.note(agent, text);
    slots.onWrite = () => void sync!.outsideCommit();
    watcher.onCommit = () => { slots.emit("change"); void sync!.outsideCommit(); };
    sync.start();
    // D12–D13: first-add mount through ncl, restart at turn end; approval is polled every minute.
    const m = mirrors;
    setup = new MountSetup(db, cliMounts((agent) => config.standing.agents.find((a) => a.id === agent)?.group), status, (agent) => m.dir(agent));
    const on = switches;
    setup.wanted = () => [...new Set(store.list().flatMap((p) => on.list(p.name)).filter((s) => s.state !== "off").map((s) => s.agent))];
    setup.onError = (err) => console.warn("mount setup:", err instanceof Error ? err.message : err);
    setupPoll = setInterval(() => void setup!.advanceAll(), 60_000);
    setupPoll.unref();
  }
}

const app = await buildApp({ config, db, bridge, metrics, status, switches: switches && projectStore ? { store: projectStore, switches, setup: setup ?? undefined, chats: chats ?? undefined, guests: guests ?? undefined, mirrors: mirrors ?? undefined, panel: panel ?? undefined } : undefined, webDir: resolve(import.meta.dirname, "../web/dist"), logger: true });

// Weekly note (D55): checked hourly, written once a week.
const WEEK = 7 * 24 * 3600 * 1000;
const weekly = setInterval(() => {
  const last = settings.get<number>("metrics.lastNote") ?? 0;
  if (Date.now() - last < WEEK) return;
  const extra = config.sessions.dir
    ? nanoSection(config.standing.agents, config.sessions.dir, config.sessions.transcripts, (err) => console.warn("nanoclaw metrics:", err instanceof Error ? err.message : err))
    : undefined;
  const file = metrics.writeWeeklyNote(config.metrics.noteDir, Date.now(), config.standing.identity, extra);
  settings.set("metrics.lastNote", Date.now());
  app.log.info({ file }, "weekly metrics note written");
}, 3600 * 1000);
if (!settings.get<number>("metrics.lastNote")) settings.set("metrics.lastNote", Date.now());

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, "stopping");
  clearInterval(weekly);
  await relay?.close();
  if (status instanceof SessionStatus) status.stop();
  if (setupPoll) clearInterval(setupPoll);
  if (sweep) clearInterval(sweep);
  sync?.stop();
  watcher?.stop();
  await app.close();
  await bridge.stop();
  db.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ host: config.host, port: config.port });
await bridge.start();
// 0.4.0 P4 D1: channels for agents already in projects; switch changes keep them in step after this.
void guests?.sync().catch((err) => guests!.emit("error", err));
if (relay) {
  await relay.listen();
  app.log.info({ socket: relay.path, identities: [...relayed] }, "relay listening");
}
