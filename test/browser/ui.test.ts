import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { createServer, type Server } from "node:http";
import puppeteer, { type Browser, type BrowserContext, type Page } from "puppeteer-core";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../server/app.ts";
import { resolveConfig } from "../../server/config.ts";
import { Bridge, IdentityBridge, type Message } from "../../server/ghostly/bridge.ts";
import { DaemonConnection } from "../../server/ghostly/client.ts";
import { ManagedDaemon } from "../../server/ghostly/daemon.ts";
import { Metrics } from "../../server/metrics.ts";
import { FakeStatus } from "../../server/standing.ts";
import { openDb, Settings } from "../../server/state.ts";
import { serveProxy } from "../live/serve-proxy.ts";
import { FAKE_BIN, tempHome, until } from "../unit/helpers.ts";

/**
 * Browser tests for release 1 (spec T15–T19, T21): the built app (`npm run build` first) in headless Chromium against
 * the fake daemon and the fake status source, behind a stand-in for Serve. Screenshots go to test-output/r1.
 */
const LOGIN = "mainiak@example.com";
const H = { "tailscale-user-login": LOGIN };
const WEB = resolve(import.meta.dirname, "../../web/dist");
const OUT = resolve(import.meta.dirname, "../../test-output/r1");
const CHROMIUM = process.env.CHROMIUM ?? "/usr/bin/chromium";
const AGENTS = [["alleniak", "al"], ["regalis", "re"], ["picta", "pi"], ["lignorum", "li"], ["crispatus", "cr"], ["paludosus", "pa"]] as const;

/** A 240×140 diagonal gradient PNG, so the picture shows in screenshots. */
function picture(): Buffer {
  const w = 240, h = 140, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([40 + x * 0.8, 90 + y, 200 - x * 0.3], y * (w * 3 + 1) + 1 + x * 3);
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let r = 0xffffffff; for (const x of b) r = table[(r ^ x) & 255] ^ (r >>> 8); return (r ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

let t: ReturnType<typeof tempHome>;
let app: FastifyInstance;
let bridge: Bridge;
let raw: DaemonConnection;
let proxy: Server;
let browser: Browser;
let base = "";
let whisper: Server;
let hear: () => Promise<string | null> = async () => null;
const status = new FakeStatus();
const card = { kind: "buttons" as const, id: "ask-1", buttons: [{ id: "a", label: "A · Seal (rec.)" }, { id: "b", label: "B · Hold" }, { id: "o", label: "Other" }] };

const receive = (chat: string, text: string, extra: object = {}) => raw.call<{ messageId: string }>("test.receive", { chat, text, ...extra });
const history = async (chat: string) => (await app.inject({ url: `/api/identities/work/chats/${chat}/history`, headers: H })).json().messages as Message[];
const working = (agent: string, on: boolean, flag = "working") => app.inject({ method: "POST", url: "/api/dev/working", headers: H, payload: { agent, working: on, flag } });

/** Starts a voice note from the corner; the finger is still down when it returns. */
const recordNote = async (page: Page) => {
  const sw = (await (await page.$("[data-testid=switcher]"))!.boundingBox())!;
  const x = sw.x + sw.width * 0.32, y = sw.y + sw.height * 0.32;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.waitForSelector(".radial");
  await page.mouse.move(x - 70, y, { steps: 4 });
  await page.waitForSelector("[data-testid=switcher].rec", { timeout: 3000 });
  await pause(1200);
  return { x: x - 70, y };
};

beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  t = tempHome("work");
  // Item 22: a stand-in for the transcription service; `hear` answers when the test lets it.
  whisper = createServer((req, res) => { req.resume(); req.on("end", async () => { const text = await hear(); res.writeHead(text === null ? 500 : 200).end(JSON.stringify({ text })); }); });
  await new Promise<void>((r) => whisper.listen(0, "127.0.0.1", r));
  writeFileSync(join(t.home, "token"), "t");
  const config = resolveConfig({
    allowedLogin: LOGIN, dev: true,
    ghostly: { bin: FAKE_BIN, home: t.home, identities: [{ id: "work", profile: "work" }] },
    standing: { identity: "work", agents: AGENTS.map(([id, glyph], i) => ({ id, glyph, chat: `c${i + 1}`, ...(id === "alleniak" ? { group: "g-al" } : {}) })) },
    sessions: { dir: join(t.home, "sessions"), transcripts: null },
    transcription: { url: `http://127.0.0.1:${(whisper.address() as { port: number }).port}/`, tokenFile: join(t.home, "token") },
  }, t.home);
  mkdirSync(join(t.home, "sessions/g-al/s1"), { recursive: true });
  const command = (name: string, hint = "", aliases: string[] = []) => ({ name, description: `What ${name} does, in one line that is long enough to be cut on a phone`, hint, aliases, owner: true });
  writeFileSync(join(t.home, "sessions/g-al/s1/.commands.json"), JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), commands: [command("clear"), command("compact", "<instructions>"), command("context"), command("rename", "[name]", ["title"]), ...Array.from({ length: 30 }, (_, i) => command(`skill-${i}`))] }));
  // The fake daemon starts with these chats, one standing chat per agent.
  const chats = AGENTS.map(([id], i) => ({ id: `c${i + 1}`, name: id, live: true, lastMessageAt: null, pairing: null }));
  writeFileSync(join(t.home, "profiles", "work", "fake-state.json"), JSON.stringify({ seq: 0, journal: [], chats, messages: [] }));
  const db = openDb(":memory:");
  bridge = new Bridge();
  const daemon = new ManagedDaemon({ bin: FAKE_BIN, home: t.home, profile: "work", backoffMs: 100 });
  bridge.add(new IdentityBridge("work", daemon, new Settings(db)));
  app = await buildApp({ config, db, bridge, metrics: new Metrics(db), status, webDir: WEB });
  await app.listen({ host: "127.0.0.1", port: 0 });
  await bridge.start();
  await until(() => bridge.status()[0].connected, 10_000, "connected");
  raw = await DaemonConnection.open(daemon.socket!, daemon.profileDir);
  const p = await serveProxy((app.server.address() as { port: number }).port, LOGIN);
  proxy = p.server;
  base = `http://127.0.0.1:${p.port}`;

  // A standing chat with something of everything: Markdown, a card, a picture, a file.
  await receive("c1", "Transmission received.\n\n**Phase C1** done:\n- strip\n- standing chats\n\n`npm test` passes. See https://example.com/spec.");
  await receive("c1", "Seal the layout?", { card });
  const png = picture();
  await receive("c1", "wide.png", { file: { id: "c1-in-1", name: "wide.png", size: png.length, mime: "image/png" }, bytes: png.toString("base64") });
  await receive("c1", "notes.pdf", { file: { id: "c1-in-2", name: "notes.pdf", size: 4, mime: "application/pdf" }, bytes: Buffer.from("%PDF").toString("base64") });
  await receive("c3", "Which vector?", { card: { ...card, id: "ask-2" } });
  await working("regalis", true);

  browser = await puppeteer.launch({
    executablePath: CHROMIUM, headless: true,
    args: ["--no-sandbox", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  proxy?.close();
  whisper?.closeAllConnections();
  whisper?.close();
  raw?.close();
  await bridge?.stop();
  await app?.close();
  t?.done();
});

type Device = { width: number; height: number; touch?: boolean; theme?: "dark" | "light"; motion?: "reduce" | "full" | "system"; reduced?: boolean; returnSends?: boolean };
const contexts: BrowserContext[] = [];
afterEach(async () => { while (contexts.length) await contexts.pop()!.close().catch(() => {}); });

async function open(d: Device): Promise<Page> {
  const ctx = await browser.createBrowserContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.error("pageerror:", e));
  await page.emulate({ viewport: { width: d.width, height: d.height, deviceScaleFactor: 1, isMobile: !!d.touch, hasTouch: !!d.touch }, userAgent: await browser.userAgent() });
  if (d.reduced) await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await page.evaluateOnNewDocument((s: string) => { if (!localStorage.getItem("tidal.device")) localStorage.setItem("tidal.device", s); }, JSON.stringify({ theme: d.theme ?? "dark", motion: d.motion ?? "system", returnSends: !!d.returnSends }));
  await page.goto(base, { waitUntil: "networkidle0" });
  await page.waitForSelector(".chat .msgs");
  return page;
}
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}/${name}.png` as `${string}.png` });
const lights = (page: Page) => page.$$eval(".strip .ag, .grid .ag", (els) => els.map((e) => [e.getAttribute("data-agent"), e.querySelector(".light")?.getAttribute("data-light") ?? "idle"]));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Phone: open the drawer and choose an agent. */
async function choose(page: Page, agent: string) {
  await page.click("[data-testid=menu]");
  await page.waitForSelector(".drawer-wrap.open");
  await pause(350);
  await page.click(`.grid .ag[data-agent="${agent}"]`);
  await page.waitForFunction((id) => document.querySelector(".chat .bar b")?.textContent === `# ${id}`, {}, agent);
}

describe("T15 look: themes and lights", () => {
  it("laptop, dark and light; every light distinct in greyscale", async () => {
    for (const theme of ["dark", "light"] as const) {
      const page = await open({ width: 1440, height: 900, theme });
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
      await until(async () => (await lights(page)).some(([, l]) => l === "working"), 5000, "working light");
      expect(Object.fromEntries(await lights(page))).toMatchObject({ alleniak: "waiting", regalis: "working", picta: "waiting", lignorum: "idle" });
      expect(await page.$(".md strong")).not.toBeNull();
      expect(await page.$$eval(".card-buttons button", (b) => b.map((x) => x.textContent))).toEqual(["A · Seal (rec.)", "B · Hold", "Other"]);
      await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>(".pic img")].every((i) => i.complete && i.naturalWidth > 0));
      expect(await page.$(".tile")).not.toBeNull();
      expect(await page.$$eval(".circ", (c) => [...new Set(c.map((x) => getComputedStyle(x).display))])).toEqual(theme === "dark" ? ["block"] : ["none"]);
      await shot(page, `t15-laptop-${theme}`);
      await page.addStyleTag({ content: "html{filter:grayscale(1)}" });
      await shot(page, `t15-laptop-${theme}-grey`);
    }
  });
});

describe("T16 layouts", () => {
  const sizes: Record<string, { width: number; height: number; touch?: boolean }> = { phone: { width: 390, height: 844, touch: true }, "tablet-portrait": { width: 820, height: 1180, touch: true }, "tablet-landscape": { width: 1180, height: 820, touch: true }, laptop: { width: 1440, height: 900 } };
  it("compact on phone and tablet portrait, wide on tablet landscape and laptop", async () => {
    for (const [name, size] of Object.entries(sizes)) {
      const page = await open(size);
      const cls = await page.$eval(".app", (e) => e.className);
      const compact = name === "phone" || name === "tablet-portrait";
      expect(cls, name).toContain(compact ? "compact" : "wide");
      expect(!!(await page.$("[data-testid=switcher]")), name).toBe(!!size.touch);
      expect(!!(await page.$("[data-testid=record]")), name).toBe(!size.touch);
      // No sideways scroll anywhere, and the last message clears the corner glow.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name).toBe(true);
      if (size.touch) {
        const clear = await page.evaluate(() => {
          const sw = document.querySelector(".sw")!.getBoundingClientRect();
          const pill = document.querySelector(".compose")!.getBoundingClientRect();
          const msgs = document.querySelector(".msgs")!;
          msgs.scrollTop = msgs.scrollHeight;
          const last = [...msgs.querySelectorAll(".m")].at(-1)!.getBoundingClientRect();
          // The glow is clipped to a circle of 42% of its box.
          return { pillRight: pill.right, glowCentre: sw.left + sw.width / 2, msgsBottom: last.bottom, glowTop: sw.top + sw.height * (0.5 - 0.42) };
        });
        expect(clear.pillRight, name).toBeLessThan(clear.glowCentre);
        expect(clear.msgsBottom, name).toBeLessThanOrEqual(clear.glowTop + 1);
      }
      await shot(page, `t16-${name}`);
    }
  });

  it("phone drawer: opens by button only, closes by button, scrim, Escape and edge drag", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    const isOpen = () => page.$eval(".drawer-wrap", (e) => e.classList.contains("open"));
    expect(await isOpen()).toBe(false);
    // A swipe in from the left edge does not open it.
    await page.mouse.move(2, 400); await page.mouse.down(); await page.mouse.move(200, 400, { steps: 8 }); await page.mouse.up();
    expect(await isOpen()).toBe(false);

    await page.click("[data-testid=menu]");
    expect(await isOpen()).toBe(true);
    await pause(300);
    await shot(page, "t16-phone-drawer");
    await page.click("[data-testid=drawer-close]");
    expect(await isOpen()).toBe(false);

    await page.click("[data-testid=menu]");
    await page.keyboard.press("Escape");
    expect(await isOpen()).toBe(false);

    await page.click("[data-testid=menu]");
    await pause(300);
    await page.mouse.click(380, 400);
    expect(await isOpen()).toBe(false);

    await page.click("[data-testid=menu]");
    await pause(300);
    const grip = (await (await page.$("[data-testid=drawer-grip]"))!.boundingBox())!;
    const gx = grip.x + grip.width / 2, gy = grip.y + grip.height / 2;
    await page.mouse.move(gx, gy); await page.mouse.down(); await page.mouse.move(gx - 120, gy, { steps: 6 }); await page.mouse.up();
    expect(await isOpen()).toBe(false);

    // Choosing an agent in the drawer opens its chat and closes the drawer.
    await page.click("[data-testid=menu]");
    await pause(300);
    await page.click('.grid .ag[data-agent="picta"]');
    expect(await isOpen()).toBe(false);
    await page.waitForFunction(() => document.querySelector(".chat .bar b")?.textContent === "# picta");
  });
});

describe("T17 send-switcher", () => {
  it("swipe up sends; tap only pulses; hold opens the radial; Agents opens the drawer", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    await choose(page, "lignorum");
    await page.type(".compose textarea", "Swiped up");
    const sw = (await (await page.$("[data-testid=switcher]"))!.boundingBox())!;
    const x = sw.x + sw.width * 0.32, y = sw.y + sw.height * 0.32;

    // Tap: a pulse, nothing sent.
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.up();
    expect(await page.$eval("[data-testid=switcher]", (e) => /pulse/.test(e.className))).toBe(true);
    await pause(300);
    expect((await history("c4")).length).toBe(0);

    // Swipe up: sent.
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 4, y - 70, { steps: 5 }); await page.mouse.up();
    await until(async () => (await history("c4")).some((m) => m.text === "Swiped up"), 5000, "sent");
    await page.waitForFunction(() => (document.querySelector(".compose textarea") as HTMLTextAreaElement).value === "");
    await page.waitForFunction(() => [...document.querySelectorAll(".msgs .m.me")].some((e) => e.textContent?.includes("Swiped up")));

    // Hold: the radial; release on Agents opens the drawer.
    await page.mouse.move(x, y); await page.mouse.down();
    await page.waitForSelector(".radial", { timeout: 2000 });
    expect(await page.$$eval(".radial .opt", (o) => o.map((e) => [(e as HTMLElement).dataset.opt, !!e.querySelector("svg"), e.textContent]))).toEqual([["voice", true, ""], ["agents", true, ""], ["chat", true, ""]]); // images, no words (1.0.0 item 23)
    await page.mouse.move(x - 55, y - 55, { steps: 4 });
    expect(await page.$eval(".radial .opt.on", (e) => (e as HTMLElement).dataset.opt)).toBe("agents");
    await pause(300);
    const [bloom, corner] = await page.evaluate(() => ["[data-testid=bloom]", "[data-testid=switcher]"].map((q) => { const r = document.querySelector(q)!.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width }; }));
    expect(bloom.w).toBeGreaterThan(corner.w * 1.5);
    expect(Math.abs(bloom.x - corner.x) + Math.abs(bloom.y - corner.y)).toBeLessThan(2);
    await shot(page, "t17-radial");
    await page.mouse.up();
    expect(await page.$(".radial")).toBeNull();
    expect(await page.$eval(".drawer-wrap", (e) => e.classList.contains("open"))).toBe(true);
  });

  it("laptop: Enter sends, Shift+Enter is a new line", async () => {
    const page = await open({ width: 1440, height: 900 });
    await page.click('.strip .ag[data-agent="crispatus"]');
    await page.type(".compose textarea", "line one");
    await page.keyboard.down("Shift"); await page.keyboard.press("Enter"); await page.keyboard.up("Shift");
    await page.type(".compose textarea", "line two");
    await page.keyboard.press("Enter");
    await until(async () => (await history("c5")).some((m) => m.text === "line one\nline two"), 5000, "sent with Enter");
  });
});

describe("T18 strip order and cards across clients", () => {
  it("dragging the strip saves the order for every client and survives a reload", async () => {
    const a = await open({ width: 1440, height: 900 });
    const b = await open({ width: 1440, height: 900 });
    const order = (p: Page) => p.$$eval(".strip .ag", (els) => els.map((e) => e.getAttribute("data-agent")));
    expect(await order(a)).toEqual(AGENTS.map(([id]) => id));
    const from = (await (await a.$('.strip .ag[data-agent="lignorum"]'))!.boundingBox())!;
    const to = (await (await a.$('.strip .ag[data-agent="alleniak"]'))!.boundingBox())!;
    await a.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await a.mouse.down();
    await a.mouse.move(from.x + from.width / 2, to.y + 4, { steps: 10 });
    expect(await a.$(".strip .drop")).not.toBeNull();
    await a.mouse.up();
    const want = ["lignorum", "alleniak", "regalis", "picta", "crispatus", "paludosus"];
    await until(async () => JSON.stringify(await order(b)) === JSON.stringify(want), 5000, "order on the other client");
    // Keyboard too: Alt+ArrowDown moves lignorum back one place.
    await a.focus('.strip .ag[data-agent="lignorum"]');
    await a.keyboard.down("Alt"); await a.keyboard.press("ArrowDown"); await a.keyboard.up("Alt");
    const next = ["alleniak", "lignorum", "regalis", "picta", "crispatus", "paludosus"];
    await until(async () => JSON.stringify(await order(b)) === JSON.stringify(next), 5000, "keyboard order");
    await b.reload({ waitUntil: "networkidle0" });
    await b.waitForSelector(".strip .ag");
    expect(await order(b)).toEqual(next);
    // The phone drawer shows the same order.
    const phone = await open({ width: 390, height: 844, touch: true });
    expect(await phone.$$eval(".grid .ag", (els) => els.map((e) => e.getAttribute("data-agent")))).toEqual(next);
  });

  it("a card answered on one client shows the choice on the other, and the light clears", async () => {
    const a = await open({ width: 1440, height: 900 });
    const b = await open({ width: 390, height: 844, touch: true });
    for (const p of [a, b]) await p.waitForSelector(".card-buttons button");
    // Both open on the last chat (alleniak is first in the strip); press on the laptop.
    await a.click('.strip .ag[data-agent="alleniak"]');
    const buttons = await a.$$(".card-buttons button");
    await buttons[0].click();
    for (const p of [a, b]) await p.waitForFunction(() => document.querySelector(".card-buttons button.chosen")?.textContent === "✓ A · Seal (rec.)", { timeout: 5000 });
    expect(await b.$$eval(".card-buttons button", (els) => els.every((e) => (e as HTMLButtonElement).disabled))).toBe(true);
    await until(async () => Object.fromEntries(await lights(a)).alleniak === "idle", 5000, "light cleared");
  });
});

describe("T19 lights and motion", () => {
  it("working arrives live; reduced motion stops the animation and hides the circuitry", async () => {
    const page = await open({ width: 1440, height: 900 });
    await working("crispatus", true);
    await until(async () => Object.fromEntries(await lights(page)).crispatus === "working", 5000, "live working");
    const animated = (p: Page) => p.$eval('.strip .ag[data-agent="crispatus"] .light', (e) => {
      const all = [e, ...e.querySelectorAll("*")].map((x) => getComputedStyle(x).animationName).filter((n) => n && n !== "none");
      return all.length > 0;
    });
    expect(await animated(page)).toBe(true);

    const calm = await open({ width: 1440, height: 900, reduced: true });
    expect(await calm.evaluate(() => document.documentElement.dataset.motion)).toBe("reduce");
    expect(await animated(calm)).toBe(false);
    expect(await calm.$$eval(".circ", (c) => c.every((x) => getComputedStyle(x).display === "none"))).toBe(true);

    // The device setting overrides the system: Full turns motion back on.
    await calm.click(".foot .link");
    await calm.click(".settings ::-p-text(Full)");
    expect(await calm.evaluate(() => document.documentElement.dataset.motion)).toBe("full");
    await calm.click(".settings .done");
    await working("crispatus", false);
  });
});

describe("T21 voice notes", () => {
  it("phone: hold, dwell on Voice records and stays on after release; swipe up sends it", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    await choose(page, "paludosus");
    const sw = (await (await page.$("[data-testid=switcher]"))!.boundingBox())!;
    const x = sw.x + sw.width * 0.32, y = sw.y + sw.height * 0.32;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.waitForSelector(".radial");
    await page.mouse.move(x - 70, y, { steps: 4 });
    await page.waitForSelector("[data-testid=switcher].rec", { timeout: 3000 });
    await page.mouse.up();
    await pause(1500);
    expect(await page.$("[data-testid=switcher].rec")).not.toBeNull();
    expect(await page.$eval(".rec-time", (e) => e.textContent)).toMatch(/^0:0[1-9]/);
    await shot(page, "t21-recording");
    // 1.0.0 item 25: a tap pauses, and the time stands still; another goes on.
    await page.mouse.click(x, y);
    await page.waitForSelector("[data-testid=switcher].paused");
    const still = await page.$eval(".rec-time", (e) => e.textContent);
    await pause(1300);
    expect(await page.$eval(".rec-time", (e) => e.textContent)).toBe(still);
    await page.mouse.click(x, y);
    await page.waitForSelector("[data-testid=switcher].recording");
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y - 70, { steps: 5 }); await page.mouse.up();
    await page.waitForSelector("[data-testid=switcher]:not(.rec)");
    const sent = await until(async () => (await history("c6")).find((m) => m.file?.voice), 8000, "voice note sent");
    expect(sent.file!.name).toMatch(/^voice-.*\.(webm|ogg|m4a)$/);
    expect(sent.file!.size).toBeGreaterThan(0);
  });

  it("phone: swipe down discards", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    const before = (await history("c6")).length;
    const sw = (await (await page.$("[data-testid=switcher]"))!.boundingBox())!;
    const x = sw.x + sw.width * 0.32, y = sw.y + sw.height * 0.32;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.waitForSelector(".radial");
    await page.mouse.move(x - 70, y, { steps: 4 });
    await page.waitForSelector("[data-testid=switcher].rec");
    await page.mouse.up();
    await pause(800);
    await page.mouse.move(x, y - 40); await page.mouse.down(); await page.mouse.move(x, y + 30, { steps: 5 }); await page.mouse.up();
    await page.waitForSelector("[data-testid=switcher]:not(.rec)");
    await pause(800);
    expect((await history("c6")).length).toBe(before);
  });

  it("laptop: hold the button to record, drag up to send", async () => {
    const page = await open({ width: 1440, height: 900 });
    await page.click('.strip .ag[data-agent="paludosus"]');
    const before = (await history("c6")).filter((m) => m.file?.voice).length;
    const r = (await (await page.$("[data-testid=record]"))!.boundingBox())!;
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.waitForSelector("[data-testid=record].rec", { timeout: 2000 });
    await page.mouse.up();
    await pause(1200);
    expect(await page.$("[data-testid=record].rec")).not.toBeNull();
    const r2 = (await (await page.$("[data-testid=record]"))!.boundingBox())!;
    await page.mouse.move(r2.x + r2.width / 2, r2.y + r2.height / 2); await page.mouse.down();
    await page.mouse.move(r2.x + r2.width / 2, r2.y - 60, { steps: 5 }); await page.mouse.up();
    await until(async () => (await history("c6")).filter((m) => m.file?.voice).length === before + 1, 8000, "laptop voice note");
    // The note plays in the chat.
    await page.waitForSelector(".m.me .audio .play");
  });
});

/** Release 2 (Send Feedback): T9–T11, T15 (D11). Screenshots go to test-output/r2. */
const OUT2 = resolve(import.meta.dirname, "../../test-output/r2");
const shot2 = (page: Page, name: string) => { mkdirSync(OUT2, { recursive: true }); return page.screenshot({ path: `${OUT2}/${name}.png` as `${string}.png` }); };
const mine = (page: Page, text: string) => page.$$eval(".msgs .m.me", (els, t) => els.filter((e) => e.textContent?.includes(t)).map((e) => ({ delivery: e.getAttribute("data-delivery"), cls: e.className, state: e.querySelector(".state")?.textContent ?? null })), text);

describe("T9 pending, failed and retry", () => {
  it("laptop: a failed send shows not delivered; tapping it retries the same message; the pulse and glow show", async () => {
    const page = await open({ width: 1440, height: 900 });
    await page.click('.strip .ag[data-agent="picta"]');
    expect(await page.$("[data-testid=glow]")).not.toBeNull();
    await page.type(".compose textarea", "lost #fail");
    await page.keyboard.press("Enter");
    // The bubble shows at once, then the daemon's verdict.
    await page.waitForFunction(() => [...document.querySelectorAll(".msgs .m.me")].some((e) => e.textContent?.includes("lost #fail")), { timeout: 2000 });
    await page.waitForSelector("[data-testid=retry]", { timeout: 5000 });
    const [failed] = await mine(page, "lost #fail");
    expect(failed.delivery).toBe("failed");
    expect(failed.state).toMatch(/not delivered/);
    expect(await mine(page, "lost #fail")).toHaveLength(1);
    await shot2(page, "t9-failed");

    await page.click("[data-testid=retry]");
    await until(async () => (await history("c3")).find((m) => m.text === "lost #fail")?.delivery === "delivered", 5000, "delivered after retry");
    await page.waitForFunction(() => !document.querySelector("[data-testid=retry]"), { timeout: 5000 });
    expect((await history("c3")).filter((m) => m.text === "lost #fail")).toHaveLength(1);

    // A good send: the pulse runs, and the bubble ends delivered with no label.
    await page.type(".compose textarea", "arrives");
    await page.keyboard.press("Enter");
    await page.waitForSelector("[data-testid=wave]", { timeout: 2000 });
    await until(async () => (await mine(page, "arrives"))[0]?.delivery === "delivered", 5000, "delivered");
    expect((await mine(page, "arrives"))[0].state).toBeNull();
  });
});

describe("T9 + T11 motion and the laptop glow", () => {
  it("reduced motion hides the pulse; the laptop glow takes no clicks", async () => {
    const calm = await open({ width: 1440, height: 900, reduced: true });
    await calm.click('.strip .ag[data-agent="crispatus"]');
    await calm.type(".compose textarea", "quietly");
    await calm.keyboard.press("Enter");
    await calm.waitForFunction(() => [...document.querySelectorAll(".msgs .m.me")].some((e) => e.textContent?.includes("quietly")));
    expect(await calm.$eval("[data-testid=wave]", (w) => Array.from(w as unknown as ArrayLike<Element>).every((x) => getComputedStyle(x).display === "none"))).toBe(true);
    const glow = await calm.$eval("[data-testid=glow]", (g) => {
      const r = g.getBoundingClientRect(), x = Math.min(r.right, innerWidth) - 30, y = Math.min(r.bottom, innerHeight) - 30;
      return { events: getComputedStyle(g).pointerEvents, hit: document.elementFromPoint(x, y) === g };
    });
    expect(glow).toEqual({ events: "none", hit: false });
  });
});

describe("T10 Return sends on touch", () => {
  it("off: Return makes a line; on: Return sends; the switch shows on touch only", async () => {
    const before = (await history("c6")).length;
    const off = await open({ width: 390, height: 844, touch: true });
    await choose(off, "paludosus");
    await off.type(".compose textarea", "one");
    await off.keyboard.press("Enter");
    await pause(300);
    expect(await off.$eval(".compose textarea", (e) => (e as HTMLTextAreaElement).value)).toBe("one\n");
    expect((await history("c6")).length).toBe(before);

    const on = await open({ width: 390, height: 844, touch: true, returnSends: true });
    await choose(on, "paludosus");
    await on.type(".compose textarea", "returned");
    await on.keyboard.press("Enter");
    await until(async () => (await history("c6")).some((m) => m.text === "returned"), 5000, "sent with Return");

    const tablet = await open({ width: 1180, height: 820, touch: true });
    await tablet.click(".foot .link");
    expect(await tablet.$("[data-testid=return-sends]")).not.toBeNull();
    const laptop = await open({ width: 1440, height: 900 });
    await laptop.click(".foot .link");
    expect(await laptop.$("[data-testid=return-sends]")).toBeNull();
  });
});

describe("T11 reactions", () => {
  it("the agent's reactions show as emoji tags on my message, live", async () => {
    const page = await open({ width: 1440, height: 900 });
    await page.click('.strip .ag[data-agent="regalis"]');
    await page.type(".compose textarea", "react to this");
    await page.keyboard.press("Enter");
    const m = await until(async () => (await history("c2")).find((x) => x.text === "react to this" && x.delivery === "delivered"), 5000, "delivered");
    await raw.call("test.react", { chat: "c2", message: m.id, emoji: "👀" });
    await raw.call("test.react", { chat: "c2", message: m.id, emoji: "👍" });
    await page.waitForFunction(() => document.querySelectorAll(".msgs .m.me .rx .emo").length >= 2, { timeout: 5000 });
    const tags = await page.$$eval(".msgs .m.me.has-rx .rx .emo", (e) => e.map((x) => x.textContent));
    expect(tags.join(" ")).toContain("👀");
    expect(tags.join(" ")).toContain("👍");
    await shot2(page, "t11-reactions");
  });
});

describe("T15 (D11) floating composer", () => {
  for (const [name, size] of [["phone", { width: 390, height: 844 }], ["tablet-portrait", { width: 820, height: 1180 }]] as const) {
    it(`${name}: the composer floats with no band, and the last message clears it`, async () => {
      const page = await open({ ...size, touch: true });
      const look = await page.$eval(".composer.touch", (e) => {
        const c = getComputedStyle(e), list = document.querySelector(".chat .msgs")!;
        const chat = document.querySelector(".chat")!.getBoundingClientRect(), l = list.getBoundingClientRect();
        return { position: c.position, bg: c.backgroundColor, image: c.backgroundImage, listBottom: Math.round(l.bottom), chatBottom: Math.round(chat.bottom), pad: parseFloat(getComputedStyle(list).paddingBottom), h: chat.bottom - e.querySelector(".compose")!.getBoundingClientRect().top };
      });
      expect(look.position).toBe("absolute");
      expect(look.bg).toBe("rgba(0, 0, 0, 0)");
      expect(look.image).toBe("none");
      expect(look.listBottom).toBe(look.chatBottom); // the list runs under the composer
      expect(look.pad).toBeGreaterThanOrEqual(Math.floor(look.h)); // and keeps room for the pill (0.5.1)
      // 0.5.1: at the end, plain text rests just above the pill; a message with something to press also clears the switcher.
      for (const [text, press] of [["Plain words.", false], ["See https://example.com/plan", true]] as const) {
        await receive("c1", text);
        await page.waitForFunction((x) => [...document.querySelectorAll(".msgs .m")].at(-1)?.textContent?.includes(x), {}, text);
        await pause(300);
        const clear = await page.evaluate(() => {
          const msgs = document.querySelector(".chat .msgs")!;
          msgs.scrollTop = msgs.scrollHeight;
          const top = (q: string) => document.querySelector(q)!.getBoundingClientRect();
          // The switcher is clipped to a circle of 42%: it is seen and touched from 8% below the top of its box.
          const sw = top(".composer.touch .sw");
          return { last: [...document.querySelectorAll(".msgs .m")].at(-1)!.getBoundingClientRect().bottom, pill: top(".composer.touch .compose").top, glow: sw.top + sw.height * 0.08 };
        });
        expect(clear.last).toBeLessThanOrEqual((press ? Math.min(clear.pill, clear.glow) : clear.pill) + 1);
      }
      await shot2(page, `t15-d11-${name}`);
    });
  }
});

describe("1.0.0 message shades (item 7)", () => {
  it("mine and the agent's differ by brightness alone, and my text stays easy to read, in both themes", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    await receive("c4", "From the agent, with a [link](https://example.com).");
    await choose(page, "lignorum");
    await page.type(".compose textarea", "From me, with a [link](https://example.com)");
    const sw = (await (await page.$("[data-testid=switcher]"))!.boundingBox())!;
    const x = sw.x + sw.width * 0.32, y = sw.y + sw.height * 0.32;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 4, y - 70, { steps: 5 }); await page.mouse.up();
    await page.waitForSelector(".msgs .m.me a");
    for (const theme of ["dark", "light"]) {
      const c = await page.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        const lum = (rgb: string) => { const [r, g, b] = rgb.match(/[\d.]+/g)!.map(Number).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const ratio = (a: string, b: string) => { const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05); };
        const css = (q: string) => getComputedStyle(document.querySelector(q)!);
        const mine = css(".m.me .bub"), theirs = css(".m:not(.me) .bub");
        return { apart: ratio(mine.backgroundColor, theirs.backgroundColor), text: ratio(mine.color, mine.backgroundColor), link: ratio(css(".m.me .bub a").color, mine.backgroundColor) };
      }, theme);
      expect(c.apart).toBeGreaterThan(1.6);
      expect(c.text).toBeGreaterThan(7);
      expect(c.link).toBeGreaterThan(4.5);
      await shot(page, `100-shades-${theme}`);
    }
  });
});

describe("1.0.0 the corner glow and the list (items 5, 14)", () => {
  for (const [name, size] of [["phone", { width: 390, height: 844 }], ["tablet", { width: 1280, height: 800 }]] as const) {
    it(`${name}: my newest message and the scroll bar stay above the glow`, async () => {
      const page = await open({ ...size, touch: true });
      for (let i = 0; i < 14; i++) await receive("c5", `Line ${i}\n\nof a long conversation\n\nthat scrolls.`);
      if (name === "phone") await choose(page, "crispatus"); else await page.click('.strip .ag[data-agent="crispatus"]');
      await page.waitForFunction(() => document.querySelector(".chat .msgs")!.textContent!.includes("Line 13"));
      await page.type(".compose textarea", "Mine, on the right");
      const sw = (await (await page.$("[data-testid=switcher]"))!.boundingBox())!;
      const x = sw.x + sw.width * 0.32, y = sw.y + sw.height * 0.32;
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 4, y - 70, { steps: 5 }); await page.mouse.up();
      await page.waitForFunction(() => [...document.querySelectorAll(".msgs .m.me")].some((e) => e.textContent?.includes("Mine, on the right")));
      await pause(400);
      const at = await page.evaluate(() => {
        const list = document.querySelector<HTMLElement>(".chat .msgs")!, r = (q: string) => document.querySelector(q)!.getBoundingClientRect();
        list.scrollTop = list.scrollHeight;
        return new Promise<Record<string, unknown>>((done) => setTimeout(() => {
          const s = r(".composer.touch .sw"), glow = s.top + s.height * 0.08, bar = r("[data-testid=own-bar]");
          done({ glow, last: [...document.querySelectorAll(".msgs .m")].at(-1)!.getBoundingClientRect().bottom, bar: bar.bottom, height: bar.height,
            on: document.querySelector("[data-testid=own-bar]")!.classList.contains("on"), native: getComputedStyle(list).scrollbarWidth });
        }, 100));
      });
      expect(at.native).toBe("none");
      expect(at.on).toBe(true);
      expect(at.height).toBeGreaterThan(20);
      expect(at.last).toBeLessThanOrEqual((at.glow as number) + 1);
      expect(at.bar).toBeLessThanOrEqual(at.glow as number);
      expect(at.bar).toBeGreaterThan((at.glow as number) - 30); // at the end of the list it reaches down to the glow
      await shot(page, `100-glow-clear-${name}`);
      await page.evaluate(() => { document.querySelector(".chat .msgs")!.scrollTop = 0; });
      await pause(100);
      expect(await page.evaluate(() => document.querySelector("[data-testid=own-bar]")!.getBoundingClientRect().top - document.querySelector(".chat .msgs")!.getBoundingClientRect().top)).toBeLessThan(12);
      await page.mouse.move(x, y); await page.mouse.down();
      await page.waitForSelector(".radial"); await pause(350);
      await shot(page, `100-glow-menu-${name}`);
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await shot(page, `100-glow-menu-${name}-light`);
      await page.mouse.up();
    });
  }
});

describe("0.4.0 P1 D9 strip signals", () => {
  const unread = (p: Page, id: string) => p.$(`.strip .ag[data-agent="${id}"] [data-testid=unread]`).then((e) => !!e);
  it("T8: the unread dot sets on an unseen message and clears on opening the chat", async () => {
    const page = await open({ width: 1440, height: 900 });
    await page.click('.strip .ag[data-agent="alleniak"]');
    await receive("c6", "Unseen transmission.");
    await until(() => unread(page, "paludosus"), 5000, "unread dot");
    expect(await unread(page, "alleniak")).toBe(false);
    await page.click('.strip .ag[data-agent="paludosus"]');
    await until(async () => !(await unread(page, "paludosus")), 5000, "dot cleared");
    // A message into the open, visible chat is seen at once.
    await receive("c6", "Seen at once.");
    await pause(600);
    expect(await unread(page, "paludosus")).toBe(false);
    await page.click('.strip .ag[data-agent="alleniak"]');
  });

  it("T9: blockage light; sleeping unlit; down pulses on and off on one clock, never a size change", async () => {
    const page = await open({ width: 1440, height: 900 });
    await working("lignorum", true, "blocked");
    await until(async () => Object.fromEntries(await lights(page)).lignorum === "blockage", 5000, "blockage");
    await working("lignorum", true, "asleep");
    await page.waitForSelector('.strip .ag[data-agent="lignorum"] .glyph[data-state=sleeping]');
    // The glyph goes unlit; the light on it keeps its colour.
    const lit = (state: string) => page.$eval(`.strip .ag[data-agent="lignorum"] .glyph[data-state=${state}]`, (g) => [g.querySelector(":scope > svg")!, g.querySelector(".light svg")!].map((e) => { const c = getComputedStyle(e); return [c.opacity, c.filter.includes("grayscale"), c.animationName === "glyph-onoff"]; }));
    expect(await lit("sleeping")).toEqual([["0.28", true, false], ["1", false, false]]);
    await working("lignorum", true, "down");
    await page.waitForSelector('.strip .ag[data-agent="lignorum"] .glyph[data-state=down]');
    // Down, the agent has no light at all.
    expect(await page.$('.strip .ag[data-agent="lignorum"] .glyph .light')).toBeNull();
    await working("lignorum", false, "down");
    await working("lignorum", false, "asleep");
    await working("lignorum", false, "blocked");
    await working("picta", true, "down");
    await page.waitForSelector('.strip .ag[data-agent="picta"] .glyph[data-state=down]');
    await pause(500);
    await working("crispatus", true, "down");
    await page.waitForSelector('.strip .ag[data-agent="crispatus"] .glyph[data-state=down]');
    await page.waitForSelector('.strip .ag[data-agent="picta"] .glyph[data-state=down]');
    // Redrawing the strip leaves running pulses alone: they went down half a second apart and still agree.
    await working("lignorum", true);
    await until(async () => Object.fromEntries(await lights(page)).lignorum === "working", 5000, "redraw");
    await working("lignorum", false);
    const apart = await page.$$eval('.strip .glyph[data-state=down] svg', (els) => {
      const [a, b] = els.map((e) => { const an = e.getAnimations()[0]; return ((an.currentTime as number) - an.effect!.getTiming().delay!) % 1200; });
      const d = Math.abs(a - b);
      return Math.min(d, 1200 - d);
    });
    expect(apart).toBeLessThan(200); // one clock. Comparing the drawn opacities instead fails whenever a sample lands on the step, a frame apart
    const sample = () => page.$$eval('.strip .glyph[data-state=down]', (els) => els.map((e) => {
      const svg = e.querySelector("svg")!;
      const r = e.getBoundingClientRect();
      return { opacity: getComputedStyle(svg).opacity, w: r.width, h: r.height };
    }));
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const s = await sample();
      expect(s.every((x) => x.w === s[0].w && x.h === s[0].h)).toBe(true);
      seen.add(s[0].opacity);
      await pause(150);
    }
    expect(seen.size).toBe(2); // on and off
    await shot(page, "p1-d9-signals");
    await working("picta", false, "down");
    await working("crispatus", false, "down");
  });
});

describe("0.5.1 repairs", () => {
  const rest = (page: Page) => page.evaluate(() => {
    const m = document.querySelector(".chat .msgs")!;
    return { gap: m.scrollHeight - m.clientHeight - m.scrollTop, last: [...document.querySelectorAll(".msgs .m")].at(-1)!.getBoundingClientRect().bottom, pill: document.querySelector(".compose")!.getBoundingClientRect().top };
  });
  it("phone: a long chat opens at its end, sending jumps to it, the other device sees it, and sides are clear", async () => {
    for (let i = 0; i < 40; i++) await receive("c4", `Line ${i}. ${"Shell logic holds. ".repeat(1 + (i % 6))}`);
    const page = await open({ width: 390, height: 844, touch: true });
    const other = await open({ width: 1440, height: 900 });
    await other.click('.strip .ag[data-agent="lignorum"]');
    await choose(page, "lignorum");
    await page.waitForFunction(() => document.querySelectorAll(".msgs .m").length >= 40);
    await pause(500);
    const opened = await rest(page);
    expect(opened.gap).toBeLessThanOrEqual(2);
    expect(opened.pill - opened.last).toBeGreaterThanOrEqual(0);
    expect(opened.pill - opened.last).toBeLessThanOrEqual(40);
    await page.$eval(".chat .msgs", (e) => { e.scrollTop = 0; });
    await pause(200);
    await receive("c4", "Arrives while reading back.");
    await pause(600);
    expect(await page.$eval(".chat .msgs", (e) => e.scrollTop)).toBeLessThan(50); // reading back is left alone
    await page.type(".compose textarea", "from the phone");
    const sw = (await (await page.$("[data-testid=switcher]"))!.boundingBox())!;
    const x = sw.x + sw.width * 0.32, y = sw.y + sw.height * 0.32;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y - 70, { steps: 5 }); await page.mouse.up();
    const says = (p: Page) => p.waitForFunction(() => /from the phone/.test([...document.querySelectorAll(".msgs .m")].at(-1)?.textContent ?? ""), { timeout: 5000 });
    await says(page); await says(other);
    await pause(500);
    expect((await rest(page)).gap).toBeLessThanOrEqual(2);
    const sides = await page.evaluate(() => {
      const box = document.querySelector(".msgs")!.getBoundingClientRect();
      const mine = [...document.querySelectorAll(".msgs .m.me")].at(-1)!.getBoundingClientRect(), theirs = [...document.querySelectorAll(".msgs .m:not(.me)")].at(-1)!.getBoundingClientRect();
      return { right: box.right - mine.right, mineLeft: mine.left - box.left, left: theirs.left - box.left };
    });
    expect(sides.right).toBeLessThanOrEqual(20);
    expect(sides.left).toBeLessThanOrEqual(20);
    expect(sides.mineLeft).toBeGreaterThan(60);
    await shot(page, "051-chat");
  });

  it("small phone: the recording time is on screen and uncovered; the same hold swiped up sends", async () => {
    const page = await open({ width: 320, height: 568, touch: true });
    await choose(page, "crispatus");
    const at = await recordNote(page);
    const time = await page.$eval(".rec-time", (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: innerWidth, h: innerHeight, in: document.querySelector(".compose")!.getBoundingClientRect().toJSON() as DOMRect, box: document.querySelector(".compose textarea")!.getBoundingClientRect().width }; });
    await shot(page, "051-recording-small");
    expect(time.box).toBeGreaterThan(80); // Room to type while it records.
    expect(time.l).toBeGreaterThanOrEqual(0); expect(time.r).toBeLessThanOrEqual(time.w);
    expect(time.t).toBeGreaterThanOrEqual(time.in.top); expect(time.b).toBeLessThanOrEqual(time.in.bottom);
    await page.mouse.move(at.x, at.y - 90, { steps: 6 }); await page.mouse.up();
    await until(async () => (await history("c5")).some((m) => m.file?.voice), 8000, "voice note sent from the same hold");
  });

  it("phone: a voice note that could not be sent stays on the device through a reload, and retry sends it", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    await choose(page, "picta");
    await page.setRequestInterception(true);
    let down = true;
    page.on("request", (r) => void (down && r.method() === "POST" && /\/files/.test(r.url()) ? r.abort("failed") : r.continue()));
    const at = await recordNote(page);
    await page.mouse.move(at.x, at.y - 90, { steps: 6 }); await page.mouse.up();
    await page.waitForSelector("[data-testid=retry]", { timeout: 8000 });
    await page.reload({ waitUntil: "networkidle0" });
    await page.waitForSelector("[data-testid=retry]", { timeout: 8000 });
    await shot(page, "051-voice-kept");
    expect((await history("c3")).some((m) => m.file?.voice)).toBe(false);
    down = false;
    await page.$eval("[data-testid=retry]", (e) => (e as HTMLElement).click());
    await until(async () => (await history("c3")).some((m) => m.file?.voice), 8000, "kept note sent");
    await page.waitForFunction(() => !document.querySelector("[data-testid=retry]"));
    await page.reload({ waitUntil: "networkidle0" });
    await pause(400);
    expect(await page.$("[data-testid=retry]")).toBeNull();
    expect((await history("c3")).filter((m) => m.file?.voice)).toHaveLength(1);
  });

  it("phone: with the keyboard open the header stays in the visible part; the drawer scrolls as one", async () => {
    const page = await open({ width: 390, height: 560, touch: true });
    await page.evaluate(() => {
      const vv = window.visualViewport!;
      Object.defineProperty(vv, "height", { value: 300, configurable: true });
      Object.defineProperty(vv, "offsetTop", { value: 200, configurable: true });
      vv.dispatchEvent(new Event("resize"));
    });
    const r = await page.evaluate(() => ({ bar: document.querySelector(".chat .bar")!.getBoundingClientRect().top, foot: document.querySelector(".compose")!.getBoundingClientRect().bottom }));
    expect(r.bar).toBeGreaterThanOrEqual(200);
    expect(r.foot).toBeLessThanOrEqual(501);
    await page.reload({ waitUntil: "networkidle0" });
    await page.click("[data-testid=menu]");
    await pause(350);
    const inner = await page.$$eval(".drawer-wrap.open .grid, .drawer-wrap.open .tree", (els) => els.map((e) => e.scrollHeight - e.clientHeight));
    for (const n of inner) expect(n).toBeLessThanOrEqual(1);
    await shot(page, "051-drawer");
  });
});

describe("1.0.0 talking while chatting (items 8, 25, 27)", () => {
  it("phone: text goes back and forth while a note records; the box fills, the corner sends what the box holds, the note says where it began and ended", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    await choose(page, "regalis");
    await receive("c2", "the first question");
    await page.waitForFunction(() => /the first question/.test(document.querySelector(".msgs")!.textContent!));
    const at = await recordNote(page);
    await page.mouse.up();
    const swipe = async (dy: number) => { const cx = at.x + 70; await page.mouse.move(cx, at.y); await page.mouse.down(); await page.mouse.move(cx, at.y + dy, { steps: 5 }); await page.mouse.up(); };
    const fill = () => page.$eval("[data-testid=talk-fill]", (e) => ({ p: Number(getComputedStyle(e).getPropertyValue("--p")), pulse: getComputedStyle(e.querySelector("i")!).animationPlayState }));
    const first = await fill();
    await page.type(".compose textarea", "an answer by text");
    await swipe(-70);
    await until(async () => (await history("c2")).some((m) => m.text === "an answer by text"), 5000, "the text sent");
    expect(await page.$("[data-testid=switcher].recording")).not.toBeNull();
    const later = await fill();
    expect(later.p).toBeGreaterThan(first.p); expect(later.pulse).toBe("running");
    await page.waitForSelector("[data-testid=voice-mark]");
    // A slip downward with text in the box throws nothing away.
    await page.type(".compose textarea", "x"); await swipe(70);
    expect(await page.$("[data-testid=switcher].recording")).not.toBeNull();
    await page.keyboard.press("Backspace");
    await receive("c2", "and a second one");
    await page.waitForFunction(() => /and a second one/.test(document.querySelector(".msgs")!.textContent!));
    await shot(page, "100-talk");
    const pill = (await (await page.$("[data-testid=record]"))!.boundingBox())!, x = pill.x + pill.width / 2, y = pill.y + pill.height / 2;
    await page.mouse.click(x, y);
    await page.waitForSelector(".compose.paused");
    const still = await fill();
    expect(still.pulse).toBe("paused");
    await pause(700);
    expect((await fill()).p).toBe(still.p);
    // Pictured as it looks near the limit, in both themes.
    await page.addStyleTag({ content: ".talk-fill{--p:.85!important}" });
    await shot(page, "100-talk-paused");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await shot(page, "100-talk-light");
    // The pill sends the note even with text in the box.
    await page.type(".compose textarea", "still here");
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y - 70, { steps: 5 }); await page.mouse.up();
    const note = await until(async () => (await history("c2")).find((m) => / began /.test(m.file?.name ?? "")), 8000, "the note sent");
    expect(note.file!.name).toMatch(/began after peer \(the first question\) finished after peer \(and a second one\)\./);
    expect(await page.$eval(".compose textarea", (e) => (e as HTMLTextAreaElement).value)).toBe("still here");
    await page.waitForFunction(() => /began after peer: “the first question”/.test([...document.querySelectorAll("[data-testid=note-marks]")].at(-1)?.textContent ?? ""));
    await pause(400);
    await shot(page, "100-talk-sent");
    await swipe(-70);
  });
});

describe("voice note marks after a pause", () => {
  it("phone: paused, a text sent, then the note: it still says where it began and finished", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    await choose(page, "crispatus");
    await receive("c5", "where it begins");
    await page.waitForFunction(() => /where it begins/.test(document.querySelector(".msgs")!.textContent!));
    const at = await recordNote(page);
    await page.mouse.up();
    const pill = (await (await page.$("[data-testid=record]"))!.boundingBox())!, x = pill.x + pill.width / 2, y = pill.y + pill.height / 2;
    await page.mouse.click(x, y);
    await page.waitForSelector(".compose.paused");
    await page.type(".compose textarea", "sent while paused");
    const cx = at.x + 70;
    await page.mouse.move(cx, at.y); await page.mouse.down(); await page.mouse.move(cx, at.y - 70, { steps: 5 }); await page.mouse.up();
    await until(async () => (await history("c5")).some((m) => m.text === "sent while paused"), 5000, "the text sent");
    await page.waitForFunction(() => /sent while paused/.test(document.querySelector(".msgs")!.textContent!));
    const before = (await history("c5")).filter((m) => m.file?.voice).length;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y - 70, { steps: 5 }); await page.mouse.up();
    const note = await until(async () => { const v = (await history("c5")).filter((m) => m.file?.voice); return v.length > before ? v.at(-1) : undefined; }, 8000, "the note sent");
    expect(note.file!.name).toMatch(/began after peer \(where it begins\) finished after peer \(where it begins\)\./);
    await page.waitForFunction(() => /began after peer: “where it begins”/.test([...document.querySelectorAll("[data-testid=note-marks]")].at(-1)?.textContent ?? ""));
    await page.waitForSelector("[data-testid=voice-mark]");
    // The voice add-on: the agent is told the same in a line of its own, which the page never shows.
    await until(async () => (await raw.call<{ messages: Message[] }>("chat.history", { chat: "c5" })).messages.some((m) => /^⚑ Tidal: for the voice note .*began after peer: “where it begins”; finished/.test(m.text)), 5000, "the line for the agent");
    await receive("c5", "heard it");
    await page.waitForFunction(() => /heard it/.test(document.querySelector(".msgs")!.textContent!));
    expect(await page.$eval(".msgs", (e) => /for the voice note sent/.test(e.textContent!))).toBe(false);
  });
});

describe("1.0.0 transcription (item 22)", () => {
  const value = (p: Page) => p.$eval(".compose textarea", (e) => (e as HTMLTextAreaElement).value);
  const mode = (p: Page) => p.$eval(".compose", (e) => e.className);
  const drag = async (p: Page, sel: string, dx: number, dy: number, fx = 0.5, fy = 0.5) => {
    const r = (await (await p.$(sel))!.boundingBox())!, x = r.x + r.width * fx, y = r.y + r.height * fy;
    await p.mouse.move(x, y); await p.mouse.down();
    await p.mouse.move(x + dx, y + dy, { steps: 6 }); await p.mouse.up();
  };

  it("phone: a swipe left puts the words after the text in the box; a failure keeps the note; leaving the chat loses nothing", async () => {
    const page = await open({ width: 390, height: 844, touch: true });
    await choose(page, "lignorum");
    const before = (await history("c4")).length;
    let answer: (t: string | null) => void = () => {};
    hear = () => new Promise((r) => { answer = r; });
    await recordNote(page); // the thumb goes left to Voice, and that is no swipe
    await page.mouse.up();
    expect(await mode(page)).toContain("recording");
    await page.type(".compose textarea", "Noted:");
    await drag(page, "[data-testid=switcher]", -70, 0, 0.32, 0.32);
    await page.waitForSelector(".compose.busy", { timeout: 3000 });
    expect(await page.$eval(".cstatus", (e) => e.textContent)).toMatch(/^transcribing 0:0/);
    await shot2(page, "i22-phone-busy");
    await pause(700);
    answer(null); // the service fails
    await page.waitForSelector(".cstatus.err", { timeout: 5000 });
    expect(await page.$eval(".cstatus", (e) => e.textContent)).toBe("not transcribed: the transcription service failed (500). The recording is kept.");
    expect(await mode(page)).toContain("held");
    await shot2(page, "i22-phone-failed");
    // Again, from the pill this time; the text waits in the chat he left.
    await drag(page, "[data-testid=record]", -60, 0);
    await page.waitForSelector(".compose.busy", { timeout: 3000 });
    await pause(700);
    await choose(page, "picta");
    expect(await mode(page)).not.toContain("talk");
    answer("the tide is out");
    await pause(1800);
    await choose(page, "lignorum");
    expect(await value(page)).toBe("Noted: the tide is out");
    await pause(500);
    expect(await mode(page)).not.toContain("talk");
    expect((await history("c4")).length).toBe(before);
    await page.reload({ waitUntil: "networkidle0" });
    await choose(page, "lignorum");
    await pause(500);
    expect(await value(page)).toBe("Noted: the tide is out");
    expect(await mode(page)).not.toContain("talk");
  }, 60_000);

  it("laptop: a drag left or the left arrow does the same; the note can still be sent meanwhile", async () => {
    const page = await open({ width: 1440, height: 900 });
    await page.click('.strip .ag[data-agent="lignorum"]');
    const voices = async () => (await history("c4")).filter((m) => m.file?.voice).length, before = await voices();
    const record = async () => {
      const r = (await (await page.$("[data-testid=record]"))!.boundingBox())!;
      await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2); await page.mouse.down();
      await page.waitForSelector("[data-testid=record].rec", { timeout: 2000 });
      await page.mouse.up();
      await pause(1200);
    };
    hear = async () => "first words";
    await record();
    expect(await page.$eval("[data-testid=record] .arrows", (e) => e.textContent)).toBe("←↑↓");
    await shot2(page, "i22-laptop");
    await drag(page, "[data-testid=record]", -70, 0);
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>(".compose textarea")!.value === "first words", { timeout: 8000 });
    expect(await page.$("[data-testid=record].rec")).toBeNull();
    hear = () => new Promise(() => {}); // never answers
    await record();
    await page.focus("[data-testid=record]");
    await page.keyboard.press("ArrowLeft");
    await page.waitForSelector(".compose.busy", { timeout: 3000 });
    await page.keyboard.press("Enter");
    await until(async () => (await voices()) === before + 1, 8000, "sent instead");
    expect(await page.$(".compose.busy")).toBeNull();
    expect(await value(page)).toBe("first words");
  }, 60_000);
});

describe("1.0.0 drafts (item 21)", () => {
  it("text and a recording stay with their chat, through a chat switch and a reload, until sent or discarded", async () => {
    const page = await open({ width: 1440, height: 900 });
    const go = (a: string) => page.click(`.strip .ag[data-agent="${a}"]`);
    const box = () => page.$eval(".compose textarea", (e) => (e as HTMLTextAreaElement).value);
    const drag = async (dy: number) => {
      const r = (await (await page.$("[data-testid=record]"))!.boundingBox())!, x = r.x + r.width / 2, y = r.y + r.height / 2;
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y + dy, { steps: 5 }); await page.mouse.up();
    };
    const record = async () => {
      const r = (await (await page.$("[data-testid=record]"))!.boundingBox())!;
      await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2); await page.mouse.down();
      await page.waitForSelector("[data-testid=record].recording"); await page.mouse.up();
      await pause(2300);
    };
    const notes = async () => (await history("c3")).filter((m) => m.file?.voice).length;
    await go("picta");
    await page.type(".compose textarea", "half a thought");
    await record();
    const before = await notes();
    await go("lignorum");
    expect(await box()).toBe("");
    expect(await page.$("[data-testid=record].rec")).toBeNull();
    await go("picta");
    await page.waitForSelector("[data-testid=record].held");
    expect(await box()).toBe("half a thought");
    await page.reload({ waitUntil: "networkidle0" });
    await page.waitForSelector("[data-testid=record].held");
    expect(await box()).toBe("half a thought");
    expect(await page.$eval("[data-testid=record]", (e) => e.textContent)).toMatch(/^0:0[2-4]/);
    await shot(page, "100-draft");
    await drag(-70);
    await until(async () => (await notes()) === before + 1, 8000, "the kept note sent");
    await page.focus(".compose textarea"); await page.keyboard.press("Enter");
    await until(async () => (await history("c3")).some((m) => m.text === "half a thought"), 5000, "the kept text sent");
    await page.reload({ waitUntil: "networkidle0" });
    await pause(400);
    expect(await box()).toBe("");
    expect(await page.$("[data-testid=record].rec")).toBeNull();
    // The page goes away in the middle of a recording: what was recorded comes back, and dragging down throws it away for good.
    await record();
    await pause(4000);
    await page.reload({ waitUntil: "networkidle0" });
    await page.waitForSelector("[data-testid=record].held");
    await drag(70);
    await page.waitForSelector("[data-testid=record]:not(.rec)");
    await pause(300);
    await page.reload({ waitUntil: "networkidle0" });
    await pause(400);
    expect(await page.$("[data-testid=record].rec")).toBeNull();
    expect(await notes()).toBe(before + 1);
  });
});

// Last: it stops the daemon.
describe("1.0.0 items 6, 9, 11, 15: the reply box, typing, the task mark, sounds", () => {
  const heard = (page: Page) => page.evaluate(() => (window as unknown as { heard: string[] }).heard);
  const listen = (page: Page) => page.evaluate(() => { const w = window as unknown as { heard: string[] }; w.heard = []; addEventListener("tidal:sound", (e) => w.heard.push((e as CustomEvent).detail)); });
  const say = async (page: Page, text: string) => { await page.focus(".composer textarea"); await page.keyboard.type(text); await page.keyboard.press("Enter"); };
  const go = async (page: Page, agent: string) => { await page.click(`.strip .ag[data-agent="${agent}"]`); await page.waitForFunction((id) => document.querySelector(".chat .bar b")?.textContent === `# ${id}`, {}, agent); };

  it("laptop: the box glows in that chat only, the reply takes its place and types; both sounds play", async () => {
    const page = await open({ width: 1280, height: 800 });
    await go(page, "crispatus");
    await listen(page);
    await say(page, "status?");
    await working("crispatus", true);
    await page.waitForSelector("[data-testid=reply-box]:not(.leaving)");
    expect(await page.$eval(".msgs-in", (e) => e.lastElementChild!.getAttribute("data-testid"))).toBe("reply-box");
    expect(await page.$eval("[data-testid=reply-box] i", (e) => getComputedStyle(e).animationIterationCount)).toBe("infinite");
    await pause(1300);
    await shot(page, "reply-box-dark");
    await go(page, "lignorum");
    expect(await page.$("[data-testid=reply-box]")).toBeNull();
    await go(page, "crispatus");
    await page.waitForSelector("[data-testid=reply-box]");
    const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
    await receive("c5", words);
    await page.waitForSelector(".m[data-typing]");
    expect(await page.$("[data-testid=reply-box]")).toBeNull();
    const part = await page.$eval(".m[data-typing] .md", (e) => e.textContent!.length);
    expect(part).toBeLessThan(words.length);
    await page.waitForFunction((w) => !document.querySelector(".m[data-typing]") && [...document.querySelectorAll(".md")].at(-1)?.textContent === w, { timeout: 5000 }, words);
    expect(await heard(page)).toEqual(["send", "reply"]);
    await working("crispatus", false);
  }, 30_000);

  it("a turn that ends without a message fades the box out", async () => {
    const page = await open({ width: 1280, height: 800, theme: "light" });
    await go(page, "crispatus");
    await say(page, "nothing to say");
    await working("crispatus", true);
    await page.waitForSelector("[data-testid=reply-box]:not(.leaving)");
    await pause(1300);
    await shot(page, "reply-box-light");
    await working("crispatus", false);
    await page.waitForSelector("[data-testid=reply-box].leaving");
    await page.waitForFunction(() => !document.querySelector("[data-testid=reply-box]"), { timeout: 3000 });
  }, 20_000);

  it("reduced motion: the box is still and a reply shows at once; the switches silence each sound", async () => {
    const page = await open({ width: 1280, height: 800, motion: "reduce" });
    await go(page, "crispatus");
    await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Settings")!.click());
    await page.waitForSelector("[data-testid=sound-send]");
    await shot(page, "settings-sounds");
    await page.click("[data-testid=sound-send]"); await page.click("[data-testid=sound-reply]");
    await page.click(".settings .done");
    await listen(page);
    await say(page, "quiet");
    await working("crispatus", true);
    await page.waitForSelector("[data-testid=reply-box]");
    expect(await page.$eval("[data-testid=reply-box] i", (e) => getComputedStyle(e).animationName)).toBe("none");
    await receive("c5", "silent answer in several words that would have typed");
    await page.waitForFunction(() => [...document.querySelectorAll(".md")].at(-1)?.textContent?.startsWith("silent answer"));
    expect(await page.$eval(".msg-wrap:last-of-type .md", (e) => e.textContent)).toBe("silent answer in several words that would have typed");
    await pause(300);
    expect(await heard(page)).toEqual([]);
    await working("crispatus", false);
  }, 20_000);

  it("a scheduled message arrives in silence, also when its mark comes later; a message out of the blue still sounds", async () => {
    const page = await open({ width: 1280, height: 800 });
    await go(page, "crispatus");
    await page.click(".composer textarea"); // the browser lets the page make sound after this
    await listen(page);
    const { messageId } = await receive("c4", "Nightly report.");
    await pause(1500);
    status.sent.set("lignorum", [{ id: messageId, chat: "", from: 0, to: 0, task: true }]);
    status.emit("scheduled", "lignorum", null);
    await pause(2500);
    expect(await heard(page)).toEqual([]);
    await receive("c4", "By the way.");
    await pause(1000);
    expect(await heard(page)).toEqual([]);
    await page.waitForFunction(() => (window as unknown as { heard: string[] }).heard.length === 1, { timeout: 4000 });
    expect(await heard(page)).toEqual(["reply"]);
  }, 20_000);

  it("phone: a scheduled task's message is marked, a live reply is not", async () => {
    const { messageId } = await receive("c4", "Morning report: all quiet.");
    await receive("c4", "A live reply.");
    status.sent.set("lignorum", [{ id: messageId, chat: "", from: 0, to: 0, task: true }]);
    const page = await open({ width: 412, height: 880, touch: true });
    await choose(page, "lignorum");
    await page.waitForSelector("[data-testid=scheduled]");
    expect(await page.$$eval("[data-testid=scheduled]", (e) => e.map((x) => x.closest(".m")!.getAttribute("data-id")))).toEqual([messageId]);
    await say(page, "next");
    await page.waitForSelector("[data-testid=switcher]");
    await working("lignorum", true);
    await pause(500);
    await shot(page, "phone-scheduled");
    await working("lignorum", false);
  }, 20_000);
});

describe("T15 down lights", () => {
  it("item 10: a slash opens the agent's commands, filtered while typing; keys and a tap insert one; no list, no menu", async () => {
    const laptop = await open({ width: 1280, height: 800 });
    const value = (p: Page) => p.$eval(".compose textarea", (e) => (e as HTMLTextAreaElement).value);
    const rows = (p: Page) => p.$$eval('[data-testid="commands"] b', (l) => l.map((e) => e.textContent));
    await laptop.click("[data-agent=alleniak]");
    await laptop.waitForSelector(".compose textarea");
    await laptop.type(".compose textarea", "/");
    await laptop.waitForSelector('[data-testid="commands"]');
    expect(await rows(laptop)).toHaveLength(34);
    await laptop.keyboard.press("ArrowUp"); // from the first to the last, scrolled into view
    expect(await laptop.$eval('[data-testid="commands"]', (e) => { const r = e.querySelector(".on")!.getBoundingClientRect(), b = e.getBoundingClientRect(); return r.top >= b.top - 1 && r.bottom <= b.bottom + 1; })).toBe(true);
    await laptop.type(".compose textarea", "co");
    expect(await rows(laptop)).toEqual(["/compact", "/context"]);
    await laptop.screenshot({ path: `${OUT}/commands-laptop.png` });
    await laptop.keyboard.press("ArrowDown");
    await laptop.keyboard.press("Enter");
    expect(await value(laptop)).toBe("/context ");
    expect(await laptop.$('[data-testid="commands"]')).toBeNull();
    // Typed in full, Enter sends it as it stands.
    await laptop.keyboard.press("Backspace");
    await laptop.waitForSelector('[data-testid="commands"]');
    await laptop.keyboard.press("Enter");
    await until(async () => (await history("c1")).some((m) => m.from === "me" && m.text === "/context"), 5000, "command sent");
    expect(await value(laptop)).toBe("");
    await laptop.click("[data-agent=picta]");
    await laptop.waitForFunction(() => document.querySelector("textarea")?.getAttribute("aria-label")?.includes("picta"));
    await laptop.type(".compose textarea", "/co");
    await pause(500);
    expect(await laptop.$('[data-testid="commands"]')).toBeNull();

    const phone = await open({ width: 412, height: 880, touch: true });
    await phone.tap("[data-agent=alleniak]").catch(() => {});
    await phone.waitForSelector(".compose textarea");
    await phone.type(".compose textarea", "/ti");
    await phone.waitForSelector('[data-testid="commands"]');
    await phone.screenshot({ path: `${OUT}/commands-phone.png` });
    await phone.tap('[data-testid="commands"] button');
    expect(await value(phone)).toBe("/rename ");
  }, 60_000);

  it("all agents show down when the work identity is away", async () => {
    const page = await open({ width: 1440, height: 900 });
    await bridge.get("work").stop();
    await until(async () => (await page.$$eval(".strip .glyph", (g) => g.map((e) => e.getAttribute("data-state")))).every((x) => x === "down"), 8000, "down");
    await shot(page, "t15-laptop-down");
  });
});
