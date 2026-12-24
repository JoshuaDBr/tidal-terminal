import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { api } from "../lib/api.ts";
import { enterSends } from "../lib/delivery.ts";
import { clock, IDLE, step, voiceHold, type Effect, type Gesture } from "../lib/gesture.ts";
import { useVoice } from "../lib/voice.ts";
import { SendSwitcher } from "./SendSwitcher.tsx";

/**
 * The composer: text, attachments from a file picker (D7), voice notes (D5, D10). On touch screens sending is the
 * corner send-switcher (D48); on a laptop Enter sends and a hold-to-record button takes voice notes, sent by
 * dragging up from it (or Enter) and discarded by dragging down (or Escape).
 */
export function Composer({ identity, chat, label, touch, returnSends, sending, onSend, onVoice, onAgents, onChat, tags }: {
  identity: string; chat: string; label: string; touch: boolean;
  /** D8: on touch, Return sends only with this on. */
  returnSends: boolean;
  /** A text of mine is still sending (D3): the glow pulses. */
  sending: boolean;
  /** Hands the text to the chat as a pending send (D1); the chat posts it. */
  onSend: (text: string) => void;
  /** Hands a finished voice note to the chat, which keeps it until the server has it (0.5.1). */
  onVoice: (note: Blob, name: string) => void;
  onAgents: () => void; onChat: () => void;
  /** 0.4.0 P4 5.2: agents a tag may name here (switched on for the project). */
  tags?: string[];
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const voice = useVoice(onVoice);
  const recording = voice.voice.mode !== "off";
  // 0.4.2: the tag list works from the keyboard (arrows, Enter or Tab, Escape) and each whole row picks.
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const typing = /(^|\s)@([\w-]*)$/.exec(text);
  const suggest = typing && tags && text !== dismissed ? tags.filter((t) => t.toLowerCase().startsWith(typing[2].toLowerCase())) : [];
  const current = Math.min(active, Math.max(0, suggest.length - 1));
  const pick = (t: string) => { setText(text.replace(/@[\w-]*$/, `@${t} `)); setActive(0); input.current?.focus(); };

  // D1: the box clears at once; the chat shows the message as pending and follows its delivery.
  const sendText = () => {
    const body = text.trim();
    if (!body) return;
    setError(null);
    setText("");
    onSend(body);
  };

  const attach = async (files: FileList | null) => {
    if (!files?.length) return;
    setError(null);
    try {
      for (const f of Array.from(files)) {
        setBusy(`sending ${f.name}`);
        await api.upload(identity, chat, f, f.name);
      }
    } catch (e) { setError((e as Error).message); } finally {
      setBusy(null);
      if (picker.current) picker.current.value = "";
    }
  };

  const act = (effect: Exclude<Effect, null | "radial">) => {
    if (effect === "send") sendText();
    if (effect === "agents") onAgents();
    if (effect === "chat") { onChat(); input.current?.focus(); }
    if (effect === "voice-start") voice.start();
    if (effect === "voice-send") voice.send();
    if (effect === "voice-discard") voice.discard();
  };

  const key = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggest.length && !e.nativeEvent.isComposing) {
      const move = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (move) { e.preventDefault(); setActive((current + move + suggest.length) % suggest.length); return; }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") { e.preventDefault(); pick(suggest[current]); return; }
      if (e.key === "Escape") { e.preventDefault(); setDismissed(text); return; }
    }
    if (!enterSends({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing }, touch, returnSends)) return;
    e.preventDefault();
    sendText();
  };

  const status = voice.error ?? error ?? busy;
  return (
    <div className={`composer${touch ? " touch" : ""}`}>
      {status && <div className={`cstatus${voice.error || error ? " err" : ""}`} role="status">{status}</div>}
      {suggest.length > 0 && (
        <div className="tag-suggest" data-testid="tag-suggest" role="listbox" aria-label="Tag an agent">
          {suggest.map((t, i) => (
            <button key={t} role="option" aria-selected={i === current} className={i === current ? "on" : undefined}
              onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setActive(i)} onClick={() => pick(t)}>@{t}</button>
          ))}
        </div>
      )}
      <div className="compose">
        <button className="ib attach" onClick={() => picker.current?.click()} aria-label="Attach files" title="Attach files">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
        </button>
        <input ref={picker} type="file" multiple hidden onChange={(e) => void attach(e.target.files)} data-testid="file-input" />
        <textarea ref={input} rows={1} value={text} placeholder={`Message ${label}`} aria-label={`Message ${label}`}
          onChange={(e) => { setText(e.target.value); setActive(0); }} onKeyDown={key} />
        {!touch && <RecordButton recording={recording} held={voice.voice.mode === "held"} elapsed={voice.elapsed} onEffect={act} />}
        {!touch && <button className="primary send" onClick={sendText} disabled={!text.trim()}>Send</button>}
      </div>
      {touch && <SendSwitcher sending={sending} recording={recording} held={voice.voice.mode === "held"} elapsed={voice.elapsed} onEffect={act} />}
    </div>
  );
}

/** Laptop voice (§7): hold to record; stays on after release; drag up to send, down to discard; Enter / Escape too. */
function RecordButton({ recording, held, elapsed, onEffect }: {
  recording: boolean; held: boolean; elapsed: number; onEffect: (e: Exclude<Effect, null | "radial">) => void;
}) {
  const g = useRef<Gesture>(IDLE);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const [hint, setHint] = useState(false);
  const feed = (type: "down" | "move" | "up" | "tick" | "cancel", x: number, y: number) => {
    const [next, out] = step(g.current, { type, x, y, t: performance.now() }, recording);
    g.current = next;
    if (next.phase === "idle" && timer.current) { clearInterval(timer.current); timer.current = null; }
    // The machine's hold (it opens the radial on the glow) is what starts a note on this button.
    if (out === "radial") { g.current = voiceHold(x, y, performance.now()); onEffect("voice-start"); }
    else if (out === "pulse") { setHint(true); setTimeout(() => setHint(false), 1600); }
    else if (out === "voice-send" || out === "voice-discard") onEffect(out);
  };
  const down = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    feed("down", e.clientX, e.clientY);
    const { clientX: x, clientY: y } = e;
    timer.current = setInterval(() => feed("tick", x, y), 40);
  };
  const key = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    if (e.key === "Enter") { e.preventDefault(); onEffect("voice-send"); }
    if (e.key === "Escape") { e.preventDefault(); onEffect("voice-discard"); }
  };
  return (
    <button
      className={`rec-btn${recording ? " rec" : ""}${held ? " held" : ""}`}
      data-testid="record"
      aria-label={recording ? "Voice note: drag up or Enter to send, drag down or Escape to discard" : "Hold to record a voice note"}
      title={recording ? "Drag up to send, down to discard" : "Hold to record"}
      onPointerDown={down}
      onPointerMove={(e) => feed("move", e.clientX, e.clientY)}
      onPointerUp={(e) => feed("up", e.clientX, e.clientY)}
      onPointerCancel={(e) => feed("cancel", e.clientX, e.clientY)}
      onKeyDown={key}
      onClick={(e) => { if (e.detail === 0 && !recording) onEffect("voice-start"); }}
    >
      {recording
        ? <span className="mono"><i className="rec-dot" aria-hidden="true" />{clock(elapsed)}{held && " · held"} <span className="arrows" aria-hidden="true">↑↓</span></span>
        : <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="1.5" width="5" height="9" rx="2.5" /><path d="M3 8a5 5 0 0 0 10 0M8 13v2" /></svg>}
      {hint && <span className="hint">hold to record</span>}
    </button>
  );
}
