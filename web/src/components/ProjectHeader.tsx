import { useState } from "react";
import { api, type HeaderProject, type SwitchState, type ApprovalItem } from "../lib/api.ts";
import { AlertTriangle } from "./AlertTriangle.tsx";

const LABEL: Record<SwitchState, string> = { direct: "Direct", approval: "Approval", readonly: "Read-only", off: "Off" };
const ORDER: SwitchState[] = ["direct", "approval", "readonly", "off"];

type Confirm =
  | { kind: "off" | "remove"; agent: string; chats: string[]; children: string[] }
  | { kind: "restart"; agent: string; canRestart: boolean };

/**
 * One project's header row (0.4.0 P2 B6; mockups 1–3; PRD Step 11). One switch per agent; "+" adds at Approval.
 * Off and removal confirm first, naming the chats that freeze (D11, D14). In an update, inherited agents show
 * "from parent" or "set here" with "Revert to parent permission"; Off is not offered for them (D10).
 */
export function ProjectHeader({ project, parentName, agents, onProjects, approvals = [], onApprovals }: { project: HeaderProject; parentName: string | null; agents: string[]; onProjects: (p: HeaderProject[]) => void; approvals?: ApprovalItem[]; onApprovals?: (project: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<{ projects?: HeaderProject[] }>) => {
    setError(null);
    try { const r = await fn(); if (r.projects) onProjects(r.projects); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const inHeader = new Set(project.switches.map((s) => s.agent));
  const name = project.name;
  const mine = approvals.filter((i) => i.project === name);

  const add = async (agent: string) => {
    setAdding(false);
    await act(async () => {
      const r = await api.addAgent(name, agent);
      if (r.choice) setConfirm({ kind: "restart", agent, canRestart: r.choice === "restart" });
      return r;
    });
  };
  const ask = async (kind: "off" | "remove", agent: string) => {
    await act(async () => { const i = await api.impact(name, agent); setConfirm({ kind, agent, ...i }); return {}; });
  };
  const choose = (agent: string, state: SwitchState) => (state === "off" ? ask("off", agent) : act(() => api.setSwitch(name, agent, state)));

  return (
    <div className="project-header" data-testid={`project-header-${name}`}>
      <div className="ph-title">
        <span>{parentName ? <>{parentName} <span className="muted">›</span> {name}</> : name}</span>
        {mine.length > 0 && <button type="button" className={`badge${mine.some((i) => i.kind === "conflict") ? " warn" : ""}`} title="Waiting for approval: open the Approvals tab for this project" aria-label={`${mine.length} waiting for approval in ${name}`} onClick={() => onApprovals?.(name)} data-testid="ph-approvals">{mine.length}</button>}
        <button className="ib add" aria-label={`Add an agent to ${name}`} onClick={() => setAdding((a) => !a)} data-testid="ph-add">+</button>
      </div>
      {adding && (
        <div className="ph-pick" role="menu">
          {agents.map((a) => (
            <button key={a} role="menuitem" onClick={() => void add(a)} data-testid={`ph-pick-${a}`}>
              {a}{inHeader.has(a) && project.switches.find((s) => s.agent === a)?.mount === "failed" ? " · failed to connect" : inHeader.has(a) && project.switches.find((s) => s.agent === a)?.mount !== "ready" ? " · setting up" : inHeader.has(a) ? " · added" : ""}
            </button>
          ))}
        </div>
      )}
      <div className="ph-switches">
        {project.switches.map((s) => {
          const inherited = s.source === "from parent" || s.source === "set here";
          const settingUp = s.mount === "requested" || s.mount === "restart" || (s.mount === "none" && s.state !== "off");
          const failed = s.mount === "failed" && s.state !== "off";
          return (
            <div key={s.agent} className="ph-switch" data-testid={`ph-${s.agent}`}>
              <div className="ph-agent">{s.agent}{parentName && <small className="muted"> · {s.source}</small>}</div>
              {failed ? (
                <div className="ph-failed" role="alert" data-testid={`ph-failed-${s.agent}`}>
                  <span><AlertTriangle /> Failed to connect</span>
                  <button onClick={() => void act(() => api.connect(s.agent))} data-testid={`ph-try-${s.agent}`}>Try now</button>
                </div>
              ) : settingUp ? (
                <div className="ph-setup" data-testid={`ph-setup-${s.agent}`}>
                  ⟳ setting up{s.mount === "restart" && s.working ? ` — waits for ${s.agent} to finish` : s.mount === "requested" ? " — waiting for approval" : ""}
                </div>
              ) : (
                <div className="seg ph-states" role="radiogroup" aria-label={`${s.agent} access to ${name}`}>
                  {ORDER.filter((st) => !(inherited && st === "off")).map((st) => (
                    <button key={st} role="radio" aria-checked={s.state === st} className={s.state === st ? "on" : ""}
                      disabled={inherited && s.source === "from parent" && s.state === "off"}
                      onClick={() => s.state !== st && void choose(s.agent, st)} data-testid={`ph-${s.agent}-${st}`}>{LABEL[st]}</button>
                  ))}
                </div>
              )}
              {s.source === "set here" && <button className="link" onClick={() => void act(() => api.revert(name, s.agent))} data-testid={`ph-revert-${s.agent}`}>Revert to parent permission</button>}
              {!inherited && <button className="link muted" onClick={() => void ask("remove", s.agent)} data-testid={`ph-remove-${s.agent}`}>Remove</button>}
            </div>
          );
        })}
        {!project.switches.length && <div className="muted">No agents yet. "+" adds one at Approval.</div>}
      </div>
      {error && <div className="ph-error" role="alert">{error}</div>}
      {confirm && (
        <div className="ph-confirm" role="dialog" aria-label="Confirm" data-testid="ph-confirm">
          {confirm.kind === "restart" ? (
            <>
              <strong>{confirm.agent} is still setting up.</strong>
              <p>{confirm.canRestart ? `The restart waits for ${confirm.agent} to finish its turn. Restart now cuts the turn off.` : "The mount is waiting for approval in NanoClaw."}</p>
              <div className="ph-actions">
                <button onClick={() => setConfirm(null)} data-testid="ph-wait">Wait for turn end</button>
                {confirm.canRestart && <button className="danger" onClick={() => { const a = confirm.agent; setConfirm(null); void act(() => api.restartNow(a)); }} data-testid="ph-restart-now">Restart now</button>}
              </div>
            </>
          ) : (
            <>
              <strong>{confirm.kind === "off" ? `Switch ${confirm.agent} Off for ${name}?` : `Remove ${confirm.agent} from ${name}?`}</strong>
              {confirm.chats.length > 0 && <p>{confirm.agent} owns {confirm.chats.length} chat{confirm.chats.length === 1 ? "" : "s"} here: {confirm.chats.map((c) => `"${c}"`).join(", ")}. They freeze: readable, no new messages, until {confirm.agent} is switched back on.</p>}
              {confirm.kind === "remove" && confirm.children.length > 0 && <p>It also leaves {confirm.children.join(", ")}.</p>}
              <p className="muted">Unsynced edits go to the queue; the project leaves {confirm.agent}'s folder at its turn end.</p>
              <div className="ph-actions">
                <button onClick={() => setConfirm(null)} data-testid="ph-cancel">Cancel</button>
                <button className="danger" data-testid="ph-confirm-go" onClick={() => {
                  const c = confirm; setConfirm(null);
                  void act(() => (c.kind === "off" ? api.setSwitch(name, c.agent, "off") : api.removeAgent(name, c.agent)));
                }}>{confirm.kind === "off" ? "Switch Off" : "Remove"}</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
