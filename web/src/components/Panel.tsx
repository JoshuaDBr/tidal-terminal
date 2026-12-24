import { useEffect, useRef, useState } from "react";
import { api, type AgentView, type FileList, type HeaderProject, type PanelView, type SlotView } from "../lib/api.ts";
import { FilesTab, Shelf } from "./Files.tsx";
import { Glyph } from "./Glyph.tsx";
import { Slot } from "./Slot.tsx";
import { statusLabel } from "../lib/glyphs.ts";
import { SpecPanel } from "./SpecPanel.tsx";

export function ago(at: number, now = Date.now()): string {
  const m = Math.floor((now - at) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min`;
  if (m < 60 * 24) return `${Math.floor(m / 60)} h`;
  return `${Math.floor(m / 1440)} d`;
}

/**
 * The project's panel (0.5.0): slots the agents keep, drawn from the files in `panel/`. `rev` changes when the server says so.
 * With `agent` it is a standing chat's panel (PRD D69): the agent card on top, and no files, since there is no project.
 */
export function Panel({ project, agent, projects = [], rev, compact, onError, onClose }: { project: string; agent?: AgentView; projects?: HeaderProject[]; rev: number; compact: boolean; onError: (e: string) => void; onClose: () => void }) {
  const [view, setView] = useState<PanelView | null>(null);
  const [tab, setTab] = useState<"panel" | "files">("panel");
  const [held, setHeld] = useState<{ project: string; list: FileList } | null>(null);
  const latest = useRef(0);
  const run = (p: Promise<PanelView>, quiet = false) => {
    const n = ++latest.current; // an older answer never replaces a newer one
    p.then((v) => { if (n === latest.current) setView(v); }, (e: Error) => { if (!quiet) onError(e.message); });
  };
  useEffect(() => { run(api.panel(project), true); return () => { latest.current++; }; }, [project, rev]);
  useEffect(() => {
    if (agent) return;
    let on = true;
    api.files(project).then((list) => { if (on) setHeld({ project, list }); }, (e: Error) => { if (on && tab === "files") onError(e.message); });
    return () => { on = false; };
  }, [project, rev, tab]);
  const list = held?.project === project ? held.list : null;
  const v = view?.project === project ? view : null;
  return (
    <aside className="panel" aria-label={`${agent?.id ?? project} panel`} data-testid="panel">
      <header className="pn-head">
        {agent && <Glyph code={agent.glyph} light={agent.light} state={agent.state} />}
        <div><b>{agent?.id ?? project}</b>{agent && <p className="ink2">standing chat · {statusLabel(agent)}</p>}{v?.purpose && <p className="ink2">{v.purpose}</p>}{!agent && v?.writing && <small className="muted">writing: {v.writing.agent} · {ago(v.writing.at)}</small>}</div>
        {compact && <button className="ib" onClick={onClose} aria-label="Close panel" data-testid="panel-close"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg></button>}
      </header>
      {agent && <AgentProjects agent={agent.id} projects={projects} />}
      {!agent && <nav className="pn-tabs" aria-label="Panel views">{(["panel", "files"] as const).map((t) => <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)} data-testid={`tab-${t}`}>{t === "panel" ? "Panel" : "Files"}</button>)}</nav>}
      {tab === "files" && !agent ? <FilesTab key={project} project={project} list={list} /> : <>
      {v?.fabrication ? <SpecPanel key={project} view={v} run={run} /> : <div className="pn-slots">
        {v && !v.slots.length && <p className="empty label">no slots yet</p>}
        {v?.slots.map((s) => <SlotCard key={`${project}/${s.file}`} slot={s} compact={compact} run={run} project={project} canFeature={v.slots.filter((x) => x.featured).length < v.maxFeatured} />)}
        {!!v?.over.length && <p className="muted pn-over" data-testid="panel-over">{v.over.length} more {v.over.length === 1 ? "slot is" : "slots are"} waiting for room.</p>}
      </div>}
      {!agent && <Shelf list={list} onOpen={() => setTab("files")} />}
      {v && !v.fabrication && <Limit key={v.limit} view={v} onSet={(n) => run(api.panelLimit(project, n))} />}
      </>}
    </aside>
  );
}

/** Where the agent is switched on, read-only here: the switches are in each project's header. */
function AgentProjects({ agent, projects }: { agent: string; projects: HeaderProject[] }) {
  const all = projects.flatMap((p) => p.switches.filter((s) => s.agent === agent && s.state !== "off").map((s) => ({ name: p.name, parent: p.parent ?? null, state: s.state })));
  // 0.5.1: an update belongs to its project: listed under it, or named with it where the agent is on the update only.
  const under = (p: { parent: string | null }) => !!p.parent && all.some((x) => x.name === p.parent);
  const on = all.filter((p) => !under(p)).flatMap((p) => [p, ...all.filter((u) => under(u) && u.parent === p.name)]);
  return (
    <ul className="pn-access" aria-label="Projects" data-testid="agent-projects">
      {on.map((p) => <li key={p.name} className={under(p) ? "update" : undefined}><span>{under(p) && <i aria-hidden="true">↳ </i>}{p.name}{p.parent && <small className="muted"> {under(p) ? "update" : `update of ${p.parent}`}</small>}</span><small className="muted">{p.state === "readonly" ? "read-only" : p.state}</small></li>)}
      {!on.length && <li className="muted">On no project yet. Its panel fills once it is.</li>}
    </ul>
  );
}

function Limit({ view, onSet }: { view: PanelView; onSet: (n: number) => void }) {
  return (
    <footer className="pn-foot">
      <span className="muted">{view.slots.length} of {view.limit} slots</span>
      <button className="ib" aria-label="One slot fewer" data-testid="slot-fewer" disabled={view.limit <= Math.max(1, view.slots.length)} onClick={() => onSet(view.limit - 1)}>−</button>
      <button className="ib" aria-label="One slot more" data-testid="slot-more" disabled={view.limit >= view.maxSlots} onClick={() => onSet(view.limit + 1)}>+</button>
    </footer>
  );
}

function SlotCard({ slot, project, compact, canFeature, run }: { slot: SlotView; project: string; compact: boolean; canFeature: boolean; run: (p: Promise<PanelView>) => void }) {
  const [open, setOpen] = useState(!compact);
  const [menu, setMenu] = useState(false);
  const [mode, setMode] = useState<"rename" | "clear" | null>(null);
  const [title, setTitle] = useState(slot.title);
  const close = () => { setMenu(false); setMode(null); };
  const set = (c: { title?: string; featured?: boolean; locked?: boolean }) => { run(api.setSlot(project, slot.file, c)); close(); };
  return (
    <article className={`slot${slot.featured ? " featured" : ""}`} data-testid="slot" data-file={slot.file} onKeyDown={(e) => { if (e.key === "Escape" && (menu || mode)) { e.stopPropagation(); close(); } }}>
      <header className="ch">
        {compact
          ? <button className="t" aria-expanded={open} onClick={() => setOpen(!open)}>{slot.title}</button>
          : <b className="t">{slot.title}</b>}
        {slot.locked && <span className="tag">locked</span>}
        <small className="muted">{ago(slot.updatedAt)}</small>
        <button className="ib more" aria-label={`${slot.title} options`} aria-expanded={menu} onClick={() => { setMenu(!menu); setMode(null); }}><svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" /></svg></button>
        {slot.changed && <i className="changed" role="img" aria-label="changed" data-testid="slot-changed" />}
      </header>
      {menu && !mode && (
        <div className="sl-menu">
          <button disabled={!slot.featured && !canFeature} onClick={() => set({ featured: !slot.featured })}>{slot.featured ? "Unfeature" : "Feature"}</button>
          <button onClick={() => set({ locked: !slot.locked })}>{slot.locked ? "Unlock" : "Lock"}</button>
          <button onClick={() => { setTitle(slot.title); setMode("rename"); }}>Rename</button>
          <button onClick={() => setMode("clear")}>Clear</button>
        </div>
      )}
      {mode === "rename" && (
        <form className="sl-menu" onSubmit={(e) => { e.preventDefault(); set({ title }); }}>
          <input autoFocus value={title} maxLength={40} aria-label="Slot title" onChange={(e) => setTitle(e.target.value)} />
          <button className="primary" type="submit">Save</button><button type="button" onClick={close}>Cancel</button>
        </form>
      )}
      {mode === "clear" && <div className="sl-menu"><span>Remove this slot?</span><button className="primary" onClick={() => { run(api.clearSlot(project, slot.file)); close(); }}>Clear</button><button onClick={close}>Cancel</button></div>}
      {(open || !compact) && <div className="sl-body">{slot.body
        ? <Slot body={slot.body} onTick={(i, t, d) => run(api.tick(project, slot.file, i, t, d))} />
        : <p className="muted" data-testid="slot-error">Cannot draw this slot: {slot.error}.</p>}</div>}
    </article>
  );
}
