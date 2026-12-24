import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type AgentView, type ChatMessage, type GuestView, type Message } from "../lib/api.ts";
import { latestPulse, seenBy } from "../lib/delivery.ts";
import { statusLabel } from "../lib/glyphs.ts";
import { Composer } from "./Composer.tsx";
import { Glyph } from "./Glyph.tsx";
import { MessageView } from "./Message.tsx";
import { SendPulse } from "./SendPulse.tsx";

/**
 * A standing chat (D17, D24). Header: the agent card only, glyph, light and state (D2). Messages live from the
 * stream; cards answered here or anywhere show the chosen button (D4).
 */
export function ChatView({ agent, identity, messages, loading, compact, touch, sideOpen, returnSends, onMenu, onToggleSide, onAgents, onChat, onPress, onSend, onVoice, onRetry, onDiscard, project, onPanel, panelOpen }: {
  agent: AgentView; identity: string; messages: ChatMessage[]; loading: boolean; compact: boolean; touch: boolean; sideOpen: boolean;
  /** 0.4.0 P3: a project chat. Frozen (owner Off or out, D11) and archived chats (D2) are readable, with no composer. */
  project?: { id: string; name: string; project: string; frozen: boolean; archived: boolean };
  returnSends: boolean;
  /** 0.5.0: shows or hides the project panel; absent where there is none. */
  onPanel?: () => void; panelOpen?: boolean;
  onMenu: () => void; onToggleSide: () => void; onAgents: () => void; onChat: () => void; onPress: (m: Message, button: string) => Promise<void>;
  onSend: (text: string) => void; onRetry: (m: ChatMessage) => void;
  onVoice: (note: Blob, name: string) => void; onDiscard: (m: ChatMessage) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const chatKey = `${identity}/${agent.chat}`;
  const toEnd = () => { const el = list.current; if (el && stick.current) el.scrollTop = el.scrollHeight; };
  const { pulse, id: pulseId } = latestPulse(messages);
  const isSeen = useMemo(() => seenBy(agent.id), [agent.id]);

  // D11: on touch the composer floats over the list; the list keeps room for it so the last message clears the pill.
  useLayoutEffect(() => {
    const el = section.current, composer = el?.querySelector<HTMLElement>(".composer.touch");
    if (!el || !composer || typeof ResizeObserver === "undefined") return;
    const room = () => {
      const bottom = el.getBoundingClientRect().bottom;
      const pill = composer.querySelector(".compose")!.getBoundingClientRect(), glow = composer.querySelector(".sw")?.getBoundingClientRect();
      // 0.5.1: the newest message rests just above the text box. One with something to press rests above the glow,
      // which would take the press (its circle covers 84% of its box).
      el.style.setProperty("--composer-h", `${Math.ceil(bottom - pill.top)}px`);
      if (glow) el.style.setProperty("--glow-h", `${Math.ceil(bottom - glow.top - glow.height * 0.08)}px`);
      toEnd(); // the room changed under the list: a list that followed the newest message keeps following it
    };
    const ro = new ResizeObserver(room);
    room();
    ro.observe(composer);
    ro.observe(composer.querySelector(".compose")!);
    return () => ro.disconnect();
  }, [touch, chatKey, project?.archived, project?.frozen]);

  // 0.5.1: the list's scroll bar ends just above the corner glow, which reaches 70% of its radius (140px with a gap).
  useLayoutEffect(() => {
    const el = section.current, msgs = list.current;
    if (touch || !el || !msgs || typeof ResizeObserver === "undefined") return;
    const clear = () => msgs.style.setProperty("--sb-clear", `${Math.max(0, Math.ceil(140 - (el.getBoundingClientRect().bottom - msgs.getBoundingClientRect().bottom)))}px`);
    const ro = new ResizeObserver(clear);
    clear();
    ro.observe(msgs);
    return () => { ro.disconnect(); msgs.style.removeProperty("--sb-clear"); };
  }, [touch]);

  const chosen = useMemo(() => {
    const out = new Map<string, string>();
    for (const m of messages) {
      if (m.card?.chosen) out.set(m.id, m.card.chosen);
      if (m.press) out.set(m.press.messageId, m.press.button);
    }
    return out;
  }, [messages]);

  // Follow new messages while the reader is at the bottom; leave them be while they scroll back.
  // A newly opened chat starts at its newest message, so this comes before the scroll.
  useLayoutEffect(() => { stick.current = true; }, [chatKey]);
  useLayoutEffect(toEnd, [messages, chatKey]);
  // Pictures, players and notes that grow after the first scroll, and a list that changes height (the keyboard).
  useEffect(() => {
    if (!list.current || !inner.current || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(toEnd);
    ro.observe(list.current);
    ro.observe(inner.current);
    return () => ro.disconnect();
  }, []);
  // Only the reader moving up lets go of the newest message; content growing below never does.
  const scrolled = () => {
    const el = list.current!;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) stick.current = true;
    else if (el.scrollTop < lastTop.current) stick.current = false;
    lastTop.current = el.scrollTop;
  };
  // After I send, the list goes to my message, wherever I was reading.
  const sendText = (text: string) => { stick.current = true; onSend(text); };
  const sendVoice = (note: Blob, name: string) => { stick.current = true; onVoice(note, name); };

  const label = `# ${agent.id}`;
  // 0.4.0 P4: guest calls for this project chat; refreshed as its messages change (tags, copy-backs and notes are messages).
  const [guests, setGuests] = useState<GuestView | null>(null);
  // 0.4.2: one press per call. Its buttons lock from the press until the server answers with the new state.
  const [acting, setActing] = useState<ReadonlySet<number>>(new Set());
  const guestAct = (id: number, action: "approve" | "decline" | "context") => {
    if (acting.has(id)) return;
    setActing((s) => new Set(s).add(id));
    api.guestAction(id, action).then(setGuests, () => {}).finally(() => setActing((s) => { const n = new Set(s); n.delete(id); return n; }));
  };
  useEffect(() => {
    if (!project) { setGuests(null); return; }
    const t = setTimeout(() => { api.guests(project.id).then(setGuests, () => setGuests(null)); }, messages.length ? 400 : 0);
    return () => clearTimeout(t);
  }, [project?.id, messages.length, messages.at(-1)?.id]);
  return (
    <section ref={section} className="chat" aria-label={project ? `Project chat ${project.name}` : `Standing chat with ${agent.id}`}>
      <header className="bar">
        {compact
          ? <button className="ib" onClick={onMenu} aria-label="Agents" data-testid="menu"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" /></svg></button>
          : <button className="ib side-toggle" onClick={onToggleSide} aria-label={sideOpen ? "Hide sidebar" : "Show sidebar"} title={sideOpen ? "Hide sidebar" : "Show sidebar"}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2" /><path d="M6 2.5v11" /></svg>
            </button>}
        <Glyph code={agent.glyph} light={agent.light} state={agent.state} />
        <div className="ttl">
          <b>{project ? project.name : label}</b>
          <small>{project ? `${project.project} · ${agent.id} · ${project.archived ? "archived" : project.frozen ? "frozen" : statusLabel(agent)}` : `standing chat · ${statusLabel(agent)}`}</small>
        </div>
        {onPanel && <button className="ib" onClick={onPanel} aria-label={panelOpen ? "Hide panel" : "Show panel"} title={panelOpen ? "Hide panel" : "Show panel"} data-testid="panel-toggle"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2" /><path d="M10 2.5v11" /></svg></button>}
      </header>
      <SendPulse pulse={pulse} id={pulseId} />
      {!touch && <div className="glow" aria-hidden="true" data-testid="glow" />}
      <div className="msgs" ref={list} onScroll={scrolled}>
        <div className="msgs-in" ref={inner}>
        {loading && !messages.length && <div className="empty label">loading</div>}
        {!loading && !messages.length && <div className="empty label">no messages yet</div>}
        {messages.map((m) => (
          <div key={m.id} className="msg-wrap">
            <MessageView message={m} identity={identity} agent={agent.id} glyph={agent.glyph} isSeen={isSeen} chosen={chosen.get(m.id) ?? null} onPress={onPress} onRetry={onRetry} onDiscard={onDiscard} project={project && !project.archived ? project.project : undefined} />
            {guests && <GuestNotes view={guests} message={m.id} acting={acting} onAct={guestAct} />}
          </div>
        ))}
        </div>
      </div>
      {project && (project.archived || project.frozen)
        ? <div className="frozen-note muted" data-testid="chat-frozen">{project.archived ? "Archived: readable, no new messages. Unarchive from the sidebar." : `Frozen: ${agent.id} is Off or out of ${project.project}. Readable until switched back on.`}</div>
        : <Composer key={`${agent.id}/${agent.chat}`} identity={identity} chat={agent.chat} label={label} touch={touch} returnSends={returnSends} sending={pulse === "sending"} onSend={sendText} onVoice={sendVoice} onAgents={onAgents} onChat={onChat} tags={guests?.eligible} />}
    </section>
  );
}

/** 0.4.0 P4 mockups 1–3: under a tagging message, its calls (pending, queued, asked); under a copy-back, Provide context. */
function GuestNotes({ view, message, acting, onAct }: { view: GuestView; message: string; acting: ReadonlySet<number>; onAct: (id: number, action: "approve" | "decline" | "context") => void }) {
  const here = view.calls.filter((c) => c.message === message && !c.linked && (c.state === "pending" || c.state === "queued" || c.state === "sent"));
  const replies = view.calls.filter((c) => c.replyMessage === message);
  if (!here.length && !replies.length) return null;
  return (
    <div className="guest-notes">
      {here.map((c) => c.state === "pending"
        ? <div key={c.id} className="guest pending" data-testid="guest-pending">
            <span>@{c.guest} · pending your approval</span>
            <button className="primary" disabled={acting.has(c.id)} onClick={() => onAct(c.id, "approve")}>Approve</button>
            <button disabled={acting.has(c.id)} onClick={() => onAct(c.id, "decline")}>Decline</button>
          </div>
        : <div key={c.id} className="guest muted" data-testid={c.state === "queued" ? "guest-queued" : "guest-asked"}>
            ↳ {c.guest} · {c.state === "queued" ? `queued behind "${c.queuedBehind}"` : "asked, one reply coming"}
          </div>)}
      {replies.map((c) => (
        <div key={c.id} className="guest reply" data-testid="guest-reply">
          <span className="muted">{c.guest} · guest, one reply{c.linked ? " · with context" : ""}</span>
          {!c.linked && !view.calls.some((x) => x.linked === c.id) && <button disabled={acting.has(c.id)} onClick={() => onAct(c.id, "context")} data-testid="guest-context">Provide context</button>}
        </div>
      ))}
    </div>
  );
}
