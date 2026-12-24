import { useEffect, useRef, useState } from "react";
import { api, fileUrl, type ChatMessage, type Message, type MessageFile, type Reaction } from "../lib/api.ts";
import { deliveryLook, reactionRow } from "../lib/delivery.ts";
import { Glyph } from "./Glyph.tsx";
import { clock } from "../lib/gesture.ts";
import { Markdown } from "../lib/markdown.tsx";

/** One message in a standing chat: text as Markdown, a card's buttons, a file as picture, player or tile (D4, D7, D11). */
export function MessageView({ message, identity, agent, glyph, isSeen = () => false, chosen, onPress, onRetry, onDiscard, project }: {
  message: ChatMessage; identity: string; agent: string;
  /** The agent's glyph code: its seen reaction shows as the glyph on my messages (D4). */
  glyph?: string;
  /** Which reaction is the agent's seen one. Empty until the patch fills the lookup (B0): all show as emoji. */
  isSeen?: (r: Reaction) => boolean;
  /** The button pressed on this card, as far as anyone knows: the card's own record or a later press of mine. */
  chosen: string | null;
  onPress: (message: Message, button: string) => Promise<void>;
  /** Tap on a failed message of mine (D6). */
  onRetry?: (message: ChatMessage) => void;
  /** Throws away a voice note kept on this device (0.5.1). */
  onDiscard?: (message: ChatMessage) => void;
  /** The project this chat belongs to: its files can be saved there (0.5.0, D37). */
  project?: string;
}) {
  const mine = message.from === "me";
  const who = mine ? "Mainiak" : (message.nick || agent);
  if (message.press) {
    return (
      <div className={`m me press`} data-id={message.id}>
        <div className="who">{who}</div>
        <div className="pressed"><span className="label">pressed</span> {message.press.label}</div>
      </div>
    );
  }
  const file = message.file;
  // A file message's text is usually just its name; show it only when it says something more.
  const text = message.audio ? "" : file && (message.text === file.name || !message.text.trim()) ? "" : message.text;
  const look = mine ? deliveryLook(message.delivery) : deliveryLook(null);
  const rx = reactionRow(message, isSeen);
  const hasRx = (rx.seen && !!glyph) || rx.emoji.length > 0;
  return (
    <div className={`m${mine ? " me" : ""}${message.card ? " has-card" : ""}${look.cls ? ` ${look.cls}` : ""}${hasRx ? " has-rx" : ""}`}
      data-id={message.id} data-delivery={mine ? (message.delivery ?? "") : undefined}>
      <div className="who">{who}</div>
      <div className="bubwrap">
        <div className={`bub${(file || message.audio) && !text && !message.card ? " bare" : ""}`}>
          {text && <div className="md"><Markdown text={text} /></div>}
          {message.audio && <AudioPlayer url={message.audio.url} name={message.audio.name} />}
          {file && <Attachment identity={identity} file={file} />}
          {file && project && !message.local && <SaveToProject key={project} project={project} identity={identity} file={file} />}
          {message.card && <Card message={message} chosen={chosen} onPress={onPress} />}
        </div>
        {hasRx && (
          <div className="rx" data-testid="reactions">
            {rx.seen && glyph && <span className="seen" title={`seen by ${agent}`} data-testid="seen"><Glyph code={glyph} size="sm" /></span>}
            {rx.emoji.map((r, i) => <span key={`${r.by}-${r.emoji}-${i}`} className="emo" title={r.by}>{r.emoji}</span>)}
          </div>
        )}
      </div>
      {look.label && (look.cls === "failed"
        ? <div className="state-row">
            {message.audio && <button className="state" onClick={() => onDiscard?.(message)} data-testid="discard-note"><u>discard</u></button>}
            <button className="state" onClick={() => onRetry?.(message)} data-testid="retry">{look.label}{message.audio && ", kept on this device"} · <u>tap to retry</u></button>
          </div>
        : <div className="state" role="status">{look.label}</div>)}
    </div>
  );
}

function Card({ message, chosen, onPress }: { message: Message; chosen: string | null; onPress: (m: Message, b: string) => Promise<void> }) {
  const card = message.card!;
  const [pending, setPending] = useState<string | null>(null);
  const answered = chosen !== null || !!card.closed;
  const press = async (id: string) => {
    setPending(id);
    try { await onPress(message, id); } finally { setPending(null); }
  };
  return (
    <div className="card-buttons" role="group" aria-label="Answer">
      {card.buttons.map((b) => (
        <button
          key={b.id}
          className={`${b.id === chosen ? "chosen" : ""}${b.style === "primary" && !answered ? " primary" : ""}`}
          disabled={answered || pending !== null}
          aria-pressed={b.id === chosen}
          onClick={() => void press(b.id)}
        >
          {b.id === chosen && <span aria-hidden="true">✓ </span>}{b.label}{pending === b.id && " …"}
        </button>
      ))}
    </div>
  );
}

/** Nothing is saved by itself: one press, one copy in `attachments/`. */
function SaveToProject({ project, identity, file }: { project: string; identity: string; file: MessageFile }) {
  const [state, setState] = useState<"" | "busy" | "done" | "failed">("");
  const [note, setNote] = useState("");
  const save = () => {
    setState("busy");
    api.saveToProject(project, identity, file).then((r) => { setState("done"); setNote(r.path); }, (e: Error) => { setState("failed"); setNote(e.message); });
  };
  if (state === "done") return <small className="saved" role="status" data-testid="saved">Saved to {note}</small>;
  return <><button className="link save" disabled={state === "busy"} onClick={save} data-testid="save-to-project">{state === "busy" ? "Saving…" : "Save to project"}</button>{state === "failed" && <small className="saved" role="alert">Not saved: {note}</small>}</>;
}

function Attachment({ identity, file }: { identity: string; file: MessageFile }) {
  const url = fileUrl(identity, file);
  if (/^image\/(png|jpeg|gif|webp)$/.test(file.mime)) {
    return <a className="pic" href={url} target="_blank" rel="noopener"><img src={url} alt={file.name} loading="lazy" style={file.image ? { aspectRatio: `${file.image.width} / ${file.image.height}` } : undefined} /></a>;
  }
  if (file.voice || file.mime.startsWith("audio/")) return <AudioPlayer url={url} name={file.name} duration={file.voice?.duration} />;
  return (
    <a className="tile" href={url} download={file.name}>
      <span className="ext">{(/\.([a-z0-9]{1,5})$/i.exec(file.name)?.[1] ?? "file").toUpperCase()}</span>
      <span className="nm">{file.name}<small>{size(file.size)}</small></span>
      <span className="dl" aria-hidden="true">↓</span>
    </a>
  );
}

export function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Agent audio and voice notes play inline (D11): play, a progress line to seek, elapsed and length. */
export function AudioPlayer({ url, name, duration }: { url: string; name: string; duration?: number }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [length, setLength] = useState(duration ?? 0);
  useEffect(() => {
    const a = audio.current!;
    const time = () => setAt(a.currentTime * 1000);
    const meta = () => { if (Number.isFinite(a.duration)) setLength(a.duration * 1000); };
    const end = () => { setPlaying(false); setAt(0); };
    a.addEventListener("timeupdate", time);
    a.addEventListener("loadedmetadata", meta);
    a.addEventListener("durationchange", meta);
    a.addEventListener("ended", end);
    a.addEventListener("pause", () => setPlaying(false));
    a.addEventListener("play", () => setPlaying(true));
    return () => { a.removeEventListener("timeupdate", time); a.removeEventListener("loadedmetadata", meta); a.removeEventListener("durationchange", meta); a.removeEventListener("ended", end); };
  }, []);
  const toggle = () => { const a = audio.current!; if (a.paused) void a.play(); else a.pause(); };
  const seek = (e: React.PointerEvent<HTMLDivElement>) => {
    const a = audio.current!, r = e.currentTarget.getBoundingClientRect();
    if (!length) return;
    a.currentTime = (Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1) * length) / 1000;
  };
  return (
    <div className="audio">
      <audio ref={audio} src={url} preload="metadata" />
      <button className="play" onClick={toggle} aria-label={playing ? "Pause" : `Play ${name}`}>
        <svg viewBox="0 0 12 12" aria-hidden="true">{playing ? <path d="M3 2h2v8H3zM7 2h2v8H7z" /> : <path d="M3 1.5 10.5 6 3 10.5z" />}</svg>
      </button>
      <div className="track" onPointerDown={seek}><i style={{ width: length ? `${Math.min(100, (at / length) * 100)}%` : 0 }} /></div>
      <span className="time mono">{clock(at)}{length ? ` / ${clock(length)}` : ""}</span>
    </div>
  );
}
