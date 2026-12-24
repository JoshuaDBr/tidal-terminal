/**
 * The fused send-switcher (D48) and the voice note rules (D5, D10) as pure state machines, so the pointer behaviour is
 * tested without a browser. Components feed pointer events and a clock tick in, and act on the effect that comes out.
 */

/** Hold this long without moving to open the radial (D48: ~0.4 s). */
export const HOLD_MS = 400;
/** Movement up (or down) past this is a swipe. */
export const SWIPE_PX = 36;
/** Movement under this still counts as holding still. */
export const SLOP_PX = 10;
/** Resting on the voice option this long starts recording (D5: a short hold). */
export const DWELL_MS = 300;
/** The thumb must leave the centre by this much before an option is picked. */
export const PICK_PX = 28;
/** Longest voice note (D5); at the limit recording stops and waits for a swipe (D10). */
export const VOICE_LIMIT_MS = 4 * 60 * 1000;

export type RadialOption = "voice" | "agents" | "chat";
/** Fanned up and left of the thumb in the bottom-right corner; the angle is screen degrees (0 = right, 90 = up). */
export const RADIAL: readonly { id: RadialOption; label: string; angle: number }[] = [
  { id: "voice", label: "Voice", angle: 180 },
  { id: "agents", label: "Agents", angle: 135 },
  { id: "chat", label: "Chat", angle: 90 },
];

export type Gesture =
  | { phase: "idle" }
  | { phase: "press"; x: number; y: number; t: number; moved: boolean; /** The same hold that started a voice note: it can go on into the swipe (0.5.1). */ voice?: true }
  | { phase: "radial"; x: number; y: number; target: RadialOption | null; since: number; /** Where the thumb is now, once it moved. */ at?: { x: number; y: number } };

export type GestureEvent = { type: "down" | "move" | "up" | "tick" | "cancel"; x: number; y: number; t: number };

export type Effect = "send" | "pulse" | "radial" | "agents" | "chat" | "voice-start" | "voice-send" | "voice-discard" | null;

export const IDLE: Gesture = { phase: "idle" };

/** The option the thumb points at, or none while it is still near the centre. */
export function pick(dx: number, dy: number): RadialOption | null {
  if (Math.hypot(dx, dy) < PICK_PX) return null;
  const angle = (Math.atan2(-dy, dx) * 180) / Math.PI;
  const a = angle < -90 ? angle + 360 : angle;
  let best: RadialOption | null = null, gap = Infinity;
  for (const o of RADIAL) {
    const d = Math.abs(o.angle - a);
    if (d < gap) { gap = d; best = o.id; }
  }
  return gap <= 45 ? best : null;
}

/** The finger is still down as a note starts: a swipe from here sends or discards it, and lifting changes nothing. */
export function voiceHold(x: number, y: number, t: number): Gesture {
  return { phase: "press", x, y, t, moved: true, voice: true };
}

/**
 * One step of the switcher. While a voice note records (`recording`), a swipe up sends it and a swipe down discards
 * it; nothing else on the glow does anything, and lifting the finger never stops it (D5, D10).
 */
export function step(g: Gesture, e: GestureEvent, rec: boolean): [Gesture, Effect] {
  const recording = rec || (g.phase === "press" && !!g.voice);
  if (e.type === "cancel") return [IDLE, null];
  switch (g.phase) {
    case "idle":
      return e.type === "down" ? [{ phase: "press", x: e.x, y: e.y, t: e.t, moved: false }, null] : [g, null];
    case "press": {
      const dx = e.x - g.x, dy = e.y - g.y;
      if (e.type === "move") {
        if (-dy >= SWIPE_PX && Math.abs(dx) < -dy) return [IDLE, recording ? "voice-send" : "send"];
        if (dy >= SWIPE_PX && Math.abs(dx) < dy && recording) return [IDLE, "voice-discard"];
        const moved = g.moved || Math.hypot(dx, dy) > SLOP_PX;
        if (moved !== g.moved) return [{ ...g, moved }, null];
      }
      if ((e.type === "tick" || e.type === "move") && !recording && !g.moved && e.t - g.t >= HOLD_MS) {
        return [{ phase: "radial", x: g.x, y: g.y, target: pick(dx, dy), since: e.t }, "radial"];
      }
      if (e.type === "up") return [IDLE, !g.moved && e.t - g.t < HOLD_MS && !recording ? "pulse" : null];
      return [g, null];
    }
    case "radial": {
      if (e.type === "move") {
        const target = pick(e.x - g.x, e.y - g.y);
        const at = { x: e.x, y: e.y };
        return target === g.target ? [{ ...g, at }, null] : [{ ...g, target, since: e.t, at }, null];
      }
      if (e.type === "tick" && g.target === "voice" && e.t - g.since >= DWELL_MS) return [voiceHold(g.at?.x ?? g.x, g.at?.y ?? g.y, e.t), "voice-start"];
      if (e.type === "up") {
        const target = pick(e.x - g.x, e.y - g.y) ?? g.target;
        return [IDLE, target === "voice" ? "voice-start" : target];
      }
      return [g, null];
    }
  }
}

export type Voice = { mode: "off" } | { mode: "recording"; since: number } | { mode: "held"; since: number };
export type VoiceEvent = { type: "start" | "tick" | "send" | "discard"; t: number };
/** What to do with the recorder: begin, stop and keep, stop and upload, stop and throw away. */
export type VoiceEffect = "record" | "stop" | "upload" | "drop" | null;

/** The recorder (D5, D10): only a send or a discard ends a note; the limit stops it and waits. */
export function voiceStep(v: Voice, e: VoiceEvent): [Voice, VoiceEffect] {
  if (v.mode === "off") return e.type === "start" ? [{ mode: "recording", since: e.t }, "record"] : [v, null];
  if (e.type === "send") return [{ mode: "off" }, "upload"];
  if (e.type === "discard") return [{ mode: "off" }, "drop"];
  if (e.type === "tick" && v.mode === "recording" && e.t - v.since >= VOICE_LIMIT_MS) return [{ mode: "held", since: v.since }, "stop"];
  return [v, null];
}

/** "m:ss", for the recording time on the glow and for players. */
export function clock(ms: number): string {
  const s = Math.floor(Math.max(ms, 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A list with one item moved, for the strip's drag order (D23). */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const [item] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, item);
  return out;
}
