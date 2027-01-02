import type { ChatMessage } from "./api.ts";

/**
 * Where in the conversation a voice note began and where it was finished (1.0.0 item 27). The marks travel in the
 * note's file name, the one part of a voice note that reaches the agent along with it:
 * "voice-2026-12-27-20-03-10 began after alleniak (Sounds good) finished after Mainiak (Which colour).webm".
 * The time is when it began (UTC). A note no message passed during carries no words: its own place says it all.
 */
export interface Mark { id: string; words: string }

/** Only letters, digits and plain punctuation, so the words are safe in any file name. */
function plain(text: string, max: number): string {
  const s = text.replace(/[^\p{L}\p{N}\p{M} ,'!-]+/gu, " ").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return s.slice(0, max).replace(/\s+\S*$/, "").trim();
}

/** The newest message, as a mark. */
export function markOf(messages: readonly ChatMessage[], agent: string): Mark | null {
  const m = messages.at(-1);
  if (!m) return null;
  const said = m.file?.voice || m.audio ? "a voice note" : m.file ? "a file" : plain(m.press ? m.press.label : m.text, 45) || "a message";
  return { id: m.id, words: `${m.from === "me" ? "Mainiak" : plain(m.nick || agent, 24) || "the agent"} (${said})` };
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** `to` is the newest message when he stopped speaking, `now` the newest when the note is sent: a pause can lie between them. */
export function noteName(began: number, from: Mark | null, to: Mark | null, ext: string, now: Mark | null = to): string {
  const base = `voice-${new Date(began).toISOString().slice(0, 19).replace(/[:T]/g, "-")}`;
  if ((from && !to) || (from?.id === to?.id && (!now || now.id === from?.id))) return `${base}.${ext}`;
  const full = `${base} began ${from ? `after ${from.words}` : "at the start"} finished ${to ? `after ${to.words}` : "at the start"}.${ext}`;
  // A file name holds 255 bytes; the server keeps 200 characters.
  return full.length <= 200 && bytes(full) <= 240 ? full : `${base}.${ext}`;
}

/** The marks read back from a file name; null for a note without them. */
export function readMarks(name: string): { began: string; finished: string } | null {
  const m = /^voice-[\d-]{19} began (at the start|after .+?\)) finished (at the start|after .+\))\.\w+$/.exec(name);
  if (!m) return null;
  const say = (s: string) => s.replace(/^after /, "").replace(/^(.+?) \((.*)\)$/, (_, who: string, what: string) => (/^(a voice note|a file|a message)$/.test(what) ? `${what} from ${who}` : `${who}: “${what}”`));
  const place = (s: string) => (s === "at the start" ? s : `after ${say(s)}`);
  return { began: place(m[1]), finished: place(m[2]) };
}

/** When a marked note began, from its name. */
export function beganAt(name: string): number | null {
  const m = /^voice-(\d{4}-\d\d-\d\d)-(\d\d)-(\d\d)-(\d\d) /.exec(name);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : null;
}

/** Per message id: a note began right after it, still being recorded or already sent. Only where something followed. */
export function beginnings(messages: readonly ChatMessage[], recording: number | null): Map<string, "now" | "sent"> {
  const out = new Map<string, "now" | "sent">();
  const mark = (t: number, kind: "now" | "sent") => {
    let at = -1;
    // The name keeps whole seconds; a message in the same second counts as before.
    messages.forEach((m, i) => { if (m.timestamp < t + 1000) at = i; });
    if (at >= 0 && at < messages.length - 1) out.set(messages[at].id, kind);
  };
  for (const m of messages) {
    const name = m.file?.name ?? m.audio?.name;
    const t = name && readMarks(name) ? beganAt(name) : null;
    if (t !== null) mark(t, "sent");
  }
  if (recording !== null) mark(recording, "now");
  return out;
}
