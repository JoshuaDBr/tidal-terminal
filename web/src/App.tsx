import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Circuitry } from "./components/Circuitry.tsx";
import { ChatView } from "./components/ChatView.tsx";
import { Panel } from "./components/Panel.tsx";
import { Drawer } from "./components/Drawer.tsx";
import { Glyph } from "./components/Glyph.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { Approvals } from "./components/Approvals.tsx";
import { SettingsPanel } from "./components/Settings.tsx";
import { Strip } from "./components/Strip.tsx";
import { api, openStream, type AgentView, type ChatMessage, type HeaderProject, type Message, type SidebarData, type ApprovalItem } from "./lib/api.ts";
import { standingName } from "../../server/panel-path.ts";
import { landed, newPending, pendingVoice, prune, withPending, type PendingSend } from "./lib/delivery.ts";
import { behindText, type Behind } from "./lib/behind.ts";
import { outbox } from "./lib/outbox.ts";
import { statusLabel } from "./lib/glyphs.ts";
import { arrivals } from "./lib/reveal.ts";
import { BUSY_TAIL_MS, MARK_WAIT_MS, noteBusy, play, readySounds } from "./lib/sounds.ts";
import { useDeviceSettings, useLayout } from "./lib/settings.ts";

const LAST = "tidal.agent";

/**
 * Release 1 (§7): the agent strip and a standing chat with every agent. Laptop and tablet landscape: strip, sidebar
 * of standing chats, chat. Phone and tablet portrait: the chat full screen, agents in a button-opened drawer.
 */
export function App() {
  const [settings, setSettings, reduce] = useDeviceSettings();
  const { layout, touch } = useLayout();
  const [identity, setIdentity] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [current, setCurrent] = useState<string | null>(() => localStorage.getItem(LAST));
  const [chats, setChats] = useState<Record<string, Message[]>>({});
  // D1: texts sent from here that history does not hold yet, per chat.
  const [pending, setPending] = useState<Record<string, PendingSend[]>>({});
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [side, setSide] = useState(true);
  // 1.0.0 item 17: the agent whose chats the sidebar lists, after its glyph was held.
  const [listed, setListed] = useState<string | null>(null);
  // 0.5.0: the project panel, beside the chat on a laptop and a right drawer on a phone.
  const [panel, setPanel] = useState(() => innerWidth >= 1180); // narrower, it starts hidden so the chat keeps its room
  const [panelDrawer, setPanelDrawer] = useState(false);
  const [panelRev, setPanelRev] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 0.4.0 P2 B6: project headers (null = projects off on this server).
  const [projects, setProjects] = useState<{ projects: HeaderProject[]; agents: string[] } | null>(null);
  // 0.4.0 P3: the sidebar's chats, order and archive (null = no project chats on this server).
  const [sidebar, setSidebar] = useState<SidebarData | null>(null);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [approvalsOpen, setApprovalsOpen] = useState<string | null>(null); // the project filter; "" = all projects
  const [behind, setBehind] = useState<Behind | null>(null);
  const loadProjects = useCallback(() => {
    // A failed load keeps what is shown: a dropped connection must not close the open project chat (0.5.1).
    api.projects().then(setProjects, () => {});
    api.approvals().then((r) => setApprovals(r.items), () => {});
    api.sidebar().then(setSidebar, () => {});
    api.behind().then(setBehind, () => {});
  }, []);
  useEffect(loadProjects, [loadProjects, live]);
  // Counts what the stream brought per chat, so a slower history answer never replaces newer messages.
  const streamed = useRef<Record<string, number>>({});

  // 1.0.0 items 6 and 15: what a new message is measured against, and what the page looks like when it comes.
  const now = useRef({ chats, key: null as string | null, sound: true, reduce: false });
  const opened = useRef(Date.now());
  const fresh = useRef(new Set<string>());
  const busyAt = useRef(new Map<string, number>());
  useEffect(readySounds, []);

  useEffect(() => openStream((m) => {
    if (m.type === "agents") { noteBusy(busyAt.current, m.agents.flatMap((a) => a.busy ?? []), Date.now()); setIdentity(m.identity); setAgents(m.agents); }
    if (m.type === "projects") { loadProjects(); setPanelRev((n) => n + 1); }
    if (m.type === "chat") {
      const k = `${m.identity}/${m.chat}`;
      const came = arrivals(now.current.chats[k], m.messages, opened.current);
      now.current.chats = { ...now.current.chats, [k]: m.messages }; // a second delivery may come before the next render
      const sound = () => {
        const marked = new Set(now.current.chats[k]?.filter((x) => x.scheduled).map((x) => x.id));
        // A voice note being recorded would record the sound.
        if (came.some((x) => !marked.has(x.id)) && now.current.sound && !document.querySelector(".rec")) play("reply");
      };
      if (Date.now() - (busyAt.current.get(m.chat) ?? 0) < BUSY_TAIL_MS) sound(); else if (came.length) setTimeout(sound, MARK_WAIT_MS);
      if (k === now.current.key && !now.current.reduce && document.visibilityState === "visible") for (const x of came) fresh.current.add(x.id);
      streamed.current[k] = (streamed.current[k] ?? 0) + 1;
      setChats((c) => ({ ...c, [k]: m.messages }));
    }
  }, setLive), [loadProjects]);

  // First time: the first agent in his strip; after that, the last standing chat (§7).
  // A project chat ("pc:<id>") shows with its owner's card and the project chat's id (P3 D1).
  const projectChat = current?.startsWith("pc:") ? sidebar?.chats.find((c) => c.id === current.slice(3)) ?? null : null;
  const owner = projectChat ? agents.find((a) => a.id === projectChat.owner) : undefined;
  const agent = projectChat && owner ? { ...owner, chat: projectChat.id, unread: false } : agents.find((a) => a.id === current) ?? agents[0] ?? null;
  // 1.0.0 item 18: an update's one chat goes by the update's name.
  const above = projectChat && sidebar?.chats.filter((c) => c.project === projectChat.project).length === 1 ? projects?.projects.find((p) => p.name === projectChat.project)?.parent ?? null : null;
  // A top-level project's main chat goes by the project's name.
  const isMain = !!projectChat?.main;
  const key = identity && agent ? `${identity}/${agent.chat}` : null;

  now.current = { chats, key, sound: settings.soundReply, reduce };

  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  // Loaded on opening a chat, and again whenever the stream or the page comes back.
  useEffect(() => {
    if (!identity || !agent || !live || !visible) return;
    let gone = false;
    const k = `${identity}/${agent.chat}`, before = streamed.current[k];
    setLoading(true);
    api.history(identity, agent.chat).then(
      (r) => { if (!gone && streamed.current[k] === before) setChats((c) => ({ ...c, [k]: r.messages })); },
      (e: Error) => { if (!gone) setError(e.message); },
    ).finally(() => { if (!gone) setLoading(false); });
    return () => { gone = true; };
  }, [identity, agent?.chat, live, visible, agent?.state === "down"]);

  // P1 D9 unread: the open standing chat, while the page is visible, is seen; so is anything arriving in it.
  useEffect(() => {
    const on = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  useEffect(() => {
    if (!projectChat && agent?.unread && visible && live) api.seen(agent.id).catch(() => { /* next change retries */ });
  }, [agent?.id, agent?.unread, visible, live]);
  // The open project chat by the same rule: read marks are shared by every device, so a page left open in the background must not clear them.
  useEffect(() => {
    if (projectChat && visible && live && (sidebar?.seen[projectChat.id] ?? 0) < projectChat.lastMessageAt) api.chatSeen(projectChat.id, projectChat.lastMessageAt).then(setSidebar, () => {});
  }, [projectChat?.id, projectChat?.lastMessageAt, visible, live]);

  // Voice notes this device still holds from an earlier visit come back as not delivered (0.5.1).
  useEffect(() => {
    outbox.all().then((notes) => setPending((all) => {
      const out = { ...all };
      for (const n of notes) {
        const k = `${n.identity}/${n.chat}`;
        if (!(out[k] ?? []).some((p) => p.localId === n.id)) out[k] = [...(out[k] ?? []), pendingVoice(n.id, n.name, n.note, URL.createObjectURL(n.note), "failed")];
      }
      return out;
    }), () => { /* no storage on this device: notes are kept while the page is open */ });
  }, []);
  const release = (p: PendingSend) => { if (p.voice) outbox.remove(p.localId).catch(() => {}); };

  // History now holding a pending send replaces it; the daemon's delivery governs from there (D1).
  useEffect(() => {
    for (const [k, list] of Object.entries(pending)) for (const p of list) if (p.voice && landed(p, chats[k] ?? [])) release(p);
    setPending((all) => {
      let changed = false;
      const out: Record<string, PendingSend[]> = {};
      for (const [k, list] of Object.entries(all)) {
        const kept = prune(list, chats[k] ?? []);
        if (kept !== list) changed = true;
        if (kept.length) out[k] = kept; else if (list.length) changed = true;
      }
      return changed ? out : all;
    });
  }, [chats, pending]);

  const patchPending = (k: string, localId: string, patch: Partial<PendingSend>) =>
    setPending((all) => ({ ...all, [k]: (all[k] ?? []).map((p) => (p.localId === localId ? { ...p, ...patch } : p)) }));

  const post = async (k: string, id: string, chat: string, p: PendingSend) => {
    try {
      const r = p.voice ? await api.upload(id, chat, p.voice.note, p.voice.name, true) : await api.send(id, chat, p.text);
      patchPending(k, p.localId, { messageId: r.messageId, state: r.delivery ?? "sent" });
      release(p); // the server has it
    } catch (e) {
      patchPending(k, p.localId, { state: "failed" });
      setError((e as Error).message);
    }
  };

  const send = (text: string) => {
    if (!identity || !agent || !key) return;
    const p = newPending(text, chats[key] ?? []);
    setPending((all) => ({ ...all, [key]: [...(all[key] ?? []), p] }));
    if (settings.soundSend) play("send");
    void post(key, identity, agent.chat, p);
  };

  // 0.5.1: a voice note is kept on this device first, then sent like a text: pending, delivered, or failed with a retry.
  const sendVoice = async (note: Blob, name: string) => {
    if (!identity || !agent || !key) return;
    const id = identity, chat = agent.chat, k = key;
    const p = pendingVoice(`note-${crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`}`, name, note, URL.createObjectURL(note));
    setPending((all) => ({ ...all, [k]: [...(all[k] ?? []), p] }));
    if (settings.soundSend) play("send");
    await outbox.put({ id: p.localId, identity: id, chat, name, note }).catch(() => {});
    void post(k, id, chat, p);
  };
  const discard = (m: ChatMessage) => {
    if (!key) return;
    outbox.remove(m.id).catch(() => {});
    if (m.audio) URL.revokeObjectURL(m.audio.url);
    setPending((all) => ({ ...all, [key]: (all[key] ?? []).filter((p) => p.localId !== m.id) }));
  };

  // D6: a failed message. With a daemon id, the daemon sends it again; a POST that never reached it is posted again.
  const retry = async (m: ChatMessage) => {
    if (!identity || !key) return;
    const local = (pending[key] ?? []).find((p) => p.localId === m.id);
    if (local && !local.messageId) {
      patchPending(key, local.localId, { state: "sending" });
      void post(key, identity, m.chat || agent!.chat, local);
      return;
    }
    const messageId = local?.messageId ?? m.id;
    if (local) patchPending(key, local.localId, { state: "sending" });
    try { await api.retry(identity, m.chat || agent!.chat, messageId); } catch (e) {
      if (local) patchPending(key, local.localId, { state: "failed" });
      setError((e as Error).message);
    }
  };

  const shown = useMemo(() => (key ? withPending(chats[key] ?? [], pending[key] ?? []) : []), [key, chats, pending]);

  const select = useCallback((id: string) => {
    setCurrent(id);
    localStorage.setItem(LAST, id);
    setDrawer(false);
    setPanelDrawer(false);
    setError(null);
  }, []);

  // A press on a glyph: the agent's standing chat, and the sidebar back to the projects (D24).
  const pressAgent = useCallback((id: string) => { setListed(null); select(id); }, [select]);
  const holdAgent = useCallback((id: string) => { setListed(id); setSide(true); }, []);

  const reorder = (order: string[]) => {
    setAgents((list) => order.map((id) => list.find((a) => a.id === id)!).filter(Boolean));
    api.setOrder(order).catch((e: Error) => setError(e.message));
  };

  const press = async (m: Message, button: string) => {
    if (!identity) return;
    try { await api.press(identity, m.chat, m.id, button); } catch (e) { setError((e as Error).message); }
  };

  // A project chat shows its project's panel; a standing chat shows the agent's own (PRD D69), where projects are on and the agent has one.
  const panelProps = projectChat ? { project: projectChat.project } : agent?.panel && projects ? { project: standingName(agent.id), agent, projects: projects.projects } : null;
  const closeDrawer = useCallback(() => setDrawer(false), []);
  const closePanel = useCallback(() => setPanelDrawer(false), []);
  const compact = layout === "compact";
  const settingsButton = <button className="link" onClick={() => setSettingsOpen(true)}>Settings</button>;
  const conflicts = approvals.filter((i) => i.kind === "conflict").length;
  const approvalsButton = <button className="link" data-testid="approvals-open" onClick={() => setApprovalsOpen("")}>Approvals{approvals.length > 0 && <span className={`badge${conflicts ? " warn" : ""}`} data-testid="approvals-badge">{approvals.length}</span>}</button>;
  const foot = <>{settingsButton}{approvalsButton}<span className="mono muted">{live ? "live" : "reconnecting"}</span></>;
  const sideProps = {
    agents, current: projectChat ? current : agent?.id ?? null, onSelect: select, projects: projects?.projects ?? [], allAgents: projects?.agents ?? [],
    list: listed, onList: setListed, data: sidebar, onData: setSidebar, onProjects: (p: HeaderProject[]) => setProjects((x) => (x ? { ...x, projects: p } : x)), onError: setError, foot, approvals, onApprovals: (p: string) => setApprovalsOpen(p),
  };

  return (
    <div className={`app ${layout}${side || compact ? "" : " noside"}${panelProps && panel && !compact ? " haspanel" : ""}`}>
      {!compact && <Circuitry watch={`${agent?.id}/${side}/${agents.length}`} />}
      {!compact && <Strip agents={agents} current={agent?.id ?? null} onSelect={pressAgent} onHold={holdAgent} onReorder={reorder} />}
      {!compact && side && <Sidebar {...sideProps} />}
      {agent && identity ? (
        <ChatView
          agent={agent} identity={identity} messages={shown} loading={loading}
          compact={compact} touch={touch} sideOpen={side} returnSends={settings.returnSends} onSend={send} onRetry={(m) => void retry(m)} onVoice={(n, name) => void sendVoice(n, name)} onDiscard={discard}
          onMenu={() => setDrawer(true)} onToggleSide={() => setSide((s) => !s)}
          fresh={fresh.current}
          onPanel={panelProps ? () => (compact ? setPanelDrawer(true) : setPanel((p) => !p)) : undefined} panelOpen={compact ? panelDrawer : panel}
          onAgents={() => setDrawer(true)} onChat={closeDrawer} onPress={press}
          behind={behindText(behind, agent.id, projectChat ? [projectChat.project] : (projects?.projects ?? []).filter((p) => p.switches.some((s) => s.agent === agent.id && s.state !== "off")).map((p) => p.name))}
          project={projectChat ? { id: projectChat.id, name: above || isMain ? projectChat.project : projectChat.name, under: isMain ? null : above ?? projectChat.project, project: projectChat.project, frozen: projectChat.frozen, archived: projectChat.archived } : undefined}
        />
      ) : (
        <section className="chat"><div className="empty label">{live ? "no standing chats configured" : "connecting"}</div></section>
      )}
      {panelProps && panel && !compact && <Panel {...panelProps} rev={panelRev} compact={false} onError={setError} onClose={closePanel} />}
      {panelProps && compact && <Drawer right label="Panel" open={panelDrawer} onClose={closePanel}><Panel {...panelProps} rev={panelRev} compact onError={setError} onClose={closePanel} /></Drawer>}
      {compact && (
        <Drawer open={drawer} onClose={closeDrawer}>
          <div className="dscroll" data-testid="drawer-scroll">
          <div className="dtop">
            <span className="label">Agents</span>
            <button className="ib" onClick={closeDrawer} aria-label="Close" data-testid="drawer-close"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg></button>
          </div>
          <Strip agents={agents} current={agent?.id ?? null} onSelect={pressAgent} onHold={holdAgent} variant="grid" />
          {projects ? <Sidebar {...sideProps} /> : <div className="foot">{foot}</div>}
          </div>
        </Drawer>
      )}
      {(error || !live) && <div className={`toast${error ? " err" : ""}`} role="status" onClick={() => setError(null)}>{error ?? "reconnecting"}</div>}
      {approvalsOpen !== null && <Approvals key={approvalsOpen} items={approvals} project={approvalsOpen} onItems={setApprovals} onClose={() => setApprovalsOpen(null)} onError={setError} />}
      {settingsOpen && <SettingsPanel settings={settings} touch={touch} onChange={setSettings} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}
