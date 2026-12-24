import type { StreamMessage } from "../../../server/app.ts";
import type { IdentityStatus, Message, MessageFile, Reaction } from "../../../server/ghostly/bridge.ts";
import type { AgentView } from "../../../server/standing.ts";
import type { HeaderProject } from "../../../server/switch-api.ts";
import type { SwitchState } from "../../../server/switches.ts";
import type { ProjectChat } from "../../../server/chats.ts";
import type { PanelView, SlotView } from "../../../server/panel.ts";
import type { DeletedList, FileHistory, FileKind, FileList, FileVersion, ProjectFile } from "../../../server/files.ts";
import type { GuestCall } from "../../../server/guests.ts";

/** 0.4.0 P4: a chat's guest calls and who a tag may name. */
export interface GuestView { calls: GuestCall[]; eligible: string[] }

/** 0.4.0 P3: the sidebar's state from the server. */
export interface SidebarChat extends ProjectChat { frozen: boolean; lastMessageAt: number }
export interface SidebarData { order: string[]; archivedProjects: string[]; chats: SidebarChat[]; seen: Record<string, number> }

export type { DeletedList, FileHistory, FileVersion, FileKind, FileList, ProjectFile, PanelView, SlotView, AgentView, HeaderProject, SwitchState, IdentityStatus, Message, MessageFile, Reaction, StreamMessage };
/** A message as the chat shows it: from history, or `local`, a send history does not hold yet (D1). */
export type ChatMessage = Message & { local?: boolean; /** A voice note not in history yet, played from this device (0.5.1). */ audio?: { name: string; url: string } };

/** A refusal from the server, with its HTTP status. */
export class ApiError extends Error { status: number; constructor(message: string, status: number) { super(message); this.status = status; } }
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? body.message ?? res.statusText, res.status);
  return body as T;
}
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const swPath = (project: string, agent: string) => `/api/projects/${encodeURIComponent(project)}/switches/${encodeURIComponent(agent)}`;
const slotPath = (project: string, file: string) => `/api/projects/${encodeURIComponent(project)}/panel/slots/${encodeURIComponent(file)}`;
const chatPath = (identity: string, chat: string) => `/api/identities/${encodeURIComponent(identity)}/chats/${encodeURIComponent(chat)}`;

export interface ApprovalFile { path: string; base: string | null; proposed: string | null; theirs?: string | null }
export interface ApprovalItem { id: number; agent: string; project: string; kind: "approval" | "conflict"; reason: string; files: ApprovalFile[]; status: string; at: number; note: string | null }
export interface MergeView { base: string; mine: string; theirs: string; merged: string; clean: boolean }
type Items = { items: ApprovalItem[] };

export const api = {
  // 0.5.0: the project panel.
  panel: (project: string) => call<PanelView>(`/api/projects/${encodeURIComponent(project)}/panel`),
  panelLimit: (project: string, slots: number) => call<PanelView>(`/api/projects/${encodeURIComponent(project)}/panel`, json("PUT", { slots })),
  setSlot: (project: string, file: string, change: { title?: string; featured?: boolean; locked?: boolean }) => call<PanelView>(slotPath(project, file), json("PUT", change)),
  tick: (project: string, file: string, index: number, text: string, done: boolean) => call<PanelView>(`${slotPath(project, file)}/tick`, json("POST", { index, text, done })),
  files: (project: string) => call<FileList>(`/api/projects/${encodeURIComponent(project)}/files`),
  deletedFiles: (project: string) => call<DeletedList>(`/api/projects/${encodeURIComponent(project)}/files/deleted`),
  fileHistory: (project: string, path: string) => call<FileHistory>(`/api/projects/${encodeURIComponent(project)}/file/history?path=${encodeURIComponent(path)}`),
  restoreFile: (project: string, path: string, commit: string) => call<unknown>(`/api/projects/${encodeURIComponent(project)}/file/restore`, json("POST", { path, commit })),
  writeFile: (project: string, path: string, text: string, base: string) => call<unknown>(`/api/projects/${encodeURIComponent(project)}/file`, json("PUT", { path, text, base })),
  saveToProject: (project: string, identity: string, file: MessageFile) => call<{ path: string }>(`/api/projects/${encodeURIComponent(project)}/attachments`, json("POST", { identity, file: file.id, name: file.name })),
  promote: (project: string, category: string, slots: string[]) => call<PanelView>(`/api/projects/${encodeURIComponent(project)}/promote`, json("POST", { category, slots })),
  tickSpec: (project: string, line: number, text: string, done: boolean) => call<PanelView>(`/api/projects/${encodeURIComponent(project)}/spec/tick`, json("POST", { line, text, done })),
  clearSlot: (project: string, file: string) => call<PanelView>(slotPath(project, file), { method: "DELETE" }),
  approvals: () => call<Items>("/api/approvals"),
  approvalFile: (id: number, path: string) => call<MergeView>(`/api/approvals/${id}/file?path=${encodeURIComponent(path)}`),
  approve: (id: number, paths?: string[], reason?: string) => call<Items>(`/api/approvals/${id}/approve`, json("POST", { paths, reason })),
  reject: (id: number, reason?: string) => call<Items>(`/api/approvals/${id}/reject`, json("POST", { reason })),
  approveAll: (agent: string, project?: string) => call<Items>("/api/approvals/approve-all", json("POST", { agent, project })),
  resolve: (id: number, path: string, content: string) => call<Items>(`/api/approvals/${id}/resolve`, json("POST", { path, content })),
  agents: () => call<{ identity: string | null; agents: AgentView[] }>("/api/agents"),
  setOrder: (order: string[]) => call<{ order: string[] }>("/api/strip", json("PUT", { order })),
  seen: (agent: string) => call<{ ok: true }>(`/api/agents/${encodeURIComponent(agent)}/seen`, { method: "POST" }),
  history: (identity: string, chat: string) => call<{ messages: Message[] }>(`${chatPath(identity, chat)}/history?limit=200`),
  send: (identity: string, chat: string, text: string) => call<{ chat: string; messageId: string; delivery: string | null }>(`${chatPath(identity, chat)}/send`, json("POST", { text })),
  /** Sends a failed message of mine again under the same id (D6). */
  retry: (identity: string, chat: string, message: string) => call<{ chat: string; messageId: string }>(`${chatPath(identity, chat)}/messages/${encodeURIComponent(message)}/retry`, json("POST", {})),
  press: (identity: string, chat: string, message: string, button: string) => call<unknown>(`${chatPath(identity, chat)}/press`, json("POST", { message, button })),
  /** The raw bytes as the body; the name and the voice flag ride in the query (D5, D7). */
  upload: (identity: string, chat: string, file: Blob, name: string, voice = false) =>
    call<{ messageId?: string; delivery?: string | null }>(`${chatPath(identity, chat)}/files?name=${encodeURIComponent(name)}${voice ? "&voice=1" : ""}`, {
      method: "POST", headers: { "content-type": file.type || "application/octet-stream" }, body: file,
    }),
  // 0.4.0 P2 B6: project header switches.
  projects: () => call<{ projects: HeaderProject[]; agents: string[] }>("/api/projects"),
  /** "+" (D12). A 409 means the agent is still setting up: `choice` says whether a restart can be forced now (D13). */
  addAgent: async (project: string, agent: string): Promise<{ projects?: HeaderProject[]; choice?: "restart" | "waiting" }> => {
    const res = await fetch(`/api/projects/${encodeURIComponent(project)}/switches`, json("POST", { agent }));
    const body = await res.json().catch(() => ({}));
    if (res.status === 409) return { choice: body.choice };
    if (!res.ok) throw new Error(body.error ?? res.statusText);
    return body;
  },
  setSwitch: (project: string, agent: string, state: SwitchState) => call<{ projects: HeaderProject[] }>(`${swPath(project, agent)}`, json("PUT", { state })),
  revert: (project: string, agent: string) => call<{ projects: HeaderProject[] }>(`${swPath(project, agent)}/revert`, json("POST", {})),
  removeAgent: (project: string, agent: string) => call<{ projects: HeaderProject[] }>(swPath(project, agent), { method: "DELETE" }),
  impact: (project: string, agent: string) => call<{ chats: string[]; children: string[] }>(`${swPath(project, agent)}/impact`),
  sidebar: () => call<SidebarData>("/api/sidebar"),
  chatSeen: (id: string, at: number) => call<SidebarData>(`/api/chats/${encodeURIComponent(id)}/seen`, json("POST", { at })),
  guests: (chat: string) => call<GuestView>(`/api/chats/${encodeURIComponent(chat)}/guests`),
  guestAction: (id: number, action: "approve" | "decline" | "context") => call<GuestView>(`/api/guests/${id}/${action}`, json("POST", {})),
  setSidebarOrder: (order: string[]) => call<SidebarData>("/api/sidebar/order", json("PUT", { order })),
  newChat: (project: string, owner: string, name: string) => call<SidebarData>("/api/chats", json("POST", { project, owner, name })),
  chatAction: (id: string, action: "archive" | "unarchive") => call<SidebarData>(`/api/chats/${encodeURIComponent(id)}/${action}`, json("POST", {})),
  renameChat: (id: string, name: string) => call<SidebarData>(`/api/chats/${encodeURIComponent(id)}`, json("PUT", { name })),
  deleteChat: (id: string, confirm: string) => call<SidebarData>(`/api/chats/${encodeURIComponent(id)}`, json("DELETE", { confirm })),
  newProject: (name: string, parent: string | null) => call<{ projects: HeaderProject[] }>("/api/projects", json("POST", { name, parent })),
  projectAction: (project: string, action: "archive" | "unarchive") => call<SidebarData>(`/api/projects/${encodeURIComponent(project)}/${action}`, json("POST", {})),
  renameProject: (project: string, name: string) => call<SidebarData>(`/api/projects/${encodeURIComponent(project)}/name`, json("PUT", { name })),
  deleteImpact: (project: string) => call<{ updates: string[]; chats: string[] }>(`/api/projects/${encodeURIComponent(project)}/delete-impact`),
  deleteProject: (project: string, confirm: string) => call<SidebarData>(`/api/projects/${encodeURIComponent(project)}`, json("DELETE", { confirm })),
  connect: (agent: string) => call<{ projects: HeaderProject[] }>(`/api/agents/${encodeURIComponent(agent)}/connect`, json("POST", {})),
  restartNow: (agent: string) => call<{ projects: HeaderProject[] }>(`/api/agents/${encodeURIComponent(agent)}/restart-now`, json("POST", {})),
};

export const projectFileUrl = (project: string, path: string, at: number): string => `/api/projects/${encodeURIComponent(project)}/file?path=${encodeURIComponent(path)}&v=${at}`;
export const versionUrl = (project: string, path: string, commit: string): string => `/api/projects/${encodeURIComponent(project)}/file/version?path=${encodeURIComponent(path)}&commit=${commit}`;
export function fileUrl(identity: string, file: MessageFile): string {
  return `/api/identities/${encodeURIComponent(identity)}/files/${encodeURIComponent(file.id)}?mime=${encodeURIComponent(file.mime)}&name=${encodeURIComponent(file.name)}`;
}

/** The browser stream: reconnects after a drop, and hands every message to `on`. Returns a stop function. */
/** Longer than two of the server's pings. */
const SILENT_MS = 45_000;

export function openStream(on: (m: StreamMessage) => void, onState: (open: boolean) => void): () => void {
  let ws: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let heard = 0;
  const let_go = () => {
    if (retry) { clearTimeout(retry); retry = null; }
    if (ws) { ws.onopen = ws.onclose = ws.onmessage = null; ws.close(); ws = null; }
  };
  const open = () => {
    let_go();
    heard = Date.now();
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    ws.onopen = () => { heard = Date.now(); onState(true); };
    ws.onclose = () => { onState(false); retry = setTimeout(open, 2000); };
    ws.onmessage = (e) => {
      heard = Date.now();
      const m = JSON.parse(e.data) as StreamMessage;
      if (m.type !== "ping") on(m);
    };
  };
  // 0.5.1: a phone that slept or changed networks can hold a stream that looks open and carries nothing. The server
  // speaks every 20 s, so a longer silence means a dead stream: open a new one, which loads what was missed.
  const check = () => { if (ws && Date.now() - heard > SILENT_MS) { onState(false); open(); } };
  const back = () => { if (document.visibilityState !== "visible") return; if (retry) open(); else check(); };
  const timer = setInterval(check, 5000);
  document.addEventListener("visibilitychange", back);
  addEventListener("online", back);
  open();
  return () => { clearInterval(timer); document.removeEventListener("visibilitychange", back); removeEventListener("online", back); let_go(); };
}
