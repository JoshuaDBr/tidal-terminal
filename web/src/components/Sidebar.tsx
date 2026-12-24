import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, type AgentView, type HeaderProject, type SidebarChat, type SidebarData, type ApprovalItem } from "../lib/api.ts";
import { statusLabel } from "../lib/glyphs.ts";
import { Glyph } from "./Glyph.tsx";
import { AlertTriangle } from "./AlertTriangle.tsx";
import { ProjectHeader } from "./ProjectHeader.tsx";
import { Promote } from "./Promote.tsx";


type Dialog =
  | { kind: "new-chat"; project: string }
  | { kind: "new-project" }
  | { kind: "rename-project"; project: string }
  | { kind: "delete-project"; project: string; updates: string[]; chats: string[] }
  | { kind: "rename-chat"; chat: SidebarChat }
  | { kind: "delete-chat"; chat: SidebarChat }
  | { kind: "switches"; project: string }
  | { kind: "promote"; project: string };

/**
 * 0.4.0 P3 sidebar (mockup 1): standing chats, then projects in Mainiak's drag order (D3). A project row folds; inside
 * it, its chats by latest message, then its updates with theirs. Unread dots and the waiting mark roll up on a folded
 * row (D7). ⚙ opens the project's switch header (P2 D25 = A); the footer panel is retired.
 */
export function Sidebar({ agents, current, onSelect, projects, allAgents, data, onData, onProjects, onError, foot, standing = true, approvals = [], onApprovals }: {
  agents: AgentView[]; current: string | null; onSelect: (id: string) => void;
  projects: HeaderProject[]; allAgents: string[]; data: SidebarData | null; onData: (d: SidebarData) => void;
  onProjects: (p: HeaderProject[]) => void; onError: (m: string) => void; foot: ReactNode; standing?: boolean; approvals?: ApprovalItem[]; onApprovals?: (project: string) => void;
}) {
  const [folded, setFolded] = useState<Record<string, boolean>>(() => { try { return JSON.parse(localStorage.getItem("tidal.folded") ?? "{}"); } catch { return {}; } });
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  // 0.5.1: opening a chat takes seconds. The dialog closes at once, a row says so, and a failure shows as an error.
  const [making, setMaking] = useState<Array<{ key: number; project: string | null; name: string }>>([]);
  const make = (project: string | null, name: string, fn: () => Promise<SidebarData | { projects: HeaderProject[] }>) => {
    const key = Date.now();
    setMaking((m) => [...m, { key, project, name }]);
    void run(fn).finally(() => setMaking((m) => m.filter((x) => x.key !== key)));
  };
  const makingRows = (project: string | null) => making.filter((m) => m.project === project).map((m) => <div key={m.key} className="making muted" role="status" data-testid="making">{m.name} · creating…</div>);
  // Archive and unarchive show at once and fall back if the server refuses.
  const [flips, setFlips] = useState<Record<string, boolean>>({});
  const flip = (key: string, archived: boolean, fn: () => Promise<SidebarData>) => {
    setFlips((f) => ({ ...f, [key]: archived }));
    void run(fn).finally(() => setFlips(({ [key]: _done, ...rest }) => rest));
  };
  // P3 6B: seen is kept on the server, the same on every device.
  const seen = data?.seen ?? {};
  const run = async (fn: () => Promise<SidebarData | { projects: HeaderProject[] }>) => {
    try { const r = await fn(); if ("order" in r) onData(r); else onProjects(r.projects); return true; } catch (e) { onError((e as Error).message); return false; }
  };
  const fold = (p: string) => setFolded((f) => { const n = { ...f, [p]: !f[p] }; localStorage.setItem("tidal.folded", JSON.stringify(n)); return n; });
  const agentOf = (id: string) => agents.find((a) => a.id === id);

  const chatsOf = (p: string, archived = false) => (data?.chats ?? []).filter((c) => c.project === p && (flips[`c:${c.id}`] ?? c.archived) === archived).sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  const unread = (c: SidebarChat) => c.id !== current?.slice(3) && c.lastMessageAt > (seen[c.id] ?? c.createdAt);
  const waiting = (c: SidebarChat) => agentOf(c.owner)?.light === "waiting";
  const updatesOf = (p: string) => projects.filter((x) => x.parent === p);
  const family = (p: string) => [p, ...updatesOf(p).map((u) => u.name)];
  const rollup = (p: string) => {
    const all = family(p).flatMap((n) => chatsOf(n));
    return { unread: all.some(unread), waiting: all.some(waiting) };
  };
  const archived = new Set((data?.archivedProjects ?? []).filter((p) => flips[`p:${p}`] !== false));
  for (const [k, v] of Object.entries(flips)) if (v && k.startsWith("p:")) archived.add(k.slice(2));
  const back = (data?.archivedProjects ?? []).filter((p) => flips[`p:${p}`] === false && !data?.order.includes(p));
  const order = (data ? [...data.order, ...back] : projects.filter((p) => !p.parent).map((p) => p.name)).filter((n) => !archived.has(n));

  const drop = (target: string) => {
    if (!dragging || dragging === target) return;
    const next = order.filter((n) => n !== dragging);
    next.splice(next.indexOf(target), 0, dragging);
    setDragging(null);
    void run(() => api.setSidebarOrder(next));
  };
  // Touch has no reliable HTML5 drag (Android long-press opens the browser menu): Move up / Move down in the ⋯ menu.
  const move = (p: string, by: -1 | 1) => {
    const i = order.indexOf(p);
    const j = i + by;
    if (i < 0 || j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    void run(() => api.setSidebarOrder(next));
  };

  const chatRow = (c: SidebarChat) => (
    <div key={c.id} className={`c pc${current === `pc:${c.id}` ? " on" : ""}${c.frozen ? " frozen" : ""}`} data-testid={`chat-${c.name}`}>
      <button className="nm" onClick={() => onSelect(`pc:${c.id}`)}>
        {unread(c) && <i className="dot" aria-label="unread" />}{waiting(c) && <i className="wait" aria-label="waiting">…</i>}
        <span className="pc-name">{c.name}</span><small>{c.owner}{c.frozen ? " · frozen" : ""}</small>
      </button>
      <Menu items={c.archived
        ? [["Unarchive", () => flip(`c:${c.id}`, false, () => api.chatAction(c.id, "unarchive"))], ["Delete…", () => setDialog({ kind: "delete-chat", chat: c })]]
        : [["Rename…", () => setDialog({ kind: "rename-chat", chat: c })], ["Archive", () => flip(`c:${c.id}`, true, () => api.chatAction(c.id, "archive"))], ["Delete…", () => setDialog({ kind: "delete-chat", chat: c })]]} />
    </div>
  );

  const failedIn = (p: string) => projects.find((x) => x.name === p)?.switches.some((s) => s.mount === "failed" && s.state !== "off") ?? false;
  const projectRow = (p: string, update = false, isArchived = false) => {
    const r = rollup(p);
    const open = !folded[p];
    const profile = projects.find((x) => x.name === p)?.profile;
    return (
      <div key={p} className={`proj${update ? " upd" : ""}`} draggable={!update && !isArchived} onDragStart={(e) => { e.dataTransfer?.setData("text/plain", p); setDragging(p); }} onDragEnd={() => setDragging(null)}
        onContextMenu={(e) => e.preventDefault()}
        onDragOver={(e) => { if (!update && dragging) e.preventDefault(); }} onDrop={() => drop(p)} data-testid={`project-${p}`}>
        <div className="c prow">
          <button className="nm" onClick={() => fold(p)} aria-expanded={open}>
            <span className="caret">{open ? "▾" : "▸"}</span><span className="pc-name">{p}</span>{profile && <span className="tag" title={profile}>{profile.split(" ")[0]}</span>}
            {!open && r.unread && <i className="dot" aria-label="unread" />}{!open && r.waiting && <i className="wait" aria-label="waiting">…</i>}
          </button>
          {!isArchived && <button className="ib gear" title="Agents and access" aria-label={`Switches for ${p}`} onClick={() => setDialog({ kind: "switches", project: p })} data-testid={`gear-${p}`}>⚙{failedIn(p) ? <i className="gear-alert" role="img" aria-label="an agent failed to connect" data-testid={`gear-alert-${p}`}><AlertTriangle size={12} /></i> : approvals.some((i) => i.project === p) && <i className="gear-dot" aria-label="approvals waiting" data-testid={`gear-dot-${p}`} />}</button>}
          <Menu items={isArchived
            ? [["Unarchive", () => flip(`p:${p}`, false, () => api.projectAction(p, "unarchive"))], ["Delete…", () => void askDelete(p)]]
            : [["New chat…", () => setDialog({ kind: "new-chat", project: p })], ["Rename…", () => setDialog({ kind: "rename-project", project: p })],
               ...(projects.find((x) => x.name === p)?.profile ? [] : [["Promote…", () => setDialog({ kind: "promote", project: p })] as [string, () => void]]),
               ...(update ? [] : [
                 ...(order.indexOf(p) > 0 ? [["Move up", () => move(p, -1)] as [string, () => void]] : []),
                 ...(order.indexOf(p) >= 0 && order.indexOf(p) < order.length - 1 ? [["Move down", () => move(p, 1)] as [string, () => void]] : []),
                 ["Archive", () => flip(`p:${p}`, true, () => api.projectAction(p, "archive"))] as [string, () => void]]), ["Delete…", () => void askDelete(p)]]} />
        </div>
        {open && <div className="kids">
          {makingRows(p)}
          {chatsOf(p).map(chatRow)}
          {!update && updatesOf(p).map((u) => projectRow(u.name, true, isArchived))}
          {chatsOf(p, true).length > 0 && <details className="arch"><summary className="muted">Archived chats ({chatsOf(p, true).length})</summary>{chatsOf(p, true).map(chatRow)}</details>}
        </div>}
      </div>
    );
  };

  const askDelete = async (p: string) => {
    try { setDialog({ kind: "delete-project", project: p, ...(await api.deleteImpact(p)) }); } catch (e) { onError((e as Error).message); }
  };

  return (
    <aside className="side">
      {standing && <div className="top"><span className="label">Standing chats</span></div>}
      <div className="tree">
        {standing && agents.map((a) => (
          <button key={a.id} className={`c${a.id === current ? " on" : ""}`} onClick={() => onSelect(a.id)}>
            <span className="nm"><Glyph code={a.glyph} light={a.light} state={a.state} unread={a.unread} size="sm" /># {a.id}</span>
            <span>{statusLabel(a)}</span>
          </button>
        ))}
        <div className="top sub"><span className="label">Projects</span><button className="ib" aria-label="New project" title="New project" onClick={() => setDialog({ kind: "new-project" })} data-testid="new-project">+</button></div>
        {order.map((p) => projectRow(p))}
        {makingRows(null)}
        {archived.size > 0 && <>
          <button className="link muted" onClick={() => setShowArchived((s) => !s)}>Archived projects ({archived.size})</button>
          {showArchived && [...archived].map((p) => projectRow(p, false, true))}
        </>}
      </div>
      <div className="foot">{foot}</div>
      {dialog && <SidebarDialog onError={onError} dialog={dialog} projects={projects} allAgents={allAgents} onClose={() => setDialog(null)} run={run} make={make} onProjects={onProjects} approvals={approvals} onApprovals={onApprovals && ((p: string) => { setDialog(null); onApprovals(p); })} />}
    </aside>
  );
}

function Menu({ items }: { items: Array<[string, () => void]> }) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // 0.4.2: near the bottom of the screen the list opens upward instead of running off it.
  const toggle = () => {
    const r = button.current?.getBoundingClientRect();
    if (r) setUp(window.innerHeight - r.bottom < items.length * 32 + 16 && r.top > window.innerHeight - r.bottom);
    setOpen((o) => !o);
  };
  return (
    <span className="menu">
      <button ref={button} className="ib" aria-label="More" onClick={toggle}>⋯</button>
      {open && <span className={`menu-list${up ? " up" : ""}`} onMouseLeave={() => setOpen(false)} data-testid="menu-list">
        {items.map(([label, fn]) => <button key={label} onClick={() => { setOpen(false); fn(); }}>{label}</button>)}
      </span>}
    </span>
  );
}

/** D2, D4, D8 dialogs: new chat (named here), new project, renames, typed deletes, and the switch header (D25 = A). */
function SidebarDialog({ dialog: d, projects, allAgents, onClose, run, make, onProjects, approvals, onApprovals, onError }: {
  onError: (e: string) => void; dialog: Dialog; projects: HeaderProject[]; allAgents: string[]; onClose: () => void;
  run: (fn: () => Promise<SidebarData | { projects: HeaderProject[] }>) => Promise<boolean>;
  make: (project: string | null, name: string, fn: () => Promise<SidebarData | { projects: HeaderProject[] }>) => void; onProjects: (p: HeaderProject[]) => void; approvals: ApprovalItem[]; onApprovals?: (project: string) => void;
}) {
  const header = "project" in d ? projects.find((p) => p.name === d.project) : undefined;
  const owners = header?.switches.filter((s) => s.state !== "off").map((s) => s.agent) ?? [];
  const [text, setText] = useState(d.kind === "rename-project" ? d.project : d.kind === "rename-chat" ? d.chat.name : "");
  const [owner, setOwner] = useState(owners[0] ?? "");
  const [parent, setParent] = useState("");
  // One request at a time: opening and wiring a chat can take seconds, and a second press made a second chat.
  const [busy, setBusy] = useState(false);
  const go = async (fn: () => Promise<SidebarData | { projects: HeaderProject[] }>) => {
    if (busy) return;
    setBusy(true);
    try { if (await run(fn)) onClose(); } finally { setBusy(false); }
  };
  const start = (project: string | null, fn: () => Promise<SidebarData | { projects: HeaderProject[] }>) => { make(project, text.trim(), fn); onClose(); };
  let body: ReactNode;
  let action: [string, () => void, boolean] | null = null;
  switch (d.kind) {
    case "switches":
      body = header ? <ProjectHeader project={header} parentName={header.parent} agents={allAgents} onProjects={onProjects} approvals={approvals} onApprovals={onApprovals} /> : <p className="muted">No such project.</p>;
      break;
    case "new-chat":
      body = owners.length
        ? <><label>Chat name<input autoFocus value={text} maxLength={80} onChange={(e) => setText(e.target.value)} data-testid="chat-name" /></label>
            <label>Agent<select value={owner} onChange={(e) => setOwner(e.target.value)}>{owners.map((a) => <option key={a}>{a}</option>)}</select></label>
            <p className="muted">The agent gets a short note: the chat, the project, its access and who else is on.</p></>
        : <p className="muted">No agent is switched on for {d.project}. Use ⚙ to add one first.</p>;
      if (owners.length) action = ["Create", () => start(d.project, () => api.newChat(d.project, owner, text)), !text.trim()];
      break;
    case "new-project":
      body = <><label>Name<input autoFocus value={text} onChange={(e) => setText(e.target.value)} data-testid="project-name" /></label>
        <label>Inside<select value={parent} onChange={(e) => setParent(e.target.value)}><option value="">Top level (a project)</option>{projects.filter((p) => !p.parent).map((p) => <option key={p.name} value={p.name}>{p.name} (an update)</option>)}</select></label>
        <p className="muted">It starts with no agents and goes at the end of the list.</p></>;
      action = ["Create", () => start(parent || null, () => api.newProject(text, parent || null)), !text.trim()];
      break;
    case "rename-project":
      body = <label>New name for {d.project}<input autoFocus value={text} onChange={(e) => setText(e.target.value)} /></label>;
      action = ["Rename", () => void go(() => api.renameProject(d.project, text)), !text.trim() || text === d.project];
      break;
    case "rename-chat":
      body = <label>New name<input autoFocus value={text} maxLength={80} onChange={(e) => setText(e.target.value)} /></label>;
      action = ["Rename", () => void go(() => api.renameChat(d.chat.id, text)), !text.trim()];
      break;
    case "delete-project":
      body = <><strong>Delete {d.project}?</strong>
        <p>The folder leaves the repo in one commit{d.updates.length ? `, with its updates: ${d.updates.join(", ")}` : ""}.{d.chats.length ? ` Chats deleted for good: ${d.chats.map((c) => `"${c}"`).join(", ")}.` : ""} Git history keeps the files.</p>
        <label>Type {d.project} to confirm<input autoFocus value={text} onChange={(e) => setText(e.target.value)} data-testid="confirm-text" /></label></>;
      action = ["Delete", () => void go(() => api.deleteProject(d.project, text)), text !== d.project];
      break;
    case "delete-chat":
      body = <><strong>Delete "{d.chat.name}"?</strong><p>The chat and its history are gone for good, on both sides.</p>
        <label>Type {d.chat.name} to confirm<input autoFocus value={text} onChange={(e) => setText(e.target.value)} data-testid="confirm-text" /></label></>;
      action = ["Delete", () => void go(() => api.deleteChat(d.chat.id, text)), text !== d.chat.name];
      break;
  }
  return createPortal(
    <><div className="scrim top" onClick={onClose} /><div className="settings projects-panel" role="dialog" aria-label="Project dialog" data-testid="project-dialog" data-kind={d.kind}>
      {d.kind === "promote" ? <Promote project={d.project} header={header} onClose={onClose} onError={onError} /> : <>{body}
      <div className="ph-actions">
        <button onClick={onClose} data-testid="dialog-close">{action ? "Cancel" : "Done"}</button>
        {action && <button className={action[0] === "Delete" ? "danger" : "primary"} disabled={action[2] || busy} onClick={action[1]} data-testid="dialog-go">{busy ? "Working…" : action[0]}</button>}
      </div></>}
    </div></>,
    document.body,
  );
}
