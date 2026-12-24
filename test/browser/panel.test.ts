import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Server } from "node:http";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../server/app.ts";
import { ChatStore, type ChatControl } from "../../server/chats.ts";
import { resolveConfig } from "../../server/config.ts";
import { Bridge, IdentityBridge } from "../../server/ghostly/bridge.ts";
import { ManagedDaemon } from "../../server/ghostly/daemon.ts";
import { Metrics } from "../../server/metrics.ts";
import { PanelStore } from "../../server/panel.ts";
import { ProjectStore } from "../../server/projects.ts";
import { FakeStatus } from "../../server/standing.ts";
import { openDb, Settings } from "../../server/state.ts";
import { SwitchStore } from "../../server/switches.ts";
import { serveProxy } from "../live/serve-proxy.ts";
import { FAKE_BIN, tempHome, until } from "../unit/helpers.ts";

/** 0.5.0 part 1: the panel in the built app, laptop and phone. Screenshots: test-output/p5-panel. */
const LOGIN = "mainiak@example.com";
const OUT = resolve(import.meta.dirname, "../../test-output/p5-panel");
let t: ReturnType<typeof tempHome>, app: FastifyInstance, bridge: Bridge, proxy: Server, browser: Browser, base: string;
let panel: PanelStore, store: ProjectStore, switches: SwitchStore;
const dir = () => join(store.root, "Tidal Terminal", "panel");
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const put = (file: string, title: string, kind: string, body: string) => { writeFileSync(join(dir(), file), `---\ntitle: ${title}\nkind: ${kind}\n---\n${body}\n`); };

beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  t = tempHome("work");
  const config = resolveConfig({ allowedLogin: LOGIN, dev: true, ghostly: { bin: FAKE_BIN, home: t.home, identities: [{ id: "work", profile: "work" }] }, standing: { identity: "work", agents: [{ id: "alleniak", glyph: "al", chat: "c1" }] } }, t.home);
  writeFileSync(join(t.home, "profiles", "work", "fake-state.json"), JSON.stringify({ seq: 0, journal: [], chats: ["c1", "p1"].map((id) => ({ id, name: id, live: true, lastMessageAt: null, pairing: null })), messages: [] }));
  const db = openDb(":memory:");
  store = new ProjectStore(join(t.home, "Projects"));
  store.init();
  store.create("Tidal Terminal", { body: "One page for every agent." });
  switches = new SwitchStore(db, () => store.list());
  switches.add("Tidal Terminal", "alleniak");
  switches.set("Tidal Terminal", "alleniak", "direct");
  const control: ChatControl = { open: async () => ({ chat: "p1", agentChat: "a1" }), wire: async () => {}, unwire: async () => {}, rename: async () => {}, remove: async () => {}, send: async () => {}, lastMessages: async () => new Map() };
  const chats = new ChatStore(db, control, switches, store);
  await chats.create("Tidal Terminal", "alleniak", "Build");
  panel = new PanelStore(db, store);
  panel.standing = () => ["alleniak"];
  bridge = new Bridge();
  bridge.add(new IdentityBridge("work", new ManagedDaemon({ bin: FAKE_BIN, home: t.home, profile: "work", backoffMs: 100 }), new Settings(db)));
  app = await buildApp({ config, db, bridge, metrics: new Metrics(db), status: new FakeStatus(), webDir: resolve(import.meta.dirname, "../../web/dist"), switches: { store, switches, chats, panel } });
  await app.listen({ host: "127.0.0.1", port: 0 });
  await bridge.start();
  await until(() => bridge.status()[0].connected, 10_000, "connected");
  const p = await serveProxy((app.server.address() as { port: number }).port, LOGIN);
  proxy = p.server;
  base = `http://127.0.0.1:${p.port}`;
  browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
}, 60_000);
afterAll(async () => { await browser?.close(); proxy?.close(); await bridge?.stop(); await app?.close(); t?.done(); });

async function open(width: number, height: number, touch = false): Promise<Page> {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => { throw e; });
  await page.setViewport({ width, height, hasTouch: touch, isMobile: touch });
  await page.goto(base, { waitUntil: "networkidle0" });
  await page.evaluate(() => localStorage.setItem("tidal.agent", "pc:p1"));
  await page.reload({ waitUntil: "networkidle0" });
  return page;
}
const slots = (page: Page) => page.$$eval('[data-testid="slot"]', (els) => els.map((e) => (e as HTMLElement).dataset.file));

describe("project panel (0.5.0)", () => {
  it("laptop: starts blank, draws the nine kinds, ticks, features, renames, clears; a message clears the dots", async () => {
    const page = await open(1440, 1000);
    await page.waitForFunction(() => /no slots yet/i.test(document.querySelector('[data-testid="panel"]')?.textContent ?? ""));
    mkdirSync(dir(), { recursive: true });
    put("a.md", "Decisions", "list", "- Panel files skip approval\n- <img src=x onerror=alert(1)>");
    put("b.md", "Next steps", "checklist", "- [x] Parser\n- [ ] Panel");
    put("c.md", "Summary", "note", "Plain **note**.");
    put("d.md", "Facts", "fields", "- Branch: main\n- Slots: five");
    put("e.md", "Links", "links", "- [Plan](https://example.com/)");
    put("f.md", "Spend", "meter", "- value: 186\n- target: 300\n- unit: $");
    put("g.md", "Build state", "lights", "- Server: done\n- Web: in progress\n- Files: blocked\n- Spec: not started");
    put("h.md", "Dates", "timeline", `- ${day(-20)}: Started\n- ${day(-2)}: Parser\n- ${day(12)}: Release`);
    put("i.md", "Options", "compare", "| Option | Cost | Speed |\n|---|---|---|\n| A | 3 | 2 |\n| B | 1 | 2 |");
    put("j.md", "Broken", "chart", "- x");
    panel.agentCommit("alleniak", ["a.md", "g.md"].map((f) => `Tidal Terminal/panel/${f}`));
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="slot"]').length === 5);
    expect(await page.$eval('[data-testid="panel-over"]', (e) => e.textContent)).toMatch(/5 more slots are waiting/);
    for (let n = 6; n <= 10; n++) { await page.click('[data-testid="slot-more"]'); await page.waitForFunction((k) => document.querySelectorAll('[data-testid="slot"]').length === k, {}, n); }
    expect(await page.$$('[data-testid="panel"] img')).toHaveLength(0);
    expect(await page.$$('[data-testid="slot-changed"]')).toHaveLength(2);
    expect(await page.$$eval('[data-file="g.md"] .sl-lights svg', (s) => s.map((x) => x.getAttribute("aria-label")))).toEqual(["done", "in progress", "blocked", "not started"]);
    expect(await page.$eval('[data-file="f.md"]', (e) => e.textContent)).toContain("$186 of $300");
    expect(await page.$eval('[data-file="i.md"] tr.best th', (e) => e.textContent)).toMatch(/^A/);
    expect(await page.$eval('[data-testid="slot-error"]', (e) => e.textContent)).toMatch(/kind must be one of/);
    await page.screenshot({ path: `${OUT}/laptop-top.png` });
    await page.$eval(".pn-slots", (e) => { e.scrollTop = e.scrollHeight; });
    await page.screenshot({ path: `${OUT}/laptop-foot.png` });

    await page.$$eval('[data-file="b.md"] [role=checkbox]', (b) => (b[1] as HTMLElement).click());
    await until(() => readFileSync(join(dir(), "b.md"), "utf8").includes("- [x] Panel"), 5000, "ticked");
    const act = async (file: string, label: string) => {
      await page.$eval(`[data-file="${file}"] .more`, (e) => (e as HTMLElement).click());
      await page.waitForSelector(`[data-file="${file}"] .sl-menu`);
      await page.$$eval(`[data-file="${file}"] .sl-menu button`, (b, l) => (b.find((x) => x.textContent === l) as HTMLElement).click(), label);
    };
    await act("i.md", "Feature");
    await page.waitForFunction(() => document.querySelector('[data-testid="slot"]')?.getAttribute("data-file") === "i.md");
    await act("c.md", "Rename");
    await page.$eval('[data-file="c.md"] input', (e) => (e as HTMLInputElement).select());
    await page.type('[data-file="c.md"] input', "Short note");
    await page.keyboard.press("Enter");
    await until(() => readFileSync(join(dir(), "c.md"), "utf8").includes('title: "Short note"'), 5000, "renamed");
    await act("j.md", "Clear");
    await page.click('[data-file="j.md"] .sl-menu .primary');
    await page.waitForFunction(() => !document.querySelector('[data-file="j.md"]'));

    await bridge.get("work").send("p1", "hello");
    await page.waitForFunction(() => !document.querySelector('[data-testid="slot-changed"]'), { timeout: 8000 });
    await page.click('[data-testid="panel-toggle"]');
    await page.waitForFunction(() => !document.querySelector('[data-testid="panel"]'));
    await page.close();
  }, 60_000);

  it("phone: the panel is a right drawer, cards collapsed to titles, opened and closed by buttons", async () => {
    const page = await open(390, 844, true);
    await page.waitForSelector('[data-testid="panel-toggle"]');
    await page.tap('[data-testid="panel-toggle"]');
    await page.waitForSelector('.drawer-wrap.open .drawer.right [data-testid="slot"]');
    await new Promise((r) => setTimeout(r, 350));
    expect((await slots(page))[0]).toBe("i.md");
    expect(await page.$$(".sl-body")).toHaveLength(0);
    await page.tap('[data-file="g.md"] .ch .t');
    await page.waitForSelector('[data-file="g.md"] .sl-lights');
    await page.tap('[data-file="h.md"] .ch .t');
    await page.screenshot({ path: `${OUT}/phone.png` });
    const box = await page.$eval(".drawer.right", (e) => { const r = e.getBoundingClientRect(); return { right: r.right, wide: document.documentElement.scrollWidth }; });
    expect(Math.round(box.right)).toBe(390);
    expect(box.wide).toBe(390);
    await page.tap('[data-testid="panel-close"]');
    await page.waitForFunction(() => !document.querySelector(".drawer-wrap.open"));
    await page.close();
  }, 40_000);

  it("promotes from the project menu, then draws the spec: strip, sections, ticks, decisions, source", async () => {
    const page = await open(1440, 1000);
    const row = '[data-testid="project-Tidal Terminal"]';
    await page.click(`${row} .menu > .ib`);
    await page.waitForSelector(`${row} .menu-list button`);
    await page.$$eval(`${row} .menu-list button`, (b) => (b.find((e) => e.textContent === "Promote…") as HTMLElement).click());
    await page.waitForSelector(".carry input");
    expect(await page.$('[data-testid="promote-category"]')).toBeNull();
    const offered = () => page.$$eval('[data-testid="promote-category"] option:not([disabled])', (o) => o.map((e) => e.textContent));
    await page.click('[data-testid="promote-Existing"]');
    expect(await offered()).toEqual(["Patch", "Refinement", "Feature", "Extensive Build"]);
    await page.click('[data-testid="promote-New"]');
    expect(await offered()).toEqual(["Prototype", "Tool", "Platform"]);
    await page.select('[data-testid="promote-category"]', "Platform");
    await page.screenshot({ path: `${OUT}/promote.png` });
    await page.click('[data-testid="promote-go"]');
    await page.waitForSelector('[data-testid="spec"]');
    const file = join(store.root, "Tidal Terminal", "spec.md");
    expect(readFileSync(file, "utf8")).toContain("## Carried from panel");
    expect(await page.$eval('[data-testid="roadmap"]', (e) => e.textContent)).toMatch(/no roadmap/);
    writeFileSync(file, SPEC);
    panel.agentCommit("alleniak", ["Tidal Terminal/spec.md"]);
    await page.waitForFunction(() => document.querySelector('[aria-current="step"]')?.textContent?.includes("Panel"));
    await page.$$eval('[data-testid="section"] > button', (b) => (b.find((x) => x.textContent?.includes("Checks")) as HTMLElement).click());
    await page.waitForSelector(".doc [role=checkbox]");
    await page.$$eval(".doc [role=checkbox]", (b) => (b[1] as HTMLElement).click());
    await until(() => readFileSync(file, "utf8").includes("- [x] Draw it"), 5000, "ticked");
    await page.$eval('[data-testid="decisions"] dd .link', (e) => (e as HTMLElement).click());
    await page.waitForSelector('[data-anchor="q1"]');
    await new Promise((r) => setTimeout(r, 400));
    await page.screenshot({ path: `${OUT}/spec-laptop.png` });
    await page.$eval(".docid .link", (e) => (e as HTMLElement).click());
    expect(await page.$eval(".src", (e) => e.textContent)).toContain("## Roadmap");
    await page.close();
    const phone = await open(390, 844, true);
    await phone.click('[data-testid="panel-toggle"]');
    await phone.waitForSelector('[data-testid="spec"]');
    await new Promise((r) => setTimeout(r, 400));
    await phone.screenshot({ path: `${OUT}/spec-phone.png` });
    await phone.close();
  });

  it("standing chat: the agent card heads its own panel, with no project tabs or files", async () => {
    const page = await open(1440, 1000);
    await page.evaluate(() => localStorage.setItem("tidal.agent", "alleniak"));
    await page.reload({ waitUntil: "networkidle0" });
    const own = join(store.root, "_standing", "alleniak", "panel");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "next.md"), "---\ntitle: Next steps\nkind: checklist\n---\n- [ ] Read the brief\n");
    panel.agentCommit("alleniak", ["_standing/alleniak/panel/next.md"]);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="slot"]').length === 1);
    expect(await page.$eval('[data-testid="panel"]', (e) => e.getAttribute("aria-label"))).toBe("alleniak panel");
    expect(await page.$eval('[data-testid="agent-projects"]', (e) => e.textContent)).toBe("Tidal Terminaldirect");
    expect(await page.$$(".pn-tabs, [data-testid=shelf]")).toHaveLength(0);
    await page.$eval('[data-testid="slot"] [role=checkbox]', (b) => (b as HTMLElement).click());
    await until(() => readFileSync(join(own, "next.md"), "utf8").includes("- [x] Read"), 5000, "ticked");
    await page.screenshot({ path: `${OUT}/standing.png` });
    await page.close();
    const phone = await open(390, 844, true);
    await phone.evaluate(() => localStorage.setItem("tidal.agent", "alleniak"));
    await phone.reload({ waitUntil: "networkidle0" });
    await phone.click('[data-testid="panel-toggle"]');
    await phone.waitForSelector('[data-testid="agent-projects"]');
    await new Promise((r) => setTimeout(r, 400));
    await phone.screenshot({ path: `${OUT}/standing-phone.png` });
    await phone.close();
  });

  it("text editor and history: edit, a change underneath, save over it, restore the first version", async () => {
    const page = await open(1440, 1000);
    const file = join(store.root, "Tidal Terminal", "log.txt");
    writeFileSync(file, "First line.\n");
    store.commitAll("Obsidian", { name: "Obsidian", email: "o@localhost" });
    panel.agentCommit("alleniak", ["Tidal Terminal/log.txt"]);
    await page.click('[data-testid="tab-files"]');
    const press = (id: string, text = "") => page.waitForFunction((i, t) => {
      const el = [...document.querySelectorAll<HTMLButtonElement>(`[data-testid="${i}"]`)].find((e) => (e.textContent ?? "").includes(t) && !e.disabled);
      el?.click();
      return !!el;
    }, {}, id, text);
    await press("file", "log.txt");
    await press("file-edit");
    await page.waitForSelector('[data-testid="file-text"]');
    expect(await page.$eval('[data-testid="file-save"]', (e) => (e as HTMLButtonElement).disabled)).toBe(true);
    await page.type('[data-testid="file-text"]', "Mine. ");
    // Leaving keeps the text; the file changes meanwhile.
    await press("viewer-back");
    writeFileSync(file, "Theirs.\n");
    await press("file", "log.txt");
    expect(await page.$eval('[data-testid="file-text"]', (e) => (e as HTMLTextAreaElement).value)).toContain("Mine. ");
    await press("file-save");
    await page.waitForSelector('[data-testid="file-changed"]');
    expect(readFileSync(file, "utf8")).toBe("Theirs.\n");
    await page.screenshot({ path: `${OUT}/editor.png` });
    await press("file-save", "Save over it");
    await until(() => readFileSync(file, "utf8").includes("Mine. "), 5000, "saved");
    await press("file-history");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="version"]').length === 3);
    await page.screenshot({ path: `${OUT}/history.png` });
    await page.$$eval('[data-testid="version"]', (v) => (v[2] as HTMLElement).click());
    await page.waitForFunction(() => document.querySelector(".viewer .reading")?.textContent?.includes("First line."));
    await page.screenshot({ path: `${OUT}/version.png` });
    await press("restore");
    await until(() => readFileSync(file, "utf8") === "First line.\n", 5000, "restored");
    await page.waitForFunction(() => document.querySelector(".viewer .reading")?.textContent === "First line.\n");
    await page.close();
  });

  it("deleted files: listed, shown, restored", async () => {
    const page = await open(1440, 1000);
    const file = join(store.root, "Tidal Terminal", "gone.txt");
    writeFileSync(file, "Still here.\n");
    store.commitAll("Obsidian", { name: "Obsidian", email: "o@localhost" });
    rmSync(file);
    store.commitAll("Obsidian", { name: "Obsidian", email: "o@localhost" });
    await page.click('[data-testid="tab-files"]');
    await page.waitForSelector('[data-testid="deleted-files"]');
    await page.click('[data-testid="deleted-files"]');
    const row = await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="deleted-file"]')].find((e) => e.textContent?.includes("gone.txt")));
    await page.screenshot({ path: `${OUT}/deleted.png` });
    await row.asElement()!.evaluate((e) => (e as unknown as HTMLElement).click());
    await page.waitForFunction(() => document.querySelector(".viewer .reading")?.textContent === "Still here.\n");
    await page.screenshot({ path: `${OUT}/deleted-view.png` });
    await page.click('[data-testid="restore"]');
    await until(() => existsSync(file) && readFileSync(file, "utf8") === "Still here.\n", 5000, "restored");
    await page.waitForSelector('[data-testid="file-edit"]');
    await page.click('[data-testid="viewer-back"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="deleted"]')?.textContent?.includes("Loading") === false && !document.body.textContent?.includes("gone.txt"));
    await page.close();
  });

  it("files: save from chat, shelf, tiles, feed, viewer; a page in the folder stays text", async () => {
    const page = await open(1440, 1000);
    const root = join(store.root, "Tidal Terminal");
    await page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      await fetch("/api/identities/work/chats/p1/files?name=wave.png", { method: "POST", headers: { "content-type": "image/png" }, body: bytes });
    }, PNG);
    await page.waitForSelector('[data-testid="save-to-project"]');
    await page.click('[data-testid="save-to-project"]');
    await page.waitForSelector('[data-testid="saved"]');
    expect(readFileSync(join(root, "attachments", "wave.png")).toString("base64")).toBe(PNG);
    mkdirSync(join(root, "notes"), { recursive: true });
    writeFileSync(join(root, "notes", "fence.txt"), "Post holes: 24 in.");
    writeFileSync(join(root, "notes", "page.html"), "<h1>hi</h1><script>window.bad = 1</script>");
    panel.agentCommit("alleniak", ["Tidal Terminal/notes/fence.txt"]);
    await page.waitForFunction(() => /2/.test(document.querySelector('[data-testid="shelf"]')?.textContent ?? "") || document.querySelectorAll('[data-testid="shelf"] span[title]').length === 2);
    await page.click('[data-testid="shelf"]');
    await page.waitForSelector('[data-testid="files"] .tiles img');
    await page.waitForFunction(() => (document.querySelector('[data-testid="files"] .tiles img') as HTMLImageElement).naturalWidth > 0);
    await new Promise((r) => setTimeout(r, 300));
    await page.screenshot({ path: `${OUT}/files-laptop.png` });
    const view = async (name: string) => {
      await page.$$eval('[data-testid="file"]', (b, n) => (b.find((x) => x.querySelector("span")?.textContent === n) as HTMLElement).click(), name);
      await page.waitForSelector('[data-testid="viewer"]');
    };
    await view("fence.txt");
    await page.waitForFunction(() => document.querySelector(".reading")?.textContent === "Post holes: 24 in.");
    await page.click('[data-testid="viewer-back"]');
    await view("page.html");
    await page.waitForFunction(() => document.querySelector(".viewer pre")?.textContent?.includes("<h1>hi</h1>"));
    expect(await page.evaluate(() => (window as unknown as { bad?: number }).bad)).toBeUndefined();
    await page.click('[data-testid="viewer-back"]');
    await view("spec.md");
    await page.waitForSelector(".viewer .doc table");
    await page.screenshot({ path: `${OUT}/viewer-laptop.png` });
    await page.close();
    const phone = await open(390, 844, true);
    await phone.click('[data-testid="panel-toggle"]');
    await phone.waitForSelector('[data-testid="tab-files"]'); await new Promise((r) => setTimeout(r, 400)); // the drawer slides in
    await phone.click('[data-testid="tab-files"]');
    await phone.waitForSelector('[data-testid="files"] .fl-head .link');
    await phone.click('[data-testid="files"] .fl-head .link');
    await phone.waitForSelector('[data-testid="feed"] img');
    await new Promise((r) => setTimeout(r, 400));
    await phone.screenshot({ path: `${OUT}/files-phone.png` });
    await phone.close();
  });

  it("0.5.1: an update is listed under its project, not as a project of its own", async () => {
    store.create("Repairs", { parent: "Tidal Terminal" });
    switches.set("Repairs", "alleniak", "direct");
    const page = await open(1440, 1000);
    await page.evaluate(() => localStorage.setItem("tidal.agent", "alleniak"));
    await page.reload({ waitUntil: "networkidle0" });
    await page.waitForSelector('[data-testid="agent-projects"] li.update');
    const rows = await page.$$eval('[data-testid="agent-projects"] li', (els) => els.map((e) => ({ text: e.querySelector("span")!.textContent, update: e.classList.contains("update") })));
    expect(rows).toEqual([{ text: "Tidal Terminal", update: false }, { text: "↳ Repairs update", update: true }]);
    await page.screenshot({ path: `${OUT}/standing-update.png` });
    await page.close();
  });

  for (const [name, w, h] of [["phone", 390, 844], ["tablet", 820, 1180]] as const) {
    it(`0.5.1: ${name}: standing chat: the slot limit goes past five by touch, and down no further than the slots in use`, async () => {
      const own = join(store.root, "_standing", "alleniak", "panel");
      for (const n of ["one", "two", "three"]) writeFileSync(join(own, `${n}.md`), `---\ntitle: ${n}\nkind: text\n---\n${n}\n`);
      panel.agentCommit("alleniak", ["one", "two", "three"].map((n) => `_standing/alleniak/panel/${n}.md`));
      const page = await open(w, h, true);
      await page.evaluate(() => localStorage.setItem("tidal.agent", "alleniak"));
      await page.reload({ waitUntil: "networkidle0" });
      await page.tap('[data-testid="panel-toggle"]');
      await page.waitForSelector('.drawer-wrap.open [data-testid="slot-fewer"]');
      await new Promise((r) => setTimeout(r, 400));
      const limit = () => page.$eval(".pn-foot .muted", (e) => e.textContent!.match(/(\d+) of (\d+)/)!.slice(1).map(Number));
      const [shown, start] = await limit();
      const target = Math.max(1, shown);
      const goes = (n: number) => page.waitForFunction((x) => document.querySelector(".pn-foot .muted")?.textContent?.includes(`of ${x} slots`), { timeout: 5000 }, n);
      for (let n = start - 1; n >= target; n--) { await page.tap('[data-testid="slot-fewer"]'); await goes(n); }
      expect((await limit())[1]).toBe(target);
      expect(await page.$eval('[data-testid="slot-fewer"]', (e) => (e as HTMLButtonElement).disabled)).toBe(true);
      for (let n = target + 1; n <= 7; n++) { await page.tap('[data-testid="slot-more"]'); await goes(n); }
      await page.reload({ waitUntil: "networkidle0" });
      await page.tap('[data-testid="panel-toggle"]');
      await page.waitForSelector('.drawer-wrap.open [data-testid="slot-fewer"]');
      expect((await limit())[1]).toBe(7);
      await page.close();
    }, 40_000);
  }
});

const SPEC = ["---", "version: 0.5.0", "---", "# Tidal Terminal", "", "> [!abstract] Details", "> | | |", "> |---|---|", "> | **Status** | Building |", "> | **Lead** | alleniak |", "",
  "## 1 · Overview", "", "One page for **every** agent.", "", "## 2 · Questions", "", "Which panel first? ^q1", "", "## 3 · Decisions", "", "| # | Decision | Source | Date |", "|---|---|---|---|", "| D1 | Standard panel first | [[#^q1\\|Q1]] | 2026-12-21 |", "",
  "## Roadmap", "", "- [x] Shell", "- [ ] Panel", "- [ ] Files", "", "## 4 · Checks", "", "- [x] Parse it", "- [ ] Draw it", "", "| Part | State |", "|---|---|", "| Strip | done |", ""].join("\n");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
