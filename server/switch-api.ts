import type { Mirrors, QueueItem } from "./mirrors.ts";
import type { FastifyInstance } from "fastify";
import { ChatError, type ChatStore } from "./chats.ts";
import { GuestError, type GuestStore } from "./guests.ts";
import { registerPanelRoutes } from "./panel-api.ts";
import type { PanelStore } from "./panel.ts";
import { ProjectError, type ProjectStore } from "./projects.ts";
import { specLabel } from "./spec-doc.ts";
import type { MountSetup, MountView } from "./setup.ts";
import type { StatusSource } from "./standing.ts";
import { isState, SwitchError, type Switch, type SwitchStore } from "./switches.ts";

/** What the header routes need (0.4.0 P2 B6). `setup` is absent when mirrors are off: "+" then only records the switch. */
export interface SwitchDeps {
  store: ProjectStore;
  switches: SwitchStore;
  setup?: MountSetup;
  /** Chats an agent owns in a project, for the Off/remove confirmation (D11). P3 supplies chats; until then none. */
  ownedChats?: (project: string, agent: string) => string[];
  /** 0.4.0 P3: project chats, order and project actions. Absent = sidebar shows projects only. */
  chats?: ChatStore;
  /** 0.4.0 P4: guest channels and tag calls. */
  guests?: GuestStore;
  /** 0.4.0 P5: the approval queue and conflicts. */
  mirrors?: Mirrors;
  /** 0.5.0: project panels. */
  panel?: PanelStore;
}

export interface HeaderSwitch extends Switch { mount: MountView; working: boolean }
export interface HeaderProject { name: string; path: string; parent: string | null; /** 0.5.0: set once promoted, e.g. "Spec · Patch". */ profile?: string; switches: HeaderSwitch[] }

/** D11 frozen-chat flag for P3: an agent's chats in a project freeze while it is Off there or out of the header. */
export function chatsFrozen(switches: SwitchStore, project: string, agent: string): boolean {
  const s = switches.state(project, agent);
  return s === null || s === "off";
}

export function registerSwitchRoutes(app: FastifyInstance, deps: SwitchDeps, status: StatusSource, agents: () => string[], changed: () => void): void {
  const { store, switches, setup } = deps;
  const chats = deps.chats;
  const owned = deps.ownedChats ?? (chats ? (p: string, a: string) => chats.owned(p, a) : () => []);
  chats?.on("change", changed);
  const guests = deps.guests;
  if (guests) {
    guests.on("change", changed);
    const resync = () => void guests.sync().catch((err) => guests.emit("error", err));
    switches.on("change", resync);
    chats?.on("change", resync);
  }
  switches.on("change", changed);
  setup?.on("change", changed);

  const view = (): HeaderProject[] => store.list().map((p) => ({
    name: p.name,
    path: p.path,
    parent: p.parent ?? null,
    ...(deps.panel?.category(p.name) ? { profile: specLabel(deps.panel.category(p.name)!) } : {}),
    switches: switches.list(p.name).map((s) => ({ ...s, mount: setup?.view(s.agent) ?? "ready", working: status.working(s.agent) })),
  }));
  const fail = (err: unknown) => {
    if (err instanceof SwitchError || err instanceof ChatError || err instanceof ProjectError || err instanceof GuestError) return Object.assign(new Error(err.message), { statusCode: 400 });
    return err;
  };
  const run = async <T>(fn: () => T | Promise<T>) => {
    try { await fn(); return { projects: view() }; } catch (err) { throw fail(err); }
  };

  app.get("/api/projects", async () => ({ projects: view(), agents: agents() }));
  if (chats) registerChatRoutes(app, chats, fail);
  if (chats && guests) registerGuestRoutes(app, chats, guests, fail);
  if (deps.panel) registerPanelRoutes(app, deps.panel, changed);
  if (deps.mirrors) registerApprovalRoutes(app, deps.mirrors, changed);
  /** D8: a new project or update, at the end of the order. 1.0.0 item 18: made with its first agent and that agent's chat, or not at all. */
  app.post<{ Body: { name?: unknown; parent?: unknown; agent?: unknown } }>("/api/projects", async (req) => {
    const agent = typeof req.body?.agent === "string" ? req.body.agent : "";
    let chat: string | undefined;
    const made = await run(async () => {
      if (agent && !agents().includes(agent)) throw new SwitchError(`unknown agent "${agent}"`);
      const { name, parent } = create(req.body);
      if (!agent || !chats) return;
      try {
        if (switches.state(name, agent) === null) switches.add(name, agent);
        await setup?.ensure(agent).catch((err) => setup.onError?.(err));
        chat = (await chats.create(name, agent, parent ? name.slice(0, 80) : "Main")).id;
      } catch (err) {
        await chats.deleteProject(name, name).catch((e) => console.warn("projects: a half-made project was not removed:", e instanceof Error ? e.message : e));
        throw err;
      }
    });
    return chat && chats ? { ...made, chat, sidebar: await sidebarOf(chats) } : made;
  });
  const create = (body: { name?: unknown; parent?: unknown } | undefined) => {
    const parent = typeof body?.parent === "string" && body.parent ? store.list().find((p) => p.name === body.parent && !p.parent) : undefined;
    if (body?.parent && !parent) throw new ProjectError("an update goes under a top-level project");
    const made = store.create(typeof body?.name === "string" ? body.name : "", { parent: parent?.path });
    deps.panel?.forget(made.name);
    changed(); // every open page, this one's sidebar order included
    return { name: made.name, parent: parent?.name };
  };

  /** What a confirmation must name before Off or remove (D11, D14): owned chats and, for removal, child projects left. */
  app.get<{ Params: { project: string; agent: string } }>("/api/projects/:project/switches/:agent/impact", async (req) => {
    const { project, agent } = req.params;
    const children = store.list().filter((c) => c.parent === project && switches.state(c.name, agent) !== null).map((c) => c.name);
    return { chats: [project, ...children].flatMap((p) => owned(p, agent)), children };
  });

  /** "+" (D12, D13). Pressed again on an agent still setting up: 409 with the restart choice. */
  app.post<{ Params: { project: string }; Body: { agent?: unknown } }>("/api/projects/:project/switches", async (req, reply) => {
    const agent = String(req.body?.agent ?? "");
    if (!agents().includes(agent)) return reply.code(400).send({ error: `unknown agent "${agent}"` });
    if (setup?.settingUp(agent) && switches.state(req.params.project, agent) !== null) {
      await setup.ensure(agent).catch((err) => setup.onError?.(err)); // moves on if NanoClaw approved meanwhile, restarts if idle
      if (!setup.settingUp(agent)) return { projects: view() };
      return reply.code(409).send({ error: `${agent} is setting up`, choice: setup.state(agent) === "restart" ? "restart" : "waiting" });
    }
    return run(async () => {
      if (switches.state(req.params.project, agent) === null) switches.add(req.params.project, agent);
      // A failure is not an error here: it is tried again, and the agent's box shows how it stands (0.5.1).
      await setup?.ensure(agent).catch((err) => setup.onError?.(err));
    });
  });

  app.put<{ Params: { project: string; agent: string }; Body: { state?: unknown } }>("/api/projects/:project/switches/:agent", async (req, reply) => {
    if (!isState(req.body?.state)) return reply.code(400).send({ error: "state must be direct, approval, readonly or off" });
    const state = req.body.state;
    return run(() => switches.set(req.params.project, req.params.agent, state));
  });

  app.post<{ Params: { project: string; agent: string } }>("/api/projects/:project/switches/:agent/revert", async (req) => run(() => switches.revert(req.params.project, req.params.agent)));

  app.delete<{ Params: { project: string; agent: string } }>("/api/projects/:project/switches/:agent", async (req) => run(() => switches.remove(req.params.project, req.params.agent)));

  /** "Try now" on "Failed to connect" (0.5.1). */
  app.post<{ Params: { agent: string } }>("/api/agents/:agent/connect", async (req, reply) => {
    if (!setup) return reply.code(404).send({ error: "mirrors are off" });
    return run(() => setup.retry(req.params.agent));
  });

  /** "Restart now" (D13). */
  app.post<{ Params: { agent: string } }>("/api/agents/:agent/restart-now", async (req, reply) => {
    if (!setup) return reply.code(404).send({ error: "mirrors are off" });
    return run(() => setup.restartNow(req.params.agent).catch((e: Error) => { throw new SwitchError(e.message); }));
  });
}

async function sidebarOf(chats: ChatStore) {
  const last = await chats.lastMessages();
  const list = chats.list();
  const mains = new Set([...new Set(list.map((c) => c.project))].map((p) => chats.mainOf(p)));
  return {
    order: chats.order(),
    archivedProjects: chats.archivedProjects(),
    chats: list.map((c) => ({ ...c, main: mains.has(c.id), frozen: chats.frozen(c), lastMessageAt: last.get(c.id) ?? c.createdAt })),
    seen: Object.fromEntries(chats.seen()),
  };
}

/** 0.4.0 P3: the sidebar's data and actions (D1–D8). Every action answers with the fresh sidebar. */
function registerChatRoutes(app: FastifyInstance, chats: ChatStore, fail: (err: unknown) => unknown): void {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const sidebar = () => sidebarOf(chats);
  const act = async (fn: () => unknown) => {
    try { await fn(); } catch (err) { throw fail(err); }
    return sidebar();
  };

  app.get("/api/sidebar", async () => sidebar());
  app.post<{ Params: { id: string }; Body: { at?: unknown } }>("/api/chats/:id/seen", async (req) => act(() => chats.markSeen(req.params.id, req.body?.at)));
  app.put<{ Body: { order?: unknown } }>("/api/sidebar/order", async (req) => act(() => chats.setOrder(req.body?.order)));
  app.post<{ Body: { project?: unknown; owner?: unknown; name?: unknown } }>("/api/chats", async (req) =>
    act(() => chats.create(str(req.body?.project), str(req.body?.owner), str(req.body?.name))));
  app.post<{ Params: { id: string } }>("/api/chats/:id/archive", async (req) => act(() => chats.archive(req.params.id)));
  app.post<{ Params: { id: string } }>("/api/chats/:id/unarchive", async (req) => act(() => chats.unarchive(req.params.id)));
  app.put<{ Params: { id: string }; Body: { name?: unknown } }>("/api/chats/:id", async (req) => act(() => chats.rename(req.params.id, str(req.body?.name))));
  app.delete<{ Params: { id: string }; Body: { confirm?: unknown } }>("/api/chats/:id", async (req) => act(() => chats.remove(req.params.id, str(req.body?.confirm))));
  app.get<{ Params: { project: string } }>("/api/projects/:project/delete-impact", async (req) => {
    try { return chats.deleteImpact(req.params.project); } catch (err) { throw fail(err); }
  });
  app.post<{ Params: { project: string } }>("/api/projects/:project/archive", async (req) => act(() => chats.archiveProject(req.params.project)));
  app.post<{ Params: { project: string } }>("/api/projects/:project/unarchive", async (req) => act(() => chats.unarchiveProject(req.params.project)));
  app.put<{ Params: { project: string }; Body: { name?: unknown } }>("/api/projects/:project/name", async (req) => act(() => chats.renameProject(req.params.project, str(req.body?.name))));
  app.delete<{ Params: { project: string }; Body: { confirm?: unknown } }>("/api/projects/:project", async (req) =>
    act(() => chats.deleteProject(req.params.project, str(req.body?.confirm))));
}

/** 0.4.0 P4: a chat's guest calls and the tag actions (5.2–5.5). */
function registerGuestRoutes(app: FastifyInstance, chats: ChatStore, guests: GuestStore, fail: (err: unknown) => unknown): void {
  const view = (id: string) => ({ calls: guests.calls(id), eligible: guests.eligible(chats.get(id)) });
  app.get<{ Params: { id: string } }>("/api/chats/:id/guests", async (req) => {
    try { return view(req.params.id); } catch (err) { throw fail(err); }
  });
  for (const action of ["approve", "decline", "context"] as const) {
    app.post<{ Params: { call: string } }>(`/api/guests/:call/${action}`, async (req) => {
      const id = Number(req.params.call);
      try {
        const call = guests.calls().find((c) => c.id === id);
        if (!call) throw new GuestError(`no guest call ${req.params.call}`);
        await (action === "approve" ? guests.approve(id) : action === "decline" ? guests.decline(id) : guests.provideContext(id));
        return view(call.chat);
      } catch (err) { throw fail(err); }
    });
  }
}

/** 0.4.0 P5: the global Approvals tab (D2), approve/reject (D1, D3), approve-all (D6) and the conflict screen (D7, B4). */
function registerApprovalRoutes(app: FastifyInstance, mirrors: Mirrors, changed: () => void): void {
  const prevQueue = mirrors.onQueue, prevCommit = mirrors.onCommit;
  mirrors.onQueue = (i) => { prevQueue?.(i); changed(); };
  mirrors.onCommit = (a, f) => { prevCommit?.(a, f); changed(); };
  // D4: conflicts sort to the top; then oldest first.
  const open = (): QueueItem[] => mirrors.items().filter((i) => i.status === "open").sort((a, b) => (a.kind === b.kind ? a.id - b.id : a.kind === "conflict" ? -1 : 1));
  const act = (fn: () => unknown) => {
    try { fn(); changed(); return { items: open() }; } catch (err) { throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { statusCode: 400 }); }
  };
  const paths = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  app.get("/api/approvals", async () => ({ items: open() }));
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/approvals/:id/file", async (req) => {
    try { return mirrors.merge(Number(req.params.id), String(req.query.path ?? "")); }
    catch (err) { throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { statusCode: 400 }); }
  });
  app.post<{ Params: { id: string }; Body: { paths?: unknown; reason?: unknown } }>("/api/approvals/:id/approve", async (req) =>
    act(() => mirrors.approve(Number(req.params.id), paths(req.body?.paths))));
  app.post<{ Params: { id: string }; Body: { reason?: unknown } }>("/api/approvals/:id/reject", async (req) =>
    act(() => mirrors.reject(Number(req.params.id), text(req.body?.reason))));
  // 1.0.0: `keep` names a version to take as it is (its exact bytes, or its absence); `content` is text he put together.
  app.post<{ Params: { id: string }; Body: { path?: unknown; content?: unknown; keep?: unknown; seen?: unknown } }>("/api/approvals/:id/resolve", async (req) =>
    act(() => {
      const { content, keep, seen } = req.body ?? {};
      const id = Number(req.params.id), path = String(req.body?.path ?? "");
      if (typeof content !== "string" && !(keep === "mine" || keep === "theirs" || keep === "base")) throw new Error("Decide each spot first.");
      mirrors.resolve(id, path, typeof content === "string" ? Buffer.from(content) : mirrors.version(id, path, keep as "mine"), seen === null || typeof seen === "string" ? seen : undefined);
    }));
  app.post<{ Body: { agent?: unknown; project?: unknown } }>("/api/approvals/approve-all", async (req) =>
    act(() => {
      for (const i of open()) if (i.kind === "approval" && i.agent === req.body?.agent && (!req.body?.project || i.project === req.body.project)) mirrors.approve(i.id);
    }));
}
