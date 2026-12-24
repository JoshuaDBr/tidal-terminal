import type { ChatMessage, Message, Reaction } from "./api.ts";

/**
 * Release 2, send feedback (D1–D8). Pure rules, kept apart from the components so the unit tests reach them.
 */

/** A text sent from this browser that history does not show yet (D1). */
export interface PendingSend {
  localId: string;
  text: string;
  /** "sending" until the POST answers; then the daemon's delivery from its answer; "failed" when the POST fails. */
  state: string;
  /** The daemon's message id, once the POST answered. */
  messageId?: string;
  /** My messages with this text that history held when this one was sent: a later one is this message. */
  known: string[];
  /** A voice note (0.5.1): its file name, which history shows too, and a local address to play it from. */
  voice?: { name: string; url: string; note: Blob };
}

let next = 0;
export function newPending(text: string, history: Message[]): PendingSend {
  next += 1;
  return { localId: `local-${Date.now().toString(36)}-${next}`, text, state: "sending", known: history.filter((m) => m.from === "me" && m.text === text).map((m) => m.id) };
}

/** A voice note on its way. Its id is the one it is kept under on this device. */
export function pendingVoice(localId: string, name: string, note: Blob, url: string, state = "sending"): PendingSend {
  return { localId, text: name, state, known: [], voice: { name, url, note } };
}

/** Whether history already holds this pending send (so the real message replaces it, D1). */
export function landed(p: PendingSend, history: Message[], claimed: Set<string> = new Set()): boolean {
  if (p.messageId) return history.some((m) => m.id === p.messageId);
  if (p.voice) return history.some((m) => m.from === "me" && m.file?.name === p.voice!.name);
  // The stream can bring the message before the POST answers: the first new message of mine with the same text.
  return history.some((m) => m.from === "me" && m.text === p.text && !p.known.includes(m.id) && !claimed.has(m.id));
}

/** History plus the pending sends it does not hold yet, each as a message of mine at the end (D1, T6). */
export function withPending(history: Message[], pending: PendingSend[]): ChatMessage[] {
  const claimed = new Set(pending.flatMap((p) => (p.messageId ? [p.messageId] : [])));
  const shown = pending.filter((p) => !landed(p, history, claimed));
  if (!shown.length) return history;
  const chat = history[0]?.chat ?? "";
  return [...history, ...shown.map((p): ChatMessage => ({ id: p.localId, chat, from: "me", text: p.text, timestamp: Date.now(), delivery: p.state, nick: null, local: true, ...(p.voice ? { audio: { name: p.voice.name, url: p.voice.url } } : {}) }))];
}

/** Drops the pending sends history now holds. Returns the same array when nothing changed. */
export function prune(pending: PendingSend[], history: Message[]): PendingSend[] {
  const claimed = new Set(pending.flatMap((p) => (p.messageId ? [p.messageId] : [])));
  const kept = pending.filter((p) => !landed(p, history, claimed));
  return kept.length === pending.length ? pending : kept;
}

/** How a delivery value shows on my message (D2, D6): the bubble's class and its label. */
export interface DeliveryLook { cls: "" | "pending" | "failed"; label: string | null; pulse: "sending" | "sent" | "slow" | null }
export function deliveryLook(delivery: string | null | undefined): DeliveryLook {
  switch (delivery) {
    case "sending": return { cls: "pending", label: "sending", pulse: "sending" };
    case "sent": return { cls: "pending", label: "sent", pulse: "sent" };
    case "waiting": return { cls: "pending", label: "waiting for agent", pulse: "slow" };
    case "queued": return { cls: "pending", label: "retrying", pulse: "slow" };
    case "held": return { cls: "pending", label: "held until agent returns", pulse: "slow" };
    case "failed": return { cls: "failed", label: "not delivered", pulse: null };
    default: return { cls: "", label: null, pulse: null }; // delivered, seen, or an older message without a value
  }
}

/** The pulse behind the chat (D3, D6): driven by my latest message. */
export function latestPulse(messages: Message[]): { pulse: DeliveryLook["pulse"]; id: string | null } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.from === "me" && !m.press) return { pulse: deliveryLook(m.delivery).pulse, id: m.id };
  }
  return { pulse: null, id: null };
}

/**
 * The Enter key in the text box (D8): on a laptop Enter sends and Shift+Enter makes a line; on touch, Return sends
 * only with "Return sends" on. Never while an input method is composing.
 */
export function enterSends(e: { key: string; shiftKey: boolean; isComposing: boolean }, touch: boolean, returnSends: boolean): boolean {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return false;
  return !touch || returnSends;
}

/**
 * Reactions on a message (D4, D7): on my messages, the agent's seen reaction becomes its glyph, first; every other
 * reaction is an emoji tag. Agent messages carry no glyph. `isSeen` says which reaction is the agent's seen one.
 */
export function reactionRow(message: Message, isSeen: (r: Reaction) => boolean): { seen: boolean; emoji: Reaction[] } {
  const list = (message.reactions ?? []).filter((r) => r.emoji);
  if (message.from !== "me") return { seen: false, emoji: list };
  const seen = list.some(isSeen);
  return { seen, emoji: list.filter((r) => !isSeen(r)) };
}

/**
 * Each agent's "seen" emoji (D4), by agent id. Empty in release 2 (B0, Mainiak Dec 17 2026): the seen reaction shows
 * as the emoji the agent sends. The patch fills this in, and the glyph takes its place.
 */
export const SEEN_EMOJI: Record<string, string> = {};
export function seenBy(agent: string): (r: Reaction) => boolean {
  const emoji = SEEN_EMOJI[agent];
  return (r) => !!emoji && r.by !== "me" && r.emoji === emoji;
}
