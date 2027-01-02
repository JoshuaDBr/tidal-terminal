import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { WebSocket } from "ws";
import { commandsOf } from "./commands.ts";
import { audioFormat, TRANSCRIBE_LIMIT, Transcriber } from "./transcribe.ts";
import { nanoAgents, type Config } from "./config.ts";
import { ProjectFiles, registerFileRoutes, sendFile } from "./files.ts";
import { ProjectHistory, registerHistoryRoutes } from "./project-history.ts";
import { installGate } from "./gate.ts";
import type { Previews } from "./previews.ts";
import type { Bridge, IdentityStatus, Message } from "./ghostly/bridge.ts";
import { bare } from "./guests.ts";
import { isVoiceLine, voiceLine } from "./voice-line.ts";
import type { CommitOnSend } from "./commit-on-send.ts";
import type { GhostlyEvent } from "./ghostly/client.ts";
import { CHANNEL, type Metrics } from "./metrics.ts";
import { isSent } from "./sessions.ts";
import { Settings, type Db } from "./state.ts";
import { standingName } from "./panel-path.ts";
import { FakeStatus, Standing, type AgentView, type StatusSource } from "./standing.ts";
import { registerSwitchRoutes, type SwitchDeps } from "./switch-api.ts";

declare module "fastify" {
  interface FastifyInstance {
    /** 1.0.0: tells every open page to load the projects again (a change that did not come through a route). */
    projectsChanged: () => void;
  }
}

export const VERSION = "0.3.1";
export { CHANNEL };

export interface AppDeps {
  config: Config;
  db: Db;
  bridge: Bridge;
  metrics: Metrics;
  /** Built browser shell (D2); served when present. */
  webDir?: string;
  /** Tests only: a faster heartbeat than PING_MS. */
  pingMs?: number;
  logger?: boolean;
  /** What lights "working" and "down" (D21). The server passes RelayStatus (0.3.1); default: the settable fake (tests). */
  status?: StatusSource;
  /** How long a message.sent waits for the page to claim it before it counts as sent elsewhere (0.3.1 Q2). */
  otherGraceMs?: number;
  /** 0.4.0 P2: project header switches. Absent = projects off. */
  switches?: SwitchDeps;
  /** 1.0.0: commits his outstanding edits before a message leaves (item 4). */
  commitOnSend?: CommitOnSend;
  /** 1.0.0: the agents' finished pages (item 24). Absent = off. */
  previews?: Previews;
}

/** Largest upload from the composer (D7): files and voice notes. */
export const UPLOAD_LIMIT = 100 * 1024 * 1024;
/** Shown in the page rather than downloaded: pictures and sound. Anything else is an attachment, never run here. */
const INLINE = /^(image\/(png|jpeg|gif|webp)|audio\/[a-z0-9.+-]+)$/;

/** Server messages on the browser stream. */
export type StreamMessage =
  | { type: "status"; identities: IdentityStatus[] }
  | { type: "chat"; identity: string; chat: string; messages: Message[] }
  | { type: "agents"; identity: string | null; agents: AgentView[] }
  | { type: "projects" }
  /** Sent every PING_MS, so a browser can tell a quiet stream from a dead one (0.5.1). */
  | { type: "ping" };

/** Messages as the page shows them: without the lines meant for the owner agent only. */
const shown = (messages: Message[]) => messages.filter((m) => m.from !== "me" || !isVoiceLine(m.text)).map((m) => (m.text.includes("⚑") ? { ...m, text: bare(m.text) } : m));

const PING_MS = 20_000;
/** Messages per refresh: the same as the browser asks for on opening a chat, so a refresh never shortens it. */
const HISTORY = 200;

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db, bridge, metrics } = deps;
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 256 * 1024 });
  installGate(app, { allowedLogin: config.allowedLogin, trustedProxies: config.trustedProxies, db, own: { address: config.address } });
  await app.register(fastifyWebsocket);
  const status = deps.status ?? new FakeStatus();
  const standing = new Standing(config.standing, bridge, new Settings(db), status);
  // 1.0.0 items 9 and 11: which of Mainiak's chats an agent's own chat id means, and back.
  const projectChats = () => deps.switches?.chats?.list() ?? [];
  standing.chatOf = (agent, agentChat) => projectChats().find((c) => c.owner === agent && c.agentChat === agentChat)?.id;
  const marked = (identity: string, chat: string, messages: Message[]): Message[] => {
    if (identity !== standing.identity || !status.scheduled) return messages;
    const agent = config.standing.agents.find((a) => a.chat === chat);
    const own = agent ? undefined : projectChats().find((c) => c.id === chat);
    const sent = agent ? status.scheduled(agent.id, null) : own ? status.scheduled(own.owner, own.agentChat) : [];
    return sent.length ? messages.map((m) => (m.from !== "me" && sent.some((s) => isSent(s, m)) ? { ...m, scheduled: true } : m)) : messages;
  };
  const agentsMessage = (): StreamMessage => ({ type: "agents", identity: standing.identity, agents: standing.agents() });

  const clients = new Set<WebSocket>();
  const broadcast = (message: StreamMessage) => {
    const text = JSON.stringify(message);
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(text);
  };

  // 0.5.1: a socket that did not answer the last ping is gone (a phone that slept or changed networks): close it.
  const answered = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const ws of clients) {
      if (!answered.has(ws)) { ws.terminate(); continue; }
      answered.delete(ws);
      ws.ping();
    }
    broadcast({ type: "ping" });
  }, deps.pingMs ?? PING_MS);
  heartbeat.unref();

  // A burst of events for one chat (sent, then delivered) becomes one history fetch.
  const pending = new Map<string, NodeJS.Timeout>();
  const refresh = (identity: string, chat: string) => {
    const key = `${identity}\u0000${chat}`;
    if (pending.has(key)) return;
    pending.set(key, setTimeout(async () => {
      pending.delete(key);
      try {
        const all = await bridge.get(identity).history(chat, HISTORY), messages = shown(all);
        standing.take(identity, chat, all); // the agent's seen mark may sit on a line the page leaves out
        broadcast({ type: "chat", identity, chat, messages: marked(identity, chat, messages) });
      } catch (error) {
        app.log.warn({ identity, chat, err: (error as Error).message }, "history refresh failed");
      }
    }, 150));
  };

  const onChat = (identity: string, chat: string) => refresh(identity, chat);
  const onStatus = () => broadcast({ type: "status", identities: bridge.status() });
  const onAgents = () => broadcast(agentsMessage());
  standing.on("change", onAgents);
  // The message often arrives before NanoClaw records its delivery: the chat is sent again once the task's mark is known.
  const onScheduled = (agent: string, agentChat: string | null) => {
    const chat = agentChat === null ? standing.agent(agent)?.chat : standing.chatOf(agent, agentChat);
    if (chat && standing.identity) refresh(standing.identity, chat);
  };
  status.on("scheduled", onScheduled);
  // The standing chats are read again whenever the work identity (re)connects: a card may have come meanwhile.
  const onConnect = (identity: string, s: IdentityStatus) => {
    standing.changed();
    if (identity === standing.identity && s.connected) void standing.refreshAll();
  };
  const wasDown = new Set<string>();
  const onIdentityStatus = (identity: string, status: IdentityStatus) => {
    if (status.daemon === "restarting" && !wasDown.has(identity)) { wasDown.add(identity); metrics.log({ channel: CHANNEL, identity, kind: "daemon-down", detail: status.lastError }); }
    if (status.daemon === "running" && wasDown.has(identity)) { wasDown.delete(identity); metrics.log({ channel: CHANNEL, identity, kind: "daemon-up" }); }
  };
  // Send to delivered (D9): when each of my messages left, by message id. Dropped on delivered or failed, or after a day.
  const sentAt = new Map<string, number>();
  const SENT_TTL = 24 * 3600 * 1000;
  const noteSent = (messageId: string | undefined, at: number) => {
    if (!messageId) return;
    for (const [id, t] of sentAt) { if (at - t > SENT_TTL) sentAt.delete(id); else break; }
    sentAt.delete(messageId);
    sentAt.set(messageId, at);
  };
  const sinceSent = (messageId: unknown, at: number): number | null => {
    if (typeof messageId !== "string" || !sentAt.has(messageId)) return null;
    const t = sentAt.get(messageId)!;
    sentAt.delete(messageId);
    return Math.max(0, at - t);
  };
  // 0.3.1 Q2: every message I send counts once as an "out", tagged by where it was sent from. The page logs its own
  // sends; the daemon's message.sent covers every client. A message.sent can arrive before the page's send call
  // returns its id, so it is decided after a grace period, and later still while a page send to that chat is open.
  const counted = new Map<string, number>();
  const inflight = new Map<string, number>();
  const otherTimers = new Set<NodeJS.Timeout>();
  const OTHER_GRACE = deps.otherGraceMs ?? 3000;
  const countedOut = (messageId: string | undefined, at: number) => {
    if (!messageId) return;
    for (const [id, t] of counted) { if (at - t > SENT_TTL) counted.delete(id); else break; }
    counted.delete(messageId);
    counted.set(messageId, at);
  };
  const fromPage = async <T>(identity: string, chat: string, send: () => Promise<T>): Promise<T> => {
    const key = `${identity}\u0000${chat}`;
    inflight.set(key, (inflight.get(key) ?? 0) + 1);
    try { return await send(); } finally {
      const n = (inflight.get(key) ?? 1) - 1;
      if (n) inflight.set(key, n); else inflight.delete(key);
    }
  };
  // 1.0.0 item 4: his edits go to the agent before his message does.
  const commitFirst = async (identity: string, chat: string) => { if (identity === config.standing.identity) await deps.commitOnSend?.before(chat); };
  const noteOther = (identity: string, chat: string, messageId: string, at: number) => {
    const decide = () => {
      if (counted.has(messageId)) return;
      if (inflight.has(`${identity}\u0000${chat}`)) return wait();
      countedOut(messageId, Date.now());
      metrics.log({ channel: CHANNEL, identity, kind: "out", exchange: chat, at, detail: messageId, source: "other" });
    };
    const wait = () => {
      const t = setTimeout(() => { otherTimers.delete(t); decide(); }, OTHER_GRACE);
      otherTimers.add(t);
    };
    if (!counted.has(messageId)) wait();
  };
  const onEvent = (identity: string, event: GhostlyEvent) => {
    if (event.type === "message.received" && event.chat) metrics.log({ channel: CHANNEL, identity, kind: "in", exchange: event.chat, at: event.at });
    if (event.type === "message.sent" && event.chat && typeof event.messageId === "string") noteOther(identity, event.chat, event.messageId, typeof event.at === "number" ? event.at : Date.now());
    // 0.5.0: Mainiak wrote in a project chat, from any client.
    if (event.type === "message.sent" && event.chat && identity === config.standing.identity) {
      const { chats, panel, switches: held } = deps.switches ?? {};
      const chat = panel && chats?.list().find((c) => c.id === event.chat);
      const state = chat ? held?.state(chat.project, chat.owner) : null;
      if (chat) panel.mainiakWrote(chat.project, chat.owner, state === "direct" || state === "approval");
      // His standing chat with an agent, whose panel the agent can write once it has a mirror (its first project).
      const own = chat ? undefined : nanoAgents(config.standing.agents).find((a) => a.chat === event.chat);
      if (own) panel?.mainiakWrote(standingName(own.id), own.id, !!held?.forAgent(own.id).size);
    }
    if (event.type === "message.delivery" && event.chat) {
      const at = typeof event.at === "number" ? event.at : Date.now();
      if (event.delivery === "delivered") metrics.log({ channel: CHANNEL, identity, kind: "delivered", exchange: event.chat, at: event.at, ms: sinceSent(event.messageId, at), detail: typeof event.messageId === "string" ? event.messageId : null });
      if (event.delivery === "failed") { sinceSent(event.messageId, at); metrics.log({ channel: CHANNEL, identity, kind: "failed", exchange: event.chat, at: event.at, ok: false, detail: typeof event.error === "string" ? event.error : null }); }
    }
  };
  bridge.on("chat", onChat);
  bridge.on("status", onStatus);
  bridge.on("status", onIdentityStatus);
  bridge.on("event", onEvent);
  bridge.on("status", onConnect);
  app.addHook("onClose", async () => {
    bridge.off("chat", onChat);
    bridge.off("status", onStatus);
    bridge.off("status", onIdentityStatus);
    bridge.off("event", onEvent);
    bridge.off("status", onConnect);
    standing.off("change", onAgents);
    status.off("scheduled", onScheduled);
    clearInterval(heartbeat);
    for (const t of pending.values()) clearTimeout(t);
    for (const t of otherTimers) clearTimeout(t);
    for (const ws of clients) ws.close();
  });

  // 1.0.0 item 22: off until the config names the service.
  const { url: whisper, tokenFile } = config.transcription;
  const transcriber = whisper && tokenFile ? new Transcriber(whisper, tokenFile) : null;
  app.addHook("onClose", async () => transcriber?.close());

  app.get("/api/health", async () => ({ ok: true, version: VERSION, transcription: !!transcriber }));
  app.get("/api/status", async () => ({ identities: bridge.status() }));

  app.get<{ Params: { id: string } }>("/api/identities/:id/chats", async (req) => ({ chats: await bridge.get(req.params.id).chats() }));

  app.get<{ Params: { id: string; chat: string }; Querystring: { limit?: string } }>("/api/identities/:id/chats/:chat/history", async (req) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 50) || 50));
    return { messages: marked(req.params.id, req.params.chat, shown(await bridge.get(req.params.id).history(req.params.chat, limit))) };
  });

  app.post<{ Params: { id: string; chat: string }; Body: { text?: unknown } }>("/api/identities/:id/chats/:chat/send", async (req, reply) => {
    const text = req.body?.text;
    if (typeof text !== "string" || !text.trim()) return reply.code(400).send({ error: "text is required" });
    const identity = bridge.get(req.params.id);
    const outgoing = identity.id === config.standing.identity ? deps.switches?.guests?.address(req.params.chat, text) ?? text : text;
    await commitFirst(identity.id, req.params.chat);
    const started = Date.now();
    const result = await fromPage(identity.id, req.params.chat, () => identity.send(req.params.chat, outgoing));
    noteSent(result?.messageId, started);
    countedOut(result?.messageId, started);
    // D9: the "out" carries how long the daemon's send call took, and the message id (detail).
    metrics.log({ channel: CHANNEL, identity: identity.id, kind: "out", exchange: req.params.chat, ms: Date.now() - started, detail: result?.messageId ?? null, source: "page" });
    refresh(identity.id, req.params.chat);
    return result;
  });

  // D6: a failed message, sent again under the same id. The daemon refuses a delivered one.
  app.post<{ Params: { id: string; chat: string; message: string } }>("/api/identities/:id/chats/:chat/messages/:message/retry", async (req) => {
    const identity = bridge.get(req.params.id);
    await commitFirst(identity.id, req.params.chat);
    const started = Date.now();
    const result = await fromPage(identity.id, req.params.chat, () => identity.retry(req.params.chat, req.params.message));
    noteSent(req.params.message, started);
    countedOut(req.params.message, started);
    refresh(identity.id, req.params.chat);
    return result;
  });

  app.get("/api/agents", async () => ({ identity: standing.identity, agents: standing.agents() }));
  // P1 D9 unread: the client opened (or is showing) the agent's standing chat.
  app.post<{ Params: { id: string } }>("/api/agents/:id/seen", async (req) => { standing.seen(req.params.id); return { ok: true }; });
  app.put<{ Body: { order?: unknown } }>("/api/strip", async (req) => ({ order: standing.setOrder(req.body?.order) }));

  app.post<{ Params: { id: string; chat: string }; Body: { message?: unknown; button?: unknown } }>("/api/identities/:id/chats/:chat/press", async (req, reply) => {
    const { message, button } = req.body ?? {};
    if (typeof message !== "string" || typeof button !== "string") return reply.code(400).send({ error: "message and button are required" });
    const identity = bridge.get(req.params.id);
    await commitFirst(identity.id, req.params.chat);
    const result = await fromPage(identity.id, req.params.chat, () => identity.press(req.params.chat, message, button));
    countedOut(result?.replyId ?? undefined, Date.now());
    metrics.log({ channel: CHANNEL, identity: identity.id, kind: "out", exchange: req.params.chat, detail: "press", source: "page" });
    refresh(identity.id, req.params.chat);
    return result;
  });

  // 1.0.0 item 10: what the `/` menu offers in a chat. A guest chat never offers the owner's commands: the host refuses them there.
  app.get<{ Params: { id: string; chat: string } }>("/api/identities/:id/chats/:chat/commands", async (req) => {
    const { id, chat } = req.params;
    if (id !== config.standing.identity) return { commands: [] };
    const guest = deps.switches?.guests?.channels().find((c) => c.chat === chat);
    const owner = guest?.agent ?? projectChats().find((c) => c.id === chat)?.owner;
    const agent = config.standing.agents.find((a) => (owner ? a.id === owner : a.chat === chat));
    return { commands: agent ? commandsOf(agent, config.sessions.dir).filter((c) => !guest || !c.owner) : [] };
  });

  // Uploads come as the raw bytes; the name and whether it is a voice note ride in the query (D5, D7).
  const uploads = join(config.dataDir, "uploads");
  // In its own scope, so every type (text/plain and JSON too) arrives as bytes here and nowhere else.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: UPLOAD_LIMIT }, (_req, body, done) => done(null, body));
    scope.post("/api/transcriptions", { bodyLimit: TRANSCRIBE_LIMIT }, async (req, reply) => {
      if (!transcriber) return reply.code(404).send({ error: "transcription is not set up" });
      const body = req.body as unknown;
      if (!Buffer.isBuffer(body) || !body.length) return reply.code(400).send({ error: "the recording is empty" });
      const id = transcriber.start(body, audioFormat(String(req.headers["content-type"] ?? "")));
      return id ? { id } : reply.code(429).send({ error: "too many recordings wait to be transcribed" });
    });
    scope.post<{ Params: { id: string; chat: string }; Querystring: { name?: string; voice?: string } }>("/api/identities/:id/chats/:chat/files", { bodyLimit: UPLOAD_LIMIT }, async (req, reply) => {
      const body = req.body as unknown;
      if (!Buffer.isBuffer(body) || !body.length) return reply.code(400).send({ error: "the file is empty" });
      const identity = bridge.get(req.params.id);
      const voice = req.query.voice === "1";
      const name = basename(String(req.query.name ?? "")).replace(/[\u0000-\u001f\\/]/g, "").slice(0, 200) || (voice ? "voice.webm" : "file");
      const mime = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const dir = join(uploads, randomUUID());
      mkdirSync(dir, { recursive: true });
      const path = join(dir, name);
      try {
        writeFileSync(path, body);
        await commitFirst(identity.id, req.params.chat);
        // The daemon copies the bytes into its own store before it answers; the upload is not kept.
        const result = await fromPage(identity.id, req.params.chat, () => identity.sendFile(req.params.chat, path, { name, ...(/^[a-z]+\/[a-z0-9.+-]+$/.test(mime) ? { mime } : {}), voice }));
        countedOut(result?.messageId, Date.now());
        metrics.log({ channel: CHANNEL, identity: identity.id, kind: "out", exchange: req.params.chat, detail: voice ? "voice" : "file", source: "page" });
        // After the note, so one that did not go leaves no line behind; not waited for, and never the note's failure.
        const line = voice && identity.id === config.standing.identity ? voiceLine(name) : null;
        if (line) void fromPage(identity.id, req.params.chat, () => identity.send(req.params.chat, line)).then((r) => countedOut(r?.messageId, Date.now()), (err: Error) => app.log.warn({ err: err.message }, "the agent was not told where the voice note began and finished"));
        refresh(identity.id, req.params.chat);
        return result;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  app.get<{ Params: { id: string } }>("/api/transcriptions/:id", async (req, reply) =>
    transcriber?.view(req.params.id) ?? reply.code(404).send({ error: "the transcription is gone; try again" }));
  app.delete<{ Params: { id: string } }>("/api/transcriptions/:id", async (req) => { transcriber?.drop(req.params.id); return { ok: true }; });

  // A message's file, fetched from the daemon once and kept; byte ranges for the phone's audio player.
  const files = join(config.dataDir, "files");
  const chatFile = async (id: string, file: string): Promise<string> => {
    const identity = bridge.get(id);
    const path = join(files, identity.id, createHash("sha256").update(file).digest("hex").slice(0, 32));
    if (!existsSync(path)) {
      mkdirSync(join(files, identity.id), { recursive: true });
      await identity.saveFile(file, path);
    }
    return path;
  };
  app.get<{ Params: { id: string; file: string }; Querystring: { mime?: string; name?: string } }>("/api/identities/:id/files/:file", async (req, reply) => {
    const path = await chatFile(req.params.id, req.params.file);
    const mime = String(req.query.mime ?? "").toLowerCase();
    const type = /^[a-z]+\/[a-z0-9.+-]+$/.test(mime) ? mime : "application/octet-stream";
    return sendFile(req, reply, path, type, { name: basename(String(req.query.name ?? "file")), inline: INLINE.test(type), cache: "private, max-age=86400" });
  });

  let projectsChanged = () => {};
  app.decorate("projectsChanged", () => projectsChanged());
  if (deps.switches) {
    let queued: NodeJS.Timeout | null = null;
    // A flip can move several projects at once; one nudge, then the page refetches.
    const changed = () => { if (!queued) queued = setTimeout(() => { queued = null; broadcast({ type: "projects" }); }, 50); };
    projectsChanged = changed;
    app.get("/api/behind", async () => deps.commitOnSend?.view() ?? { agents: {}, projects: [] });
    registerSwitchRoutes(app, deps.switches, status, () => nanoAgents(config.standing.agents).map((a) => a.id), changed);
    const held = new ProjectFiles(deps.switches.store), panel = deps.switches.panel;
    held.onWrite = () => panel?.onWrite?.(); // out to the agents' folders, like any change of Mainiak's
    registerFileRoutes(app, held, chatFile, changed);
    app.get<{ Params: { project: string } }>("/api/projects/:project/previews", async (req) => (await deps.previews?.list(req.params.project)) ?? { on: false, pages: [] });
    registerHistoryRoutes(app, new ProjectHistory(deps.switches.store));
  }

  if (config.dev && status instanceof FakeStatus) {
    app.post<{ Body: { agent?: unknown; working?: unknown; flag?: unknown } }>("/api/dev/working", async (req) => {
      const flag = ["working", "blocked", "asleep", "down"].includes(String(req.body?.flag)) ? String(req.body?.flag) as "working" : "working";
      status.set(String(req.body?.agent), req.body?.working === true, flag);
      return { agents: standing.agents() };
    });
  }

  app.get("/ws", { websocket: true }, (socket) => {
    clients.add(socket);
    answered.add(socket);
    socket.on("pong", () => answered.add(socket));
    standing.watch(1);
    socket.on("close", () => { if (clients.delete(socket)) standing.watch(-1); });
    socket.send(JSON.stringify({ type: "status", identities: bridge.status() } satisfies StreamMessage));
    socket.send(JSON.stringify(agentsMessage()));
  });

  if (deps.webDir && existsSync(deps.webDir)) {
    await app.register(fastifyStatic, { root: deps.webDir, prefix: "/" });
  }

  app.setErrorHandler((error, req, reply) => {
    const { statusCode, message } = error as { statusCode?: number; message?: string };
    req.log.warn({ err: message }, "request failed");
    reply.code(statusCode ?? 502).send({ error: message ?? "request failed" });
  });

  return app;
}
