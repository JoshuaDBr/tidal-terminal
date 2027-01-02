import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Server } from "node:http";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../server/app.ts";
import { resolveConfig } from "../../server/config.ts";
import { Bridge, IdentityBridge } from "../../server/ghostly/bridge.ts";
import { ManagedDaemon } from "../../server/ghostly/daemon.ts";
import { Metrics } from "../../server/metrics.ts";
import { ChatStore, type ChatControl } from "../../server/chats.ts";
import { GuestStore, type GuestControl } from "../../server/guests.ts";
import { ProjectStore, OBSIDIAN_AUTHOR } from "../../server/projects.ts";
import { Mirrors } from "../../server/mirrors.ts";
import { MountSetup } from "../../server/setup.ts";
import { FakeStatus } from "../../server/standing.ts";
import { openDb, Settings } from "../../server/state.ts";
import { SwitchStore } from "../../server/switches.ts";
import { serveProxy } from "../live/serve-proxy.ts";
import { FAKE_BIN, tempHome, until } from "../unit/helpers.ts";

/** T11 (0.4.0 P2): the project header in the built app — states, setting up, confirmations, update rows. Screenshots: test-output/p2. */
const LOGIN = "mainiak@example.com";
const WEB = resolve(import.meta.dirname, "../../web/dist");
const OUT = resolve(import.meta.dirname, "../../test-output/p2");
const AGENTS = ["alleniak", "regalis", "picta", "lignorum", "crispatus", "kaempferi"];
let t: ReturnType<typeof tempHome>, app: FastifyInstance, bridge: Bridge, proxy: Server, browser: Browser, base: string;
let switches: SwitchStore;
let chats: ChatStore;
let guests: GuestStore;
let setup: MountSetup;
let clock = 0; // for the 1:25 between tries
let refuse = false;
let failOpen = false;
let failLast = false;
let db: ReturnType<typeof openDb>;
let mirrors: Mirrors;
let pstore: ProjectStore;
const guestSent: string[] = [];
const lastAt = new Map<string, number>(); // latest message per project chat, as the bridge reports it
const wired: string[] = [];
const status = new FakeStatus();
const mounted = new Set(["alleniak", "regalis", "picta", "crispatus"]);

beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  t = tempHome("work");
  const config = resolveConfig({
    allowedLogin: LOGIN, dev: true,
    ghostly: { bin: FAKE_BIN, home: t.home, identities: [{ id: "work", profile: "work" }] },
    standing: { identity: "work", agents: AGENTS.map((id, i) => ({ id, glyph: id.slice(0, 2), chat: `c${i + 1}` })) },
  }, t.home);
  writeFileSync(join(t.home, "profiles", "work", "fake-state.json"), JSON.stringify({ seq: 0, journal: [], chats: AGENTS.map((id, i) => ({ id: `c${i + 1}`, name: id, live: true, lastMessageAt: null, pairing: null })), messages: [] }));
  db = openDb(":memory:");
  const store = new ProjectStore(join(t.home, "Tidal Projects"));
  store.init();
  store.create("Tidal Terminal", { body: "x" });
  store.create("0.4.0 Projects", { parent: "Tidal Terminal" });
  switches = new SwitchStore(db, () => store.list());
  setup = new MountSetup(db, { has: async (a) => mounted.has(a), request: async () => { if (refuse) throw new Error("refused: secret detail"); }, restart: async () => {} }, status, (a) => `/m/${a}`, () => Date.now() + clock);
  setup.wanted = () => switches.list("Tidal Terminal").filter((s) => s.state !== "off").map((s) => s.agent);
  for (const a of ["alleniak", "regalis", "picta"]) { switches.add("Tidal Terminal", a); await setup.ensure(a); }
  switches.set("Tidal Terminal", "alleniak", "direct");
  switches.set("Tidal Terminal", "picta", "readonly");
  switches.set("0.4.0 Projects", "regalis", "direct");
  switches.add("0.4.0 Projects", "crispatus");
  await setup.ensure("crispatus");
  status.set("lignorum", true);
  bridge = new Bridge();
  const daemon = new ManagedDaemon({ bin: FAKE_BIN, home: t.home, profile: "work", backoffMs: 100 });
  bridge.add(new IdentityBridge("work", daemon, new Settings(db)));
  let n = 0;
  const control: ChatControl = {
    open: async () => { if (failOpen) throw new Error("no answer"); n++; return { chat: `p${n}`, agentChat: `a${n}` }; },
    wire: async (_o, c) => { wired.push(`wire ${c}`); }, unwire: async (_o, c) => { wired.push(`unwire ${c}`); },
    rename: async () => {}, remove: async (_o, c) => { wired.push(`remove ${c}`); }, send: async () => {}, lastMessages: async () => { if (failLast) throw new Error("no answer"); return new Map(lastAt); },
  };
  chats = new ChatStore(db, control, switches, store);
  let g = 0;
  const guestControl: GuestControl = {
    open: async () => { g++; return { chat: `g${g}`, agentChat: `ga${g}` }; }, wire: async () => {}, unwire: async () => {}, remove: async () => {},
    send: async (chat, text) => { guestSent.push(`${chat}: ${text}`); }, history: async () => [], clear: async () => {},
  };
  guests = new GuestStore({ db, control: guestControl, switches, chats, work: "me", projects: () => store.list().map((p) => p.name), agents: () => AGENTS });
  mirrors = new Mirrors(join(t.home, "mirrors"), db, store, switches);
  pstore = store;
  app = await buildApp({ config, db, bridge, metrics: new Metrics(db), status, webDir: WEB, switches: { store, switches, setup, chats, guests, mirrors, ownedChats: (p, a) => (p === "Tidal Terminal" && a === "regalis" ? ["Sidebar copy", "Release notes"] : []) } });
  await app.listen({ host: "127.0.0.1", port: 0 });
  await bridge.start();
  await until(() => bridge.status()[0].connected, 10_000, "connected");
  const p = await serveProxy((app.server.address() as { port: number }).port, LOGIN);
  proxy = p.server;
  base = `http://127.0.0.1:${p.port}`;
  browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
}, 60_000);

afterAll(async () => { await browser?.close(); proxy?.close(); await bridge?.stop(); await app?.close(); t?.done(); });

/** The same window at phone size, for the screenshots only. */
const phoneShot = async (page: Page, name: string) => {
  await page.setViewport({ width: 412, height: 880 });
  await new Promise((r) => setTimeout(r, 350));
  await page.screenshot({ path: `${OUT}/${name}.png` });
  await page.setViewport({ width: 1280, height: 900 });
  await new Promise((r) => setTimeout(r, 150));
};
const text = (page: Page, sel: string) => page.$eval(sel, (e) => (e as HTMLElement).innerText);
const pressed = (page: Page, id: string) => page.$eval(`[data-testid="${id}"]`, (e) => e.getAttribute("aria-checked"));

describe("project header (0.4.0 P2 T11)", () => {
  it("renders states and update sources, adds with setting up, confirms Off naming chats, reverts", async () => {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror:", e));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    // P2 D25 = A: the switch header opens from ⚙ on the sidebar project row.
    await page.click('[data-testid="gear-Tidal Terminal"]');
    const top = '[data-testid="project-header-Tidal Terminal"]';
    const child = '[data-testid="project-header-0.4.0 Projects"]';
    await page.waitForSelector(top);
    expect(await pressed(page, "ph-alleniak-direct")).toBe("true");
    expect(await pressed(page, "ph-picta-readonly")).toBe("true");
    // "+" lignorum (no mount, mid-turn): setting up — waiting for approval.
    await page.click(`${top} [data-testid="ph-add"]`);
    await page.click(`${top} [data-testid="ph-pick-lignorum"]`);
    await page.waitForSelector(`${top} [data-testid="ph-setup-lignorum"]`);
    expect(await text(page, `${top} [data-testid="ph-setup-lignorum"]`)).toMatch(/setting up — waiting for approval/);
    // Approved; pressed again while it works: restart choice.
    mounted.add("lignorum");
    await page.click(`${top} [data-testid="ph-add"]`);
    await page.click(`${top} [data-testid="ph-pick-lignorum"]`);
    await page.waitForSelector('[data-testid="ph-restart-now"]');
    await page.screenshot({ path: `${OUT}/t11-restart-choice.png` });
    await page.click('[data-testid="ph-restart-now"]');
    await until(async () => (await page.$(`${top} [data-testid="ph-lignorum-approval"]`)) !== null, 5000, "lignorum ready");
    // Off confirmation names owned chats (mockup 3); cancel keeps the state.
    await page.click(`${top} [data-testid="ph-regalis-off"]`);
    await page.waitForSelector('[data-testid="ph-confirm"]');
    expect(await text(page, '[data-testid="ph-confirm"]')).toMatch(/Switch regalis Off for Tidal Terminal\?[\s\S]*"Sidebar copy", "Release notes"[\s\S]*freeze/);
    await page.screenshot({ path: `${OUT}/t11-off-confirm.png` });
    await page.click('[data-testid="ph-cancel"]');
    expect(switches.state("Tidal Terminal", "regalis")).toBe("approval");
    await page.click(`${top} [data-testid="ph-regalis-off"]`);
    await page.waitForSelector('[data-testid="ph-confirm-go"]');
    await page.click('[data-testid="ph-confirm-go"]');
    await until(() => switches.state("Tidal Terminal", "regalis") === "off", 3000, "off");
    await until(async () => (await pressed(page, "ph-regalis-off").catch(() => null)) === "true", 3000, "off shown");
    // Revert in the update (regalis back on first, set here returns).
    switches.set("Tidal Terminal", "regalis", "approval");
    await page.click('[data-testid="project-dialog"] [data-testid="dialog-close"]');
    await page.click('[data-testid="gear-0.4.0 Projects"]');
    await page.waitForSelector(child);
    await until(async () => /regalis · set here/.test(await text(page, child)), 3000, "set here back");
    // Update: inherited "from parent" / "set here" with revert; no Off for inherited; "added here".
    expect(await text(page, child)).toMatch(/regalis · set here[\s\S]*Revert to parent permission/);
    expect(await text(page, child)).toMatch(/crispatus · added here/);
    expect(await page.$(`${child} [data-testid="ph-alleniak-off"]`)).toBeNull();
    await page.waitForSelector(`${child} [data-testid="ph-revert-regalis"]`);
    await page.click(`${child} [data-testid="ph-revert-regalis"]`);
    await until(() => switches.list("0.4.0 Projects").find((s) => s.agent === "regalis")?.source === "from parent", 3000, "reverted");
    await page.screenshot({ path: `${OUT}/t11-header.png`, fullPage: true });
    await page.close();
  }, 60_000);

  it("T8–T10 (P3): new chat from the row menu; the project's row opens its first chat and the arrow folds; frozen when Off, archive and typed delete", async () => {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror:", e));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    const row = '[data-testid="project-Tidal Terminal"] > .prow';
    const menu = async (rowSel: string, item: string) => {
      await page.click(`${rowSel} .menu > .ib`);
      await page.waitForSelector(`${rowSel} .menu-list button`);
      await page.evaluate((sel, t) => { const b = Array.from(document.querySelectorAll<HTMLElement>(sel)); const hit = b.find((e) => e.textContent === t); if (!hit) throw new Error(`no ${t} in ${b.map((e) => e.textContent).join("|")}`); hit.click(); }, `${rowSel} .menu-list button`, item);
    };
    await page.waitForSelector(row);
    const newChat = async (name: string) => {
      await menu(row, "New chat…");
      await page.waitForSelector('[data-testid="chat-name"]');
      await page.type('[data-testid="chat-name"]', name);
      await page.select('[data-testid="project-dialog"] select', "regalis");
      await page.click('[data-testid="dialog-go"]');
    };
    expect(await text(page, row)).toContain("no chat");
    // The main chat is asked for no name and shows none but the project's.
    await menu(row, "Start its chat…");
    await page.waitForSelector('[data-testid="chat-agent"]');
    expect(await page.$('[data-testid="chat-name"]')).toBeNull();
    await page.select('[data-testid="chat-agent"]', "regalis");
    await page.click('[data-testid="dialog-go"]');
    await page.waitForFunction((s) => document.querySelector(s)?.textContent?.includes("regalis"), {}, row);
    expect(chats.list()[0]).toMatchObject({ name: "Main", owner: "regalis", project: "Tidal Terminal" });
    expect(wired).toContain("wire a1");
    await newChat("Later");
    const later = '[data-testid="chat-Later"]', arrow = '[data-testid="fold-Tidal Terminal"]';
    await page.waitForSelector(later);
    expect(await page.$('[data-testid="chat-Main"]')).toBeNull();
    // The arrow folds and opens nothing; the row opens the first chat and folds nothing.
    await page.click(`${later} .nm`);
    await page.waitForSelector('[aria-label="Project chat Later"]');
    await page.click(arrow);
    await page.waitForSelector(later, { hidden: true });
    expect(await page.$('[aria-label="Project chat Later"]')).not.toBeNull();
    await page.click(`${row} .nm`);
    await page.waitForSelector('[aria-label="Project chat Tidal Terminal"]');
    expect([await page.$(later), await page.$eval(row, (e) => e.classList.contains("on"))]).toEqual([null, true]);
    expect(await text(page, ".chat .bar .ttl")).toMatch(/^Tidal Terminal\s*regalis · /);
    expect(await text(page, ".side")).not.toContain("Main");
    await page.click(`${row} .menu > .ib`);
    await page.waitForSelector(`${row} .menu-list button`);
    expect(await page.$$eval(`${row} .menu-list button`, (b) => b.map((e) => e.textContent).filter((t) => t!.includes("chat")))).toEqual(["New chat…"]);
    await page.click(`${row} .menu > .ib`);
    await page.click(arrow);
    await page.waitForSelector(later);
    expect(await page.$eval(arrow, (e) => { const b = e.getBoundingClientRect(); return Math.min(b.width, b.height); })).toBeGreaterThanOrEqual(28);
    await page.click(`${row} .nm`);
    await page.waitForSelector('[aria-label="Project chat Tidal Terminal"]');
    await page.screenshot({ path: `${OUT}/p3-chat.png` });
    switches.set("Tidal Terminal", "regalis", "off");
    await page.waitForSelector('[data-testid="chat-frozen"]');
    switches.set("Tidal Terminal", "regalis", "approval");
    await page.screenshot({ path: `${OUT}/s-row.png` });
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.waitForSelector(".app.compact");
    await page.$eval(".chat .bar button", (e) => (e as HTMLElement).click());
    await page.waitForSelector(".drawer-wrap.open .tree");
    await new Promise((r) => setTimeout(r, 350));
    expect(await page.$eval(`.drawer-wrap.open ${arrow}`, (e) => { const b = e.getBoundingClientRect(); return Math.min(b.width, b.height); })).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: `${OUT}/s-row-phone.png` });
    await page.setViewport({ width: 1280, height: 900 });
    await page.reload({ waitUntil: "networkidle0" });
    await page.waitForSelector(later);
    await menu(later, "Archive");
    await until(() => chats.list().find((c) => c.name === "Later")!.archived, 3000, "archived");
    await page.waitForSelector('[data-testid="project-Tidal Terminal"] details.arch summary');
    await page.$eval('[data-testid="project-Tidal Terminal"] details.arch summary', (e) => (e as HTMLElement).click());
    await menu(later, "Delete…");
    await page.waitForSelector('[data-testid="confirm-text"]');
    expect(await page.$eval('[data-testid="dialog-go"]', (e) => (e as HTMLButtonElement).disabled)).toBe(true);
    await page.type('[data-testid="confirm-text"]', "Later");
    await page.click('[data-testid="dialog-go"]');
    await until(() => chats.list().length === 1, 3000, "deleted");
    expect(wired).toContain("remove p2");
    // The main chat stays with its project; archived with it, the row still opens it.
    await menu(row, "Archive");
    await page.waitForFunction(() => [...document.querySelectorAll(".side button")].some((b) => b.textContent === "Archived projects (1)"));
    await page.evaluate(() => ([...document.querySelectorAll(".side button")].find((b) => b.textContent === "Archived projects (1)") as HTMLElement).click());
    await page.waitForSelector(`${row} .nm`);
    await until(() => chats.archivedProjects().length === 1 && chats.list()[0].archived, 3000, "project archived");
    await page.click(`${row} .nm`);
    await page.waitForSelector('[aria-label="Project chat Tidal Terminal"]');
    expect(await page.$('[data-testid="project-Tidal Terminal"] details.arch')).toBeNull();
    await page.screenshot({ path: `${OUT}/s-archived.png` });
    await menu(row, "Unarchive");
    await until(() => !chats.list()[0].archived, 3000, "project back");
    db.prepare("DELETE FROM project_chats").run();
    chats.emit("change");
    await page.screenshot({ path: `${OUT}/p3-sidebar.png`, fullPage: true });
    // Touch reorder (Android hand test): Move up / Move down in the row menu, no long-press browser menu.
    const second = pstore.create("Second", { body: "x" });
    await page.reload({ waitUntil: "networkidle0" });
    await page.waitForSelector('[data-testid="project-Second"]');
    expect(await page.$eval('[data-testid="project-Tidal Terminal"]', (e) => e.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })))).toBe(false);
    expect(chats.order()).toEqual(["Second", "Tidal Terminal"]);
    await menu(row, "Move up");
    await until(() => chats.order()[0] === "Tidal Terminal", 3000, "moved up");
    await page.waitForFunction(() => document.querySelector('.proj')?.getAttribute("data-testid") === "project-Tidal Terminal");
    await menu(row, "Move down");
    await until(() => chats.order()[0] === "Second", 3000, "moved down");
    pstore.remove(second.path, "test cleanup");
    await page.close();
  }, 60_000);

  it("1.0.0 items 12, 13, 18: a project and an update are made with their agent; the update's row is its one chat", async () => {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror:", e));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    const make = async (name: string, inside: string | null, agent: string) => {
      await page.click('[data-testid="new-project"]');
      await page.waitForSelector('[data-testid="project-name"]');
      await page.type('[data-testid="project-name"]', name);
      if (inside) await page.select('[data-testid="project-dialog"] select', inside);
      await page.select('[data-testid="project-agent"]', agent);
      await page.screenshot({ path: `${OUT}/18-new-${inside ? "update" : "project"}.png` });
      await page.click('[data-testid="dialog-go"]');
    };
    await make("Garden", null, "regalis");
    await page.waitForSelector('[aria-label="Project chat Garden"]');
    await make("Fence", "Garden", "picta");
    await page.waitForSelector('[aria-label="Project chat Fence"]');
    expect(chats.list("Fence")).toMatchObject([{ owner: "picta", name: "Fence" }]);
    const fence = '[data-testid="project-Fence"] > .prow';
    expect(await page.$eval(fence, (e) => ({ on: e.classList.contains("on"), folds: !!e.querySelector(".caret"), text: e.querySelector(".nm")!.textContent }))).toEqual({ on: true, folds: false, text: "Fencepicta" });
    expect(await page.$('[data-testid="chat-Fence"]')).toBeNull();
    await page.click(`${fence} .menu > .ib`);
    await page.waitForSelector(`${fence} .menu-list button`);
    expect(await page.$$eval(`${fence} .menu-list button`, (b) => b.map((e) => e.textContent))).toEqual(["History", "Rename…", "Promote…", "Archive chat", "Delete chat…", "Delete…"]);
    await page.screenshot({ path: `${OUT}/18-one-chat.png` });
    // Its chat deleted, the update offers to start it again.
    await chats.remove(chats.list("Fence")[0].id, "Fence");
    await page.waitForFunction((s) => document.querySelector(s)?.textContent?.includes("no chat"), {}, fence);
    await page.click(`${fence} .nm`);
    await page.waitForSelector('[data-testid="chat-agent"]');
    await page.click('[data-testid="dialog-go"]');
    await page.waitForFunction((s) => !document.querySelector(s)?.textContent?.includes("no chat"), {}, fence);
    // An agent that cannot join leaves nothing behind.
    failOpen = true;
    await make("Nothing", null, "regalis");
    await page.waitForSelector(".toast.err");
    failOpen = false;
    expect(pstore.list().map((p) => p.name)).not.toContain("Nothing");
    await chats.deleteProject("Garden", "Garden");
    await page.close();
  }, 60_000);

  it("T10 (P4): a project chat shows pending, queued and guest-reply labels; Approve calls the guest; tag suggestions", async () => {
    // The fake daemon has one chat, c1: it stands in as a project chat owned by regalis.
    if (!switches.state("Tidal Terminal", "picta")) switches.add("Tidal Terminal", "picta");
    switches.set("Tidal Terminal", "picta", "approval");
    await guests.sync();
    db.prepare("INSERT INTO project_chats (id, project, owner, name, agent_chat, archived, created_at) VALUES ('c1', 'Tidal Terminal', 'regalis', 'Guest room', 'ac1', 0, 0)").run();
    const work = bridge.get("work");
    const tag = (await work.send("c1", "I'll ask @picta to check the switch rules.")).messageId;
    const queued = (await work.send("c1", "@picta quick check on the header?")).messageId;
    const reply = (await work.send("c1", "↳ picta · guest, one reply\nTwo labels are long.")).messageId;
    const add = db.prepare("INSERT INTO guest_calls (chat, project, message, guest, by_owner, state, text, reply_message, queued_behind, created_at) VALUES ('c1', 'Tidal Terminal', ?, 'picta', ?, ?, 'x', ?, ?, 0)");
    add.run(tag, 1, "pending", null, null);
    add.run(queued, 0, "queued", null, "Host brief");
    add.run("m0", 0, "answered", reply, null);
    chats.emit("change");
    // 0.4.2: a second device shows the unread dot, and loses it when the first device opens the chat (no reload).
    lastAt.set("c1", 5000);
    const room = '[data-testid="project-Tidal Terminal"] > .prow'; // the project's first chat is its row
    const other = await browser.newPage();
    await other.setViewport({ width: 1280, height: 900 });
    await other.goto(base, { waitUntil: "networkidle0" });
    await other.waitForSelector(`${room} .dot`);
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror:", e));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    await page.waitForSelector(room);
    await page.click(`${room} .nm`);
    await other.bringToFront(); // a second device is a screen of its own, not a throttled background tab
    await other.waitForSelector(`${room} .dot`, { hidden: true, timeout: 5000 });
    await other.close();
    await page.waitForSelector('[data-testid="guest-pending"]');
    expect(await page.$eval('[data-testid="guest-queued"]', (e) => e.textContent)).toBe('↳ picta · queued behind "Host brief"');
    expect(await page.$eval('[data-testid="guest-reply"]', (e) => e.textContent)).toContain("picta · guest, one reply");
    await page.waitForSelector('[data-testid="guest-context"]');
    await page.screenshot({ path: `${OUT}/p4-guests.png` });
    await page.type('textarea', "ask @pi");
    expect(await page.$eval('[data-testid="tag-suggest"]', (e) => e.textContent)).toBe("@picta");
    // 0.4.2: the suggestion is a full-width row, highlighted, and Enter picks it (it does not send).
    const widths = await page.$eval('[data-testid="tag-suggest"]', (e) => [e.getBoundingClientRect().width, e.querySelector("button")!.getBoundingClientRect().width]);
    expect(widths[1]).toBeGreaterThan(widths[0] - 2);
    expect(await page.$eval('[data-testid="tag-suggest"] button', (e) => e.getAttribute("aria-selected"))).toBe("true");
    await page.keyboard.press("Enter");
    expect(await page.$eval("textarea", (e) => (e as HTMLTextAreaElement).value)).toBe("ask @picta ");
    expect(await page.$('[data-testid="tag-suggest"]')).toBeNull();
    // 0.4.2: Approve takes one press; a quick second press sends nothing more.
    await page.$eval('[data-testid="guest-pending"] button.primary', (e) => { (e as HTMLElement).click(); (e as HTMLElement).click(); (e as HTMLElement).click(); });
    await until(() => guestSent.length === 1, 3000, "guest called");
    await new Promise((r) => setTimeout(r, 500));
    expect(guestSent).toHaveLength(1);
    expect(guestSent[0]).toMatch(/^g\d+: Guest call from the project chat "Guest room"/);
    await page.close();
  }, 60_000);

  it("P5 T5–T10: Approvals badge, approve chosen files, reject with reason, conflicts first, resolve under Mainiak", async () => {
    if (!switches.state("Tidal Terminal", "crispatus")) switches.add("Tidal Terminal", "crispatus");
    switches.set("Tidal Terminal", "crispatus", "approval");
    mirrors.outside("crispatus");
    const dir = join(mirrors.dir("crispatus"), "Tidal Terminal");
    writeFileSync(join(dir, "a.md"), "a\n");
    writeFileSync(join(dir, "b.md"), "b\n");
    mirrors.turnEnd("crispatus");
    writeFileSync(join(dir, "c.md"), "mine\n");
    mirrors.turnEnd("crispatus");
    writeFileSync(join(pstore.root, "Tidal Terminal", "c.md"), "theirs\n");
    pstore.commitAll("outside", OBSIDIAN_AUTHOR);
    mirrors.outside("crispatus");
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror:", e));
    page.on("dialog", (d) => void d.accept());
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    await page.waitForSelector('[data-testid="approvals-badge"]');
    expect(await page.$eval('[data-testid="approvals-badge"]', (e) => e.textContent)).toBe("3");
    // 0.4.2: the project's gear carries a small dot (no count) while approvals wait.
    await page.waitForSelector('[data-testid="gear-dot-Tidal Terminal"]');
    expect(await page.$eval('[data-testid="gear-dot-Tidal Terminal"]', (e) => e.textContent)).toBe("");
    // Answer B: the project header carries its own count, warn while a conflict is open.
    await page.click('[data-testid="gear-Tidal Terminal"]');
    await page.waitForSelector('[data-testid="ph-approvals"]');
    expect(await page.$eval('[data-testid="ph-approvals"]', (e) => [e.textContent, e.classList.contains("warn")])).toEqual(["3", true]);
    // P5 hand test 2: the header badge opens the Approvals tab filtered to the project.
    await page.click('[data-testid="ph-approvals"]');
    await page.waitForSelector('[data-testid="ap-filter"]');
    expect(await page.$eval('[data-testid="ap-filter"]', (e) => (e as HTMLSelectElement).value)).toBe("Tidal Terminal");
    expect(await page.$('[data-testid="ph-approvals"]')).toBeNull();
    // Tablet landscape hand test: in the wide grid the panel stays a fixed overlay inside the viewport.
    const box = await page.$eval(".approvals", (e) => { const r = e.getBoundingClientRect(); return { pos: getComputedStyle(e).position, left: r.left, top: r.top }; });
    expect(box.pos).toBe("fixed");
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    await page.$eval('[data-testid="approvals-open"]', (e) => (e as HTMLElement).click());
    await page.waitForSelector('[data-testid="ap-agent-crispatus"]');
    const order = await page.$$eval('[data-testid^="ap-item-"] .ap-meta', (els) => els.map((e) => e.textContent ?? ""));
    expect(order).toHaveLength(3);
    expect(order[0]).toMatch(/Conflict/);
    const first = mirrors.items("crispatus").find((i) => i.kind === "approval")!;
    const sel = `[data-testid="ap-item-${first.id}"]`;
    // 1.0.0 item 1: pressing the request shows what it changes before anything can be approved.
    expect(await page.$(`${sel} [data-testid="ap-approve"]`)).toBeNull();
    await page.$eval(`${sel} [data-testid="ap-open"]`, (e) => (e as HTMLElement).click());
    await page.waitForFunction((x) => document.querySelectorAll(`${x} .df-line.add`).length === 2, {}, sel);
    const boxes = await page.$$(`${sel} input[type=checkbox]`);
    expect(boxes).toHaveLength(2);
    await boxes[1].evaluate((e) => (e as HTMLElement).click());
    await page.$eval(`${sel} [data-testid="ap-approve"]`, (e) => (e as HTMLElement).click());
    await until(() => pstore.git(["log", "-1", "--format=%an|%s"]).trim() === "crispatus|crispatus: Tidal Terminal/a.md", 3000, "approved a.md");
    // 1.0.0: the file left out is still waiting, and can be approved or rejected, until he decides it.
    expect(mirrors.items("crispatus").find((i) => i.id === first.id)).toMatchObject({ status: "open", files: [{ path: "Tidal Terminal/b.md" }] });
    await page.waitForFunction((x) => { const b = document.querySelector<HTMLButtonElement>(`${x} [data-testid="ap-approve"]`); return b?.textContent === "Approve" && !b.disabled; }, {}, sel);
    await page.type(`${sel} [data-testid="ap-reason"]`, "b not needed");
    await page.$eval(`${sel} [data-testid="ap-reject"]`, (e) => (e as HTMLElement).click());
    await until(() => mirrors.items("crispatus").find((i) => i.status === "rejected")?.note === "b not needed", 3000, "rejected b.md");
    await page.screenshot({ path: `${OUT}/p5-approvals.png` });
    await phoneShot(page, "p5-approvals-phone");
    await page.$eval('[data-testid="ap-resolve"]', (e) => (e as HTMLElement).click());
    // 1.0.0 item 2: named choices, each with its text; Save waits for the decision.
    await page.waitForSelector('[data-testid="cv-spot"]');
    expect(await page.$$eval('.cv-spot>.cv-pick', (els) => els.map((e) => e.textContent))).toEqual(["crispatus's changemine", "Your changetheirs"]);
    expect(await page.$eval('[data-testid="cv-save"]', (e) => (e as HTMLButtonElement).disabled)).toBe(true);
    await phoneShot(page, "p5-conflict-phone");
    await page.screenshot({ path: `${OUT}/p5-conflict.png` });
    await page.$eval('[data-testid="cv-mine"]', (e) => (e as HTMLElement).click());
    await page.waitForFunction(() => !(document.querySelector('[data-testid="cv-save"]') as HTMLButtonElement).disabled);
    await page.$eval('[data-testid="cv-save"]', (e) => (e as HTMLElement).click());
    await until(() => pstore.git(["log", "-1", "--format=%an|%s"]).trim() === "Mainiak|Resolve conflict: Tidal Terminal/c.md", 3000, "resolved");
    await page.waitForSelector('[data-testid="ap-agent-crispatus"]', { hidden: true });
    expect(await page.$('[data-testid="approvals-badge"]')).toBeNull();
    await page.waitForSelector('[data-testid="gear-dot-Tidal Terminal"]', { hidden: true });
    await page.close();
  }, 60_000);

  it("1.0.0 item 26: a project's history by day and person, and one change opened", async () => {
    writeFileSync(join(pstore.root, "Tidal Terminal/h.md"), "# Plan\n\nThe first line.\nThe second line.\n");
    pstore.commitPaths(["Tidal Terminal/h.md"], "x", { name: "regalis", email: "regalis@localhost" });
    writeFileSync(join(pstore.root, "Tidal Terminal/h.md"), "# Plan\n\nThe first line.\nThe second line, reworded.\n");
    pstore.commitPaths(["Tidal Terminal/h.md"], "x", OBSIDIAN_AUTHOR);
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    await page.click('[data-testid="project-Tidal Terminal"] .prow [aria-label="More"]');
    await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="menu-list"] button')].find((b) => b.innerText === "History")!.click());
    await page.waitForSelector('[data-testid="hi-open"]');
    const rows = await page.$$eval('[data-testid="hi-open"] .ap-name', (els) => els.map((e) => (e as HTMLElement).innerText.replace(/\n+/g, " | ")));
    expect(rows.slice(0, 2)).toEqual(["You, in Obsidian | h.md", "regalis | h.md"]);
    expect(await text(page, ".hi-day")).toBe("Today");
    await page.click('[data-testid="hi-open"]');
    await page.waitForSelector('[data-testid="history"] .df-line.add');
    expect(await text(page, '[data-testid="history"] .df-line.add .df-text')).toContain("reworded");
    await new Promise((r) => setTimeout(r, 300));
    await page.screenshot({ path: `${OUT}/100-history.png` });
    await page.close();
    // On the phone the row menu lives in the drawer; the window must open over it.
    const phone = await browser.newPage();
    await phone.setViewport({ width: 412, height: 880, hasTouch: true, isMobile: true });
    await phone.goto(base, { waitUntil: "networkidle0" });
    await phone.$eval('.chat .bar button', (e) => (e as HTMLElement).click());
    await phone.waitForSelector('[data-testid="project-Tidal Terminal"]');
    await phone.$eval('[data-testid="project-Tidal Terminal"] .prow [aria-label="More"]', (e) => (e as HTMLElement).click());
    await phone.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="menu-list"] button')].find((b) => b.innerText === "History")!.click());
    await phone.waitForSelector('[data-testid="hi-open"]');
    await phone.$eval('[data-testid="hi-open"]', (e) => (e as HTMLElement).click());
    await phone.waitForSelector('[data-testid="history"] .df-line.add');
    await new Promise((r) => setTimeout(r, 400));
    await phone.screenshot({ path: `${OUT}/100-history-phone.png` });
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await phone.close();
  }, 30_000);

  it("1.0.0 items 16, 17: the custodian stays last, apart; holding a glyph lists that agent's chats, a press returns", async () => {
    const chat = await chats.create("Tidal Terminal", "alleniak", "Held list");
    const id = chats.list().find((c) => c.name === "Held list")!.id;
    expect(chat).toBeTruthy();
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror:", e));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    const order = () => page.$$eval(".strip .ag", (els) => els.map((e) => e.getAttribute("data-agent")));
    const middle = async (sel: string) => { const r = (await (await page.$(sel))!.boundingBox())!; return [r.x + r.width / 2, r.y + r.height / 2] as const; };
    const glyph = (a: string) => `.strip .ag[data-agent="${a}"]`;
    expect((await order()).at(-1)).toBe("kaempferi");
    const [kx, ky] = await middle(glyph("kaempferi"));
    // Dragging another agent below her leaves her last; dragging her does nothing.
    const [ax, ay] = await middle(glyph("alleniak"));
    await page.mouse.move(ax, ay); await page.mouse.down(); await page.mouse.move(ax, ky + 20, { steps: 8 }); await page.mouse.up();
    await until(async () => (await order()).at(-2) === "alleniak", 3000, "alleniak moved to the end of the others");
    expect((await order()).at(-1)).toBe("kaempferi");
    await page.mouse.move(kx, ky); await page.mouse.down(); await page.mouse.move(kx, 60, { steps: 8 }); await page.mouse.up();
    expect((await order()).at(-1)).toBe("kaempferi");
    // The sidebar lists only projects.
    expect(await text(page, ".side")).not.toMatch(/standing|# regalis/i);
    // Hold without moving: that agent's chats. Letting go opens nothing.
    const before = await text(page, ".chat .bar b");
    const hold = async (a: string) => { const [x, y] = await middle(glyph(a)); await page.mouse.move(x, y); await page.mouse.down(); await new Promise((r) => setTimeout(r, 650)); await page.mouse.up(); };
    await hold("alleniak");
    await page.waitForSelector('[data-testid="agent-chats"]');
    expect(await text(page, ".chat .bar b")).toBe(before);
    expect(await text(page, '[data-testid="agent-chats"]')).toMatch(/alleniak[\s\S]*Standing chat[\s\S]*Held list\s*Tidal Terminal/);
    await page.screenshot({ path: `${OUT}/17-agent-chats.png` });
    await page.click('[data-testid="chat-Held list"] .nm');
    await page.waitForSelector('[aria-label="Project chat Held list"]');
    await page.waitForSelector('[data-testid="agent-chats"]');
    // Pressing the glyph, even from the agent's own project chat, opens the standing chat and brings the projects back.
    await page.click(glyph("alleniak"));
    await until(async () => (await text(page, ".chat .bar b")) === "# alleniak", 3000, "standing chat");
    expect(await page.$('[data-testid="agent-chats"]')).toBeNull();
    await page.waitForSelector('[data-testid="project-Tidal Terminal"]');
    // The back arrow returns too, and the open chat stays.
    await hold("picta");
    await page.click('[data-testid="list-back"]');
    expect(await text(page, ".chat .bar b")).toBe("# alleniak");
    await page.close();
    // Phone: the same in the drawer.
    const phone = await browser.newPage();
    await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await phone.goto(base, { waitUntil: "networkidle0" });
    await phone.$eval(".chat .bar button", (e) => (e as HTMLElement).click());
    await phone.waitForSelector(".drawer-wrap.open .grid .apart");
    await new Promise((r) => setTimeout(r, 350));
    const r = (await (await phone.$('.grid .ag[data-agent="alleniak"]'))!.boundingBox())!;
    const finger = await phone.touchscreen.touchStart(r.x + 40, r.y + 30);
    await new Promise((done) => setTimeout(done, 650));
    await finger.end();
    await phone.waitForSelector('.drawer-wrap.open [data-testid="agent-chats"]');
    await phone.screenshot({ path: `${OUT}/17-agent-chats-phone.png` });
    await phone.close();
    await chats.remove(id, "Held list");
  }, 60_000);

  it("0.4.2: a row menu near the bottom of the screen opens upward and stays on screen", async () => {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror:", e));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    const row = '[data-testid="project-Tidal Terminal"]';
    await page.waitForSelector(row);
    await page.addStyleTag({ content: ".tree{padding-top:320px}" }); // a row low on the screen, as in a long list
    const bottom = await page.$eval(`${row} .menu > .ib`, (e) => e.getBoundingClientRect().bottom);
    await page.setViewport({ width: 1280, height: Math.ceil(bottom) + 40 });
    await page.click(`${row} .menu > .ib`);
    await page.waitForSelector(`${row} [data-testid="menu-list"]`);
    const box = await page.$eval(`${row} [data-testid="menu-list"]`, (e) => ({ up: e.classList.contains("up"), bottom: e.getBoundingClientRect().bottom, top: e.getBoundingClientRect().top, h: innerHeight }));
    expect(box.up).toBe(true);
    expect(box.bottom).toBeLessThanOrEqual(box.h);
    await page.screenshot({ path: `${OUT}/p3-menu-up.png` });
    await page.close();
  }, 60_000);

  it("0.5.1: setting up shows on the agent's box; three failed tries show a triangle and Try now", async () => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    refuse = true;
    mounted.delete("lignorum");
    db.prepare("DELETE FROM agent_mounts WHERE agent = 'lignorum'").run();
    if (switches.state("Tidal Terminal", "lignorum") !== null) switches.remove("Tidal Terminal", "lignorum");
    await page.goto(base, { waitUntil: "networkidle0" });
    const gear = '[data-testid="gear-Tidal Terminal"]', alert = '[data-testid="gear-alert-Tidal Terminal"]';
    const box = '[data-testid="ph-lignorum"]', failed = '[data-testid="ph-failed-lignorum"]', settingUp = '[data-testid="ph-setup-lignorum"]';
    await page.click(gear);
    await page.click('[data-testid="ph-add"]');
    await page.click('[data-testid="ph-pick-lignorum"]');
    await page.waitForSelector(settingUp);
    expect(await page.$(failed)).toBeNull();
    expect(await page.$(".ph-error")).toBeNull();
    const fail = async () => { clock += 85_000; await setup.advanceAll(); };
    await fail();
    expect(await page.$(alert)).toBeNull();
    await fail();
    await page.waitForSelector(failed);
    await page.waitForSelector(alert);
    expect(await text(page, box)).toContain("Failed to connect");
    expect(await text(page, box)).not.toContain("refused");
    await page.screenshot({ path: `${OUT}/051-failed.png` });
    await page.$$eval("button", (els) => (els.find((e) => e.textContent === "Done") as HTMLElement).click());
    await page.waitForSelector(failed, { hidden: true });
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 4 });
    await (await page.$('[data-testid="project-Tidal Terminal"] .prow'))!.screenshot({ path: `${OUT}/051-gear.png` });
    await page.click(gear);
    await page.waitForSelector(failed);
    await page.click('[data-testid="ph-try-lignorum"]');
    await page.waitForSelector(settingUp);
    await page.waitForSelector(alert, { hidden: true });
    await fail(); await fail();
    await page.waitForSelector(failed);
    refuse = false;
    await page.click('[data-testid="ph-try-lignorum"]');
    await until(async () => /waiting for approval/.test(await text(page, box) ?? ""), 5000, "requested");
    expect(await page.$(alert)).toBeNull();
    await page.close();
  }, 60_000);

  it("0.5.1: small phone: every agent in the drawer can be pressed, and projects follow below in one scroll", async () => {
    for (const [w, h] of [[320, 568], [360, 560], [375, 667]]) {
      const page = await browser.newPage();
      await page.setViewport({ width: w, height: h, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      await page.goto(base, { waitUntil: "networkidle0" });
      await page.$eval(".chat .bar button", (e) => (e as HTMLElement).click());
      await page.waitForSelector(".drawer-wrap.open .grid [data-agent]");
      await new Promise((r) => setTimeout(r, 300));
      const seen = await page.evaluate(() => {
        const wrap = document.querySelector(".drawer-wrap.open")!;
        const scroll = wrap.querySelector<HTMLElement>("[data-testid=drawer-scroll]")!;
        const agents = [...wrap.querySelectorAll<HTMLElement>(".grid [data-agent]")].map((e) => {
          e.scrollIntoView({ block: "center" });
          const r = e.getBoundingClientRect();
          return [0.15, 0.5, 0.85].every((k) => e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height * k)));
        });
        const grid = wrap.querySelector(".grid")!.getBoundingClientRect(), tree = wrap.querySelector(".tree")!.getBoundingClientRect();
        const inner = [".grid", ".tree"].map((s) => { const e = wrap.querySelector(s)!; return e.scrollHeight - e.clientHeight; });
        scroll.scrollTop = 0;
        return { agents, gap: tree.top - grid.bottom, inner };
      });
      expect(seen.agents).toEqual(AGENTS.map(() => true));
      expect(seen.gap).toBeGreaterThanOrEqual(0);
      expect(Math.max(...seen.inner)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `${OUT}/051-phone-${w}.png` });
      const last = AGENTS.at(-1)!;
      const at = await page.$eval(`.drawer-wrap.open [data-agent=${last}]`, (e) => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
      await page.touchscreen.tap(at[0], at[1]);
      await until(async () => (await page.$eval(".chat .bar b", (e) => e.textContent))?.includes(last) ?? false, 3000, "agent chosen");
      await page.close();
    }
  }, 60_000);

  it("0.5.1: desktop: slim scroll bar shows while in use, vanishes, and ends above the corner glow; no boxes on the agent bar", async () => {
    // Headless hides scroll bars unless told not to.
    const b = await puppeteer.launch({ executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium", headless: true, args: ["--no-sandbox", "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4"], ignoreDefaultArgs: ["--hide-scrollbars"] });
    try {
      const page = await b.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      await page.goto(base, { waitUntil: "networkidle0" });
      await page.waitForSelector(".strip .ag");
      expect(await page.$$eval(".strip>.ag-cell", (els) => els.map((e) => { const s = getComputedStyle(e); return [s.borderTopWidth, s.backgroundColor, s.padding].join(" "); }))).toEqual(AGENTS.map(() => "0px rgba(0, 0, 0, 0) 0px"));
      await page.addStyleTag({ content: ".msgs-in{min-height:3000px}" });
      await new Promise((r) => setTimeout(r, 1600));
      const area = await page.$eval(".msgs", (e) => { const r = e.getBoundingClientRect(); return { width: (e as HTMLElement).offsetWidth - e.clientWidth, x: r.right - 9, y: r.top, h: r.height, bottom: r.bottom, chat: e.closest(".chat")!.getBoundingClientRect().bottom, color: getComputedStyle(e).getPropertyValue("--sb") }; });
      expect(area.width).toBe(9);
      expect(area.color).toBe("rgba(0, 0, 0, 0)");
      const clip = { x: area.x, y: area.y, width: 9, height: area.h };
      const at = async (name: string) => page.screenshot({ clip, captureBeyondViewport: false, path: `${OUT}/${name}.png` });
      await at("051-bar-idle");
      await page.$eval(".msgs", (e) => { e.scrollTop = 0; e.scrollTop = e.scrollHeight - e.clientHeight - 1; });
      await new Promise((r) => setTimeout(r, 500));
      expect(await page.$eval(".msgs", (e) => (e as HTMLElement).dataset.sb)).toBe("on");
      await page.screenshot({ captureBeyondViewport: false, path: `${OUT}/051-bar.png` });
      await at("051-bar-on");
      // The bar's end keeps 140px from the pane's corner.
      const clear = await page.$eval(".msgs", (e) => parseFloat(getComputedStyle(e).getPropertyValue("--sb-clear")));
      expect(clear + area.chat - area.bottom).toBeGreaterThanOrEqual(140);
      await until(async () => (await page.$eval(".msgs", (e) => getComputedStyle(e).getPropertyValue("--sb"))) === "rgba(0, 0, 0, 0)", 4000, "bar gone");
      await at("051-bar-gone");
      // The mouse over the bar brings it back, so it can be grabbed.
      await page.mouse.move(area.x + 4, area.y + 60);
      await page.mouse.move(area.x + 4, area.y + 64);
      await until(async () => (await page.$eval(".msgs", (e) => (e as HTMLElement).dataset.sb)) === "on", 800, "bar on hover");
    } finally { await b.close(); }
  }, 60_000);

  it("unread marks of project chats outlast a failed read of the message times, and a page in the background clears none", async () => {
    pstore.create("Read marks", { body: "x" });
    switches.add("Read marks", "regalis");
    db.prepare("INSERT INTO project_chats (id, project, owner, name, agent_chat, archived, created_at) VALUES ('c5', 'Read marks', 'regalis', 'Marks', 'ac5', 0, 0)").run();
    lastAt.set("c5", 5000);
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror:", e));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base, { waitUntil: "networkidle0" });
    const row = '[data-testid="project-Read marks"] > .prow';
    await page.waitForSelector(`${row} .dot`);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // The dot was gone from every project chat at once while Ghostly did not answer.
    failLast = true;
    try {
      const again = page.waitForResponse((r) => r.url().endsWith("/api/sidebar"));
      chats.emit("change");
      await again;
      await pause(400);
      expect(await page.$(`${row} .dot`)).not.toBeNull();
    } finally { failLast = false; }
    await page.click(`${row} .nm`);
    await until(() => chats.seen().get("c5") === 5000, 5000, "seen on opening");
    const show = (state: string) => page.evaluate((v) => {
      Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
    await show("hidden");
    lastAt.set("c5", 9000);
    chats.emit("change");
    await pause(1000);
    expect(chats.seen().get("c5")).toBe(5000);
    await show("visible");
    await until(() => chats.seen().get("c5") === 9000, 5000, "seen on coming back");
    await page.close();
  }, 60_000);
});
