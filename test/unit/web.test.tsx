import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  DWELL_MS, HOLD_MS, IDLE, SWIPE_PX, VOICE_LIMIT_MS, clock, moveItem, pick, step, voiceStep,
  type Effect, type Gesture, type GestureEvent, type Voice,
} from "../../web/src/lib/gesture.ts";
import { Markdown } from "../../web/src/lib/markdown.tsx";

/** Runs a pointer sequence through the switcher and collects the effects. */
function run(events: GestureEvent[], recording = false): { g: Gesture; effects: Effect[] } {
  let g: Gesture = IDLE;
  const effects: Effect[] = [];
  for (const e of events) {
    const [next, fx] = step(g, e, recording);
    g = next;
    if (fx) effects.push(fx);
  }
  return { g, effects };
}
const ev = (type: GestureEvent["type"], x: number, y: number, t: number): GestureEvent => ({ type, x, y, t });

describe("T17 send-switcher", () => {
  it("swipe up sends", () => {
    expect(run([ev("down", 300, 600, 0), ev("move", 302, 580, 40), ev("move", 304, 600 - SWIPE_PX - 2, 80)]).effects).toEqual(["send"]);
  });
  it("a sideways drag is not a send", () => {
    expect(run([ev("down", 300, 600, 0), ev("move", 240, 560, 60), ev("up", 240, 560, 90)]).effects).toEqual([]);
  });
  it("a tap only pulses", () => {
    expect(run([ev("down", 300, 600, 0), ev("up", 301, 600, 120)]).effects).toEqual(["pulse"]);
  });
  it("hold opens the radial; release on an option picks it", () => {
    const { effects } = run([ev("down", 300, 600, 0), ev("tick", 300, 600, HOLD_MS), ev("move", 300, 540, HOLD_MS + 50), ev("up", 300, 540, HOLD_MS + 90)]);
    expect(effects).toEqual(["radial", "chat"]);
    expect(run([ev("down", 300, 600, 0), ev("tick", 300, 600, HOLD_MS), ev("up", 250, 550, HOLD_MS + 90)]).effects).toEqual(["radial", "agents"]);
  });
  it("release at the centre picks nothing", () => {
    expect(run([ev("down", 300, 600, 0), ev("tick", 300, 600, HOLD_MS), ev("up", 302, 601, HOLD_MS + 90)]).effects).toEqual(["radial"]);
  });
  it("dwelling on Voice starts recording without lifting; lifting is harmless; the same hold up sends, down discards", () => {
    const { g, effects } = run([ev("down", 300, 600, 0), ev("tick", 300, 600, HOLD_MS), ev("move", 240, 600, HOLD_MS + 20), ev("tick", 240, 600, HOLD_MS + 20 + DWELL_MS)]);
    expect(effects).toEqual(["radial", "voice-start"]);
    expect(g).toMatchObject({ phase: "press", voice: true });
    const to = [ev("down", 300, 600, 0), ev("tick", 300, 600, HOLD_MS), ev("move", 240, 600, HOLD_MS + 20), ev("tick", 240, 600, HOLD_MS + 20 + DWELL_MS)];
    const at = HOLD_MS + DWELL_MS;
    expect(run([...to, ev("up", 240, 600, at + 100)]).effects).toEqual(["radial", "voice-start"]);
    expect(run([...to, ev("move", 240, 480, at + 200), ev("up", 240, 480, at + 220)]).effects).toEqual(["radial", "voice-start", "voice-send"]);
    expect(run([...to, ev("move", 240, 720, at + 200), ev("up", 240, 720, at + 220)]).effects).toEqual(["radial", "voice-start", "voice-discard"]);
  });
  it("moving before the hold time is not a hold", () => {
    expect(run([ev("down", 300, 600, 0), ev("move", 320, 600, 100), ev("tick", 320, 600, HOLD_MS + 10)]).effects).toEqual([]);
  });
});

describe("T21 voice on the switcher", () => {
  it("while recording: up sends the note, down discards, a tap and a hold do nothing", () => {
    expect(run([ev("down", 300, 600, 0), ev("move", 300, 550, 60)], true).effects).toEqual(["voice-send"]);
    expect(run([ev("down", 300, 600, 0), ev("move", 300, 650, 60)], true).effects).toEqual(["voice-discard"]);
    expect(run([ev("down", 300, 600, 0), ev("up", 300, 600, 60)], true).effects).toEqual([]);
    expect(run([ev("down", 300, 600, 0), ev("tick", 300, 600, HOLD_MS * 3), ev("up", 300, 600, HOLD_MS * 3)], true).effects).toEqual([]);
  });
  it("the recorder latches, stops at the limit and waits for a swipe", () => {
    let v: Voice = { mode: "off" };
    const fx: unknown[] = [];
    for (const e of [{ type: "start", t: 0 }, { type: "tick", t: 60_000 }, { type: "tick", t: VOICE_LIMIT_MS }, { type: "tick", t: VOICE_LIMIT_MS + 60_000 }, { type: "send", t: VOICE_LIMIT_MS + 90_000 }] as const) {
      const [next, f] = voiceStep(v, e);
      v = next;
      fx.push(f);
    }
    expect(fx).toEqual(["record", null, "stop", null, "upload"]);
    expect(v).toEqual({ mode: "off" });
    expect(voiceStep({ mode: "held", since: 0 }, { type: "discard", t: 1 })).toEqual([{ mode: "off" }, "drop"]);
  });
  it("clock and pick", () => {
    expect(clock(0)).toBe("0:00");
    expect(clock(VOICE_LIMIT_MS)).toBe("4:00");
    expect(clock(61_900)).toBe("1:01");
    expect(pick(-60, 0)).toBe("voice");
    expect(pick(-40, -40)).toBe("agents");
    expect(pick(0, -60)).toBe("chat");
    expect(pick(5, 5)).toBe(null);
    expect(pick(60, 40)).toBe(null);
  });
});

describe("strip order", () => {
  it("moves one item", () => {
    expect(moveItem(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b"], 5, 0)).toEqual(["a", "b"]);
  });
});

describe("Markdown", () => {
  const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);
  it("renders blocks and inline marks", () => {
    expect(html("# Title\nsome **bold** and *it* and `code`")).toBe('<p class="md-h">Title</p><p>some <strong>bold</strong> and <em>it</em> and <code>code</code></p>');
    expect(html("- one\n- two")).toBe("<ul><li>one</li><li>two</li></ul>");
    expect(html("1. one\n2. two")).toBe("<ol><li>one</li><li>two</li></ol>");
    expect(html("```\na **b**\n```")).toBe('<pre class="md-code"><code>a **b**</code></pre>');
    expect(html("> quoted")).toBe("<blockquote><p>quoted</p></blockquote>");
  });
  it("never renders HTML or unsafe links", () => {
    expect(html("<img src=x onerror=alert(1)>")).toBe("<p>&lt;img src=x onerror=alert(1)&gt;</p>");
    expect(html("[x](javascript:alert(1))")).not.toContain("href");
    expect(html("[site](https://example.com)")).toBe('<p><a href="https://example.com" target="_blank" rel="noopener noreferrer nofollow">site</a></p>');
    expect(html("see https://example.com/a.")).toBe('<p>see <a href="https://example.com/a" target="_blank" rel="noopener noreferrer nofollow">https://example.com/a</a>.</p>');
  });
  it("leaves snake_case alone", () => {
    expect(html("a_b_c")).toBe("<p>a_b_c</p>");
  });
});
