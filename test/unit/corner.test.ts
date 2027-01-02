import { describe, expect, it } from "vitest";
import { cornerStep } from "../../web/src/lib/corner.ts";
import { IDLE, type Effect, type Gesture } from "../../web/src/lib/gesture.ts";
import { beganAt, beginnings, markOf, noteName, readMarks } from "../../web/src/lib/marks.ts";
import type { ChatMessage } from "../../web/src/lib/api.ts";

/** Puts a finger down, waits, moves it and lifts it; every effect that came out. */
function finger(text: boolean, dx: number, dy: number, hold = 0): Effect[] {
  let g: Gesture = IDLE; const out: Effect[] = [];
  const feed = (type: "down" | "move" | "up" | "tick", x: number, y: number, t: number) => { const [n, f] = cornerStep(g, { type, x, y, t }, text); g = n; if (f) out.push(f); };
  feed("down", 0, 0, 0);
  if (hold) feed("tick", 0, 0, hold);
  if (dx || dy) for (let i = 1; i <= 8; i++) feed("move", (dx * i) / 8, (dy * i) / 8, hold + i);
  feed("up", dx, dy, hold + 50);
  expect(g).toEqual(IDLE);
  return out;
}
describe("1.0.0 the corner while a voice note records (item 27)", () => {
  it("a swipe up sends the text when the box holds any, otherwise the voice note, and acts once however long it is", () => {
    for (const dy of [-60, -170]) {
      expect(finger(true, 0, dy)).toEqual(["send"]);
      expect(finger(false, 0, dy)).toEqual(["voice-send"]);
    }
  });

  it("a swipe down discards only while the box is empty", () => {
    expect(finger(true, 0, 60)).toEqual([]);
    expect(finger(false, 0, 60)).toEqual(["voice-discard"]);
  });

  it("a tap pauses; a hold and a swipe to the right do nothing", () => {
    for (const text of [true, false]) {
      expect(finger(text, 0, 0)).toEqual(["voice-pause"]);
      expect(finger(text, 0, 0, 500)).toEqual([]);
      expect(finger(text, 60, 0)).toEqual([]);
    }
  });
});

describe("1.0.0 voice note marks (item 27)", () => {
  const msg = (id: string, from: string, text: string, timestamp: number, extra: Partial<ChatMessage> = {}) => ({ id, from, text, timestamp, ...extra }) as ChatMessage;
  const t0 = Date.parse("2026-12-27T20:03:10.400Z");
  const list = [msg("1", "a", "Sounds good.\n\n**Next**: what / which?", t0 - 5000), msg("2", "me", "Which colour?", t0 + 5000), msg("3", "a", "", t0 + 9000, { file: { name: "x.png" } } as never)];

  it("the name carries where it began and was finished, and both read back", () => {
    const name = noteName(t0, markOf(list.slice(0, 1), "regalis"), markOf(list.slice(0, 2), "regalis"), "webm");
    expect(name).toBe("voice-2026-12-27-20-03-10 began after regalis (Sounds good Next what which) finished after Mainiak (Which colour).webm");
    expect(readMarks(name)).toEqual({ began: "after regalis: “Sounds good Next what which”", finished: "after Mainiak: “Which colour”" });
    expect(beganAt(name)).toBe(Date.parse("2026-12-27T20:03:10Z"));
    const other = noteName(t0, null, markOf(list, "regalis"), "m4a");
    expect(readMarks(other)).toEqual({ began: "at the start", finished: "after a file from regalis" });
  });

  it("nothing passed during it: a plain name; long or foreign words stay within a file name", () => {
    const one = markOf(list.slice(0, 1), "regalis");
    expect(noteName(t0, one, one, "webm")).toBe("voice-2026-12-27-20-03-10.webm");
    expect(readMarks("voice-2026-12-27-20-03-10.webm")).toBeNull();
    const far = (s: string) => markOf([msg(s, "a", s.repeat(90), 1)], "regalis");
    for (const s of ["word ", "漢字 ", "😀"]) {
      const name = noteName(t0, far(s), far(s + "x"), "webm");
      expect(name.length).toBeLessThanOrEqual(200);
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(240);
    }
  });

  it("a note paused before anything passed keeps its marks when a message went by before it was sent", () => {
    const one = markOf(list.slice(0, 1), "regalis"), two = markOf(list.slice(0, 2), "regalis");
    const name = noteName(t0, one, one, "webm", two);
    expect(readMarks(name)).toEqual({ began: "after regalis: “Sounds good Next what which”", finished: "after regalis: “Sounds good Next what which”" });
    expect([...beginnings([...list, msg("4", "me", name, t0 + 20000, { file: { name, voice: {} } } as never)], null)]).toEqual([["1", "sent"]]);
    // Begun and paused in an empty chat.
    expect(readMarks(noteName(t0, null, null, "webm", two))).toEqual({ began: "at the start", finished: "at the start" });
    // Nothing went by, or the messages are not loaded: as before.
    expect(noteName(t0, one, one, "webm", one)).toBe("voice-2026-12-27-20-03-10.webm");
    expect(noteName(t0, one, one, "webm", null)).toBe("voice-2026-12-27-20-03-10.webm");
    expect(readMarks(noteName(t0, one, two, "webm", null))).not.toBeNull();
    // Begun after a message, finished with the list not loaded: that place is not known, so none is claimed.
    expect(noteName(t0, one, null, "webm", two)).toBe("voice-2026-12-27-20-03-10.webm");
  });

  it("the place in the list where it began, only once something followed", () => {
    expect([...beginnings(list, t0)]).toEqual([["1", "now"]]);
    expect([...beginnings(list.slice(0, 1), t0)]).toEqual([]);
    const name = noteName(t0, markOf(list.slice(0, 1), "a"), markOf(list, "a"), "webm");
    expect([...beginnings([...list, msg("4", "me", name, t0 + 20000, { file: { name, voice: {} } } as never)], null)]).toEqual([["1", "sent"]]);
  });
});
