import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { FastifyInstance } from "fastify";
import { buildApp, type StreamMessage } from "../../server/app.ts";
import { resolveConfig } from "../../server/config.ts";
import { Bridge, IdentityBridge } from "../../server/ghostly/bridge.ts";
import { ManagedDaemon } from "../../server/ghostly/daemon.ts";
import { DaemonConnection } from "../../server/ghostly/client.ts";
import { Metrics } from "../../server/metrics.ts";
import { openDb, Settings } from "../../server/state.ts";
import { FAKE_BIN, tempHome, until } from "./helpers.ts";

const LOGIN = "mainiak@example.com";
const H = { "tailscale-user-login": LOGIN };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function setup(pingMs?: number) {
  const t = tempHome("a");
  const config = resolveConfig({ allowedLogin: LOGIN, ghostly: { bin: FAKE_BIN, home: t.home, identities: [{ id: "a", profile: "a" }] } }, t.home);
  const db = openDb(":memory:");
  const bridge = new Bridge();
  const daemon = new ManagedDaemon({ bin: FAKE_BIN, home: t.home, profile: "a", backoffMs: 100 });
  bridge.add(new IdentityBridge("a", daemon, new Settings(db)));
  const metrics = new Metrics(db);
  const app = await buildApp({ config, db, bridge, metrics, pingMs });
  cleanups.push(t.done, () => bridge.stop(), () => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  await bridge.start();
  await until(() => bridge.status()[0].connected, 10_000, "connected");
  const port = (app.server.address() as { port: number }).port;
  return { app, bridge, daemon, metrics, port };
}

function stream(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: H });
  const got: StreamMessage[] = [];
  ws.on("message", (d) => got.push(JSON.parse(d.toString())));
  cleanups.push(() => ws.close());
  return { ws, got };
}

describe("app", () => {
  it("serves health and status behind the gate", async () => {
    const { app } = await setup();
    expect((await app.inject({ url: "/api/health" })).statusCode).toBe(403);
    const health = await app.inject({ url: "/api/health", headers: H });
    expect(health.json()).toMatchObject({ ok: true });
    expect((await app.inject({ url: "/api/status", headers: H })).json()).toMatchObject({ identities: [{ id: "a", daemon: "running", connected: true }] });
    expect((await app.inject({ url: "/api/identities/zz/chats", headers: H })).statusCode).toBe(404);
  });

  it("0.5.1: the stream keeps a live browser through its pings and closes one that stopped answering", async () => {
    const { port } = await setup(150);
    const live = stream(port);
    const dead = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: H, autoPong: false });
    dead.on("error", () => {});
    cleanups.push(() => dead.terminate());
    await until(() => dead.readyState === WebSocket.CLOSED, 5000, "dead socket closed");
    await until(() => live.got.filter((m) => m.type === "ping").length >= 5, 5000, "pings");
    expect(live.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("refuses the stream without the login", async () => {
    const { port } = await setup();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.on("error", () => {});
    cleanups.push(() => ws.terminate());
    const code = await new Promise<number>((resolve) => ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
    expect(code).toBe(403);
  });

  it("sends through the API, streams the chat and logs metrics", async () => {
    const { app, port, metrics, daemon } = await setup();
    const { got } = stream(port);
    await until(() => got.some((m) => m.type === "status"), 5000, "status");

    expect((await app.inject({ method: "POST", url: "/api/identities/a/chats/c1/send", headers: H, payload: { text: " " } })).statusCode).toBe(400);
    const sent = await app.inject({ method: "POST", url: "/api/identities/a/chats/c1/send", headers: H, payload: { text: "ping" } });
    expect(sent.statusCode).toBe(200);
    const delivered = await until(() => got.find((m) => m.type === "chat" && m.messages.at(-1)?.delivery === "delivered"), 5000, "delivered on stream");
    expect(delivered).toMatchObject({ identity: "a", chat: "c1" });

    const direct = await DaemonConnection.open(daemon.socket!, daemon.profileDir);
    cleanups.push(() => direct.close());
    await direct.call("test.receive", { chat: "c1", text: "pong" });
    await until(() => got.some((m) => m.type === "chat" && m.messages.some((x) => x.text === "pong")), 5000, "pong on stream");

    const history = await app.inject({ url: "/api/identities/a/chats/c1/history?limit=10", headers: H });
    expect(history.json().messages.map((m: { text: string }) => m.text)).toEqual(["ping", "pong"]);
    const kinds = metrics.events(0, Date.now() + 1).map((e) => e.kind);
    expect(kinds).toEqual(["out", "delivered", "in"]);
    expect(metrics.summary(0, Date.now() + 1)[0]).toMatchObject({ channel: "tidal", exchanges: 1, reliability: 1 });
  });

  it("reports a daemon crash, restarts it and logs down/up", async () => {
    const { daemon, port, metrics, bridge } = await setup();
    const { got } = stream(port);
    await until(() => got.length, 5000, "first status");
    process.kill(daemon.pid!, "SIGKILL");
    await until(() => got.some((m) => m.type === "status" && m.identities[0].daemon === "restarting"), 5000, "restarting on stream");
    await until(() => bridge.status()[0].connected && bridge.status()[0].restarts === 1, 15_000, "reconnected");
    await until(() => metrics.events(0, Date.now() + 1).some((e) => e.kind === "daemon-up"), 5000, "daemon-up");
    expect(metrics.events(0, Date.now() + 1).map((e) => e.kind)).toEqual(["daemon-down", "daemon-up"]);
  });
});
