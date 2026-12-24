import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { clock, IDLE, RADIAL, step, type Effect, type Gesture, type GestureEvent } from "../lib/gesture.ts";

/** Where the radial options sit from the thumb, in px. */
const REACH = 118;

/**
 * The fused send-switcher (D48) at the bottom-right corner glow, on phone and tablet: swipe up sends, a hold opens
 * the radial (Voice, Agents, Chat), a tap only pulses. While a voice note records the glow shows the time; swipe up
 * sends the note, swipe down discards it (D5, D10). In light theme the glow is a dot stipple (CSS).
 */
export function SendSwitcher({ recording, held, elapsed, sending = false, onEffect }: {
  recording: boolean; held: boolean; elapsed: number;
  /** A text of mine is still sending: the glow pulses brighter (D3). */
  sending?: boolean;
  onEffect: (effect: Exclude<Effect, null | "radial">) => void;
}) {
  const [gesture, setGesture] = useState<Gesture>(IDLE);
  const [pulse, setPulse] = useState(0);
  const g = useRef<Gesture>(IDLE);
  const pointer = useRef<number | null>(null);
  const rec = useRef(recording);
  rec.current = recording;
  const effect = useRef(onEffect);
  effect.current = onEffect;

  const feed = (e: GestureEvent) => {
    const [next, out] = step(g.current, e, rec.current);
    g.current = next;
    setGesture(next);
    if (out === "pulse") setPulse((n) => n + 1);
    else if (out === "radial") navigator.vibrate?.(8);
    else if (out) effect.current(out);
  };

  // The hold and the dwell on Voice are timed, so the machine needs a clock while a finger is down.
  useEffect(() => {
    if (gesture.phase === "idle") return;
    const timer = setInterval(() => feed({ type: "tick", x: 0, y: 0, t: performance.now() }), 40);
    return () => clearInterval(timer);
  }, [gesture.phase]);

  const ev = (type: GestureEvent["type"], e: PointerEvent) => ({ type, x: e.clientX, y: e.clientY, t: performance.now() });
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (pointer.current !== null) return;
    pointer.current = e.pointerId;
    e.currentTarget.setPointerCapture(e.pointerId);
    feed(ev("down", e));
  };
  const move = (e: PointerEvent) => { if (e.pointerId === pointer.current) feed(ev("move", e)); };
  const up = (e: PointerEvent) => { if (e.pointerId === pointer.current) { pointer.current = null; feed(ev("up", e)); } };
  const cancel = (e: PointerEvent) => { if (e.pointerId === pointer.current) { pointer.current = null; feed(ev("cancel", e)); } };

  return (
    <>
      <div
        className={`sw${recording ? " rec" : ""}${held ? " held" : ""}${sending && !recording ? " sending" : ""}${pulse ? ` pulse${pulse % 2}` : ""}`}
        data-testid="switcher"
        role="button"
        aria-label={recording ? "Voice note recording: swipe up to send, down to discard" : "Send: swipe up. Hold for the switcher"}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel}
        onContextMenu={(e) => e.preventDefault()}
      />
      {recording && (
        <span className="rec-time mono" role="timer">
          <i className="rec-dot" aria-hidden="true" />{clock(elapsed)}{held && " · held"}
        </span>
      )}
      {/* On the page itself: inside the chat, the chat's own effects would move and clip it (tablet landscape). */}
      {gesture.phase === "radial" && createPortal(
        <div className="radial" aria-hidden="true">
          {RADIAL.map((o) => {
            const a = (o.angle * Math.PI) / 180;
            return (
              <span key={o.id} className={`opt${gesture.target === o.id ? " on" : ""}`} data-opt={o.id}
                style={{ left: gesture.x + REACH * Math.cos(a), top: gesture.y - REACH * Math.sin(a) }}>
                {o.label}
              </span>
            );
          })}
          <span className="origin" style={{ left: gesture.x, top: gesture.y }} />
        </div>, document.body)}
    </>
  );
}
