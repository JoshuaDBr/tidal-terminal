import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { AgentView } from "../lib/api.ts";
import { statusLabel } from "../lib/glyphs.ts";
import { moveItem } from "../lib/gesture.ts";
import { Glyph } from "./Glyph.tsx";

interface Drag { id: number; from: number; y0: number; over: number; active: boolean }

/**
 * The agent strip (D21–D23, D68): glyph, light and short name for each agent, in Mainiak's order. Drag an agent up or
 * down to move it (pointer, so touch works too) or use Alt+Arrow keys; tap opens its standing chat.
 * The "grid" variant is the phone drawer's: same agents and order, no dragging (WF 22).
 */
export function Strip({ agents, current, onSelect, onReorder, variant = "strip" }: {
  agents: AgentView[]; current: string | null; onSelect: (id: string) => void; onReorder?: (order: string[]) => void; variant?: "strip" | "grid";
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const dragged = useRef(false);
  const ids = agents.map((a) => a.id);
  const canDrag = variant === "strip" && !!onReorder;

  const down = (e: PointerEvent<HTMLButtonElement>, i: number) => {
    if (!canDrag || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragged.current = false;
    setDrag({ id: e.pointerId, from: i, y0: e.clientY, over: i, active: false });
  };
  const move = (e: PointerEvent<HTMLButtonElement>) => {
    if (!drag || e.pointerId !== drag.id) return;
    const active = drag.active || Math.abs(e.clientY - drag.y0) > 6;
    if (!active) return;
    // Where it would land: past every other agent whose middle is above the pointer.
    let over = 0;
    items.current.forEach((el, k) => {
      if (!el || k === drag.from) return;
      const r = el.getBoundingClientRect();
      if (r.top + r.height / 2 < e.clientY) over++;
    });
    if (active !== drag.active || over !== drag.over) setDrag({ ...drag, active, over });
  };
  const up = (e: PointerEvent<HTMLButtonElement>) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.active) {
      dragged.current = true;
      if (drag.over !== drag.from) onReorder?.(moveItem(ids, drag.from, drag.over));
    }
    setDrag(null);
  };
  const key = (e: KeyboardEvent, i: number) => {
    if (!canDrag || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const to = i + (e.key === "ArrowUp" ? -1 : 1);
    if (to >= 0 && to < ids.length) onReorder?.(moveItem(ids, i, to));
  };

  // The drop line sits before the agent it would land in front of, among the others.
  const others = drag?.active ? ids.filter((_, k) => k !== drag.from) : [];
  const dropBefore = drag?.active ? (others[drag.over] ?? null) : undefined;

  return (
    <nav className={variant} aria-label="Agents">
      {agents.map((a, i) => (
        <div key={a.id} className="ag-cell">
          {dropBefore === a.id && <div className="drop" />}
          <button
            ref={(el) => { items.current[i] = el; }}
            className={`ag${a.id === current ? " on" : ""}${drag?.active && drag.from === i ? " drag" : ""}`}
            title={`${a.id}: ${statusLabel(a)}`}
            aria-current={a.id === current ? "page" : undefined}
            data-agent={a.id}
            onPointerDown={(e) => down(e, i)} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDrag(null)}
            onKeyDown={(e) => key(e, i)}
            onClick={() => { if (dragged.current) { dragged.current = false; return; } onSelect(a.id); }}
          >
            <Glyph code={a.glyph} light={a.light} state={a.state} unread={a.unread} />
            <small>{a.id}</small>
          </button>
        </div>
      ))}
      {dropBefore === null && <div className="drop" />}
    </nav>
  );
}
