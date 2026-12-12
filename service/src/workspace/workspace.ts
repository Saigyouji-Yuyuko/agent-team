import {
  SessionConfig,
  StreamEvent,
  SessionState,
  CommandInfo,
  ContextUsage,
  RunState,
  BackgroundTask,
  ThinkingStats,
  TurnUsage,
  UsageStats,
} from "../session/claude";
import { schedOf, type AgentSched, type JournalEvent } from "./journal";
import { decide, type HoldKind, type ItemKind } from "./scheduler";
import type { PanelToolset } from "../project/tools";
import type { GitInfo, PrInfo } from "../repo/git";
import { buildSegment, type ConversationSegment } from "./segment";
import { HostSessionHandle, HostRegistry } from "../session/host";
import type { RateLimitSnapshot } from "../session/codex-rpc";
import {
  backendForModel,
  defaultEffortForModel,
  effortLevelsForModel,
  findModelOption,
  modelOptions,
  supportsFastMode,
} from "../config/presets";

export type MessageStatus = "streaming" | "done" | "error" | "queued";
export type MessageKind = "user" | "agent" | "system";

export interface MessageImage {
  name: string;
  url: string;
}

export interface ForwardRef {
  messageId: string;
  fromAgent: string;
  fromAvatar: string;
  preview: string;
}

export const isImageName = (name: string) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);

export interface Message {
  id: string;
  kind: MessageKind;
  agentId: string | null;
  content: string;
  timestamp: number;
  status: MessageStatus;
  events?: StreamEvent[];
  turnId?: string;
  images?: MessageImage[];
  forwardRef?: ForwardRef;
  // Sent by another session rather than typed by the user.
  from?: MessageOrigin;
  // A user's message: the agent it went to.
  to?: string;
  segment?: ConversationSegment;
  // Queued-message bookkeeping: which agent will run it and the fully built
  // prompt to dispatch (kept on the message so queues survive restarts).
  queuedFor?: string;
  queuedPrompt?: string;
  // Handed to the running turn (Codex steer) and not yet read by the model:
  // the queue leaves it alone and it cannot be cancelled. A turn that ends
  // without reading it, or a restart, gives it back to the queue.
  steering?: boolean;
  // Agent replies: reasoning effort the turn ran with, whether it ran in
  // fast mode, and the context occupancy reported when it finished.
  effort?: string;
  fast?: boolean;
  // Agent replies: the model the turn ran on (an agent's model can change).
  model?: string;
  context?: ContextUsage;
  // Thinking tokens and time of the turn (Claude; from the API usage).
  thinking?: ThinkingStats;
  // Tokens the turn spent, and the time its model took for them.
  turnUsage?: TurnUsage;
  // "summary" when the events carry only chips/counts (history pages); the
  // full events arrive via load_message_details.
  detail?: "summary";
}

export interface AgentInfo {
  id: string;
  name: string;
  model: string;
  avatar: string;
  color: string;
  isDefault: boolean;
  // Named account from config [accounts.*]; undefined = local login.
  account?: string;
}

// Wire form of an agent: info plus transient runtime state.
export interface AgentRuntimeInfo extends AgentInfo {
  busy: boolean;
  state: RunState;
  activity: string | null;
  effort: string | null;
  // The levels /effort takes for its model.
  effortLevels: string[];
  fast: boolean;
  // Codex goal objective in force, if one was set with /goal.
  goal: string | null;
  // Background work the agent is waiting on (see RunState "waiting").
  backgroundTasks: BackgroundTask[];
  // Context occupancy at the end of its last turn, when known.
  context: ContextUsage | null;
  // A scheduled wake-up it is sleeping until.
  wake: { at: number; reason: string } | null;
}

export interface AgentState extends AgentInfo {
  session: SessionState;
  // AgentEntry.delivered, and whether the agent got another message since.
  delivered?: TurnInput & { since?: boolean };
  // A rate-limit pause still to be retried, with the prompt the retry sends.
  pausedUntil?: number;
  lastPrompt?: string;
  // Any hold, a spacing one too (pausedUntil above is a retry's alone, for
  // older builds).
  hold?: { until: number; kind: HoldKind };
  // AgentEntry.input when it is not `delivered`: the user's own message,
  // so a turn a restart cut is known for whose it was.
  input?: TurnInput;
  // AgentEntry.cut, and work still to come when this was written (a crash
  // cuts it off unsaved).
  cut?: boolean;
  carried?: { at: number; input?: string };
}

// A workspace in a project: its lead agent's, or a worker session the lead
// started (see project/manager.ts).
export type ProjectRole = "lead" | "worker";

export interface ProjectLink {
  projectId: string;
  role: ProjectRole;
  // A worker kept to its own task: its panel tools reach nothing else of
  // the project.
  isolated?: boolean;
  // A worker that does not report to the lead (one the user made, or one
  // the user switched off): it reads the project, the lead neither hears
  // from it nor sends it work.
  unreported?: boolean;
}

// Who sent a message the user did not type: the project's lead, one of its
// worker sessions, another project's lead, or the panel about a worker (its
// workspace and name).
export interface MessageOrigin {
  workspaceId: string;
  name: string;
  // "task": the end of a command the panel ran for the agent (`run`).
  role: "lead" | "worker" | "peer" | "panel" | "task";
  // The sender's project, for a peer.
  projectId?: string;
}

// How the panel names a message's sender (the client's label matches).
export function originLabel(from: MessageOrigin): string {
  if (from.role === "lead") return "Lead";
  if (from.role === "panel") return `Panel · ${from.name}`;
  if (from.role === "task") return `Command · ${from.name}`;
  return from.role === "peer" ? `${from.name} · lead` : from.name;
}

// A message another session sent: the project's machinery waits on its
// answer. A command's end is not one.
export function fromSession(from: MessageOrigin | undefined): boolean {
  return !!from && from.role !== "task";
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  git: GitInfo | null;
  pr: PrInfo | null;
  agents: AgentRuntimeInfo[];
  messages: Message[];
  createdAt: number;
  lastMessageAt?: number;
  // Set while the workspace is archived (idle past the configured window or
  // archived by hand). Archived workspaces keep their history on disk only.
  archivedAt: number | null;
  projectLink?: ProjectLink;
  // A worker stopped on the user (project/manager.ts awaitsUser); the server
  // adds it to the list it sends.
  awaitsUser?: boolean;
  // Messages since any client last showed the session: one count for every
  // device, so a reply read on the phone is read on the desktop too.
  unread: number;
}

export interface WorkspaceState {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  agents: AgentState[];
  // Absent when the workspace's history is not loaded in memory; the
  // persistence layer then keeps whatever is already on disk.
  messages?: Message[];
  createdAt: number;
  lastActivityAt?: number;
  archivedAt?: number | null;
  projectLink?: ProjectLink;
  unread?: number;
  // The last event (journal.ts) the state holds.
  seq?: number;
}

type CommandOutcome = string | { forward: string } | null;

export interface AgentEntry {
  info: AgentInfo;
  session: HostSessionHandle;
  handler: (event: StreamEvent) => void;
  currentMsg: Message | null;
  // Last prompt dispatched to the session — the retry unit for rate limits.
  lastPrompt?: string;
  // While set (epoch ms), the queue holds and dequeueNext is a no-op.
  pausedUntil?: number;
  // The pause ends in a retry of lastPrompt (a rate limit), not just in the
  // queue moving on (spaced starts); with no lastPrompt, in a carry-on.
  retryPending?: boolean;
  // What a hold that is not a retry's is for (scheduler.ts HoldKind).
  holdKind?: Exclude<HoldKind, "retry">;
  // Transient "doing X right now" label from the session (see setActivity).
  activity?: string | null;
  runState?: RunState;
  // Context at the end of the last turn; undefined until looked up.
  lastContext?: ContextUsage | null;
  // The session's usage when its current reply began.
  usageMark?: UsageStats;
  // The message the agent got last, and the last one from another session
  // (the same record while nothing came after it).
  input?: TurnInput;
  delivered?: TurnInput;
  // A restart or a crash cut its work off, and nothing took it up since:
  // the next start tells it to carry on (carryOn).
  cut?: boolean;
  // When it was last told so, and on which message's turn.
  carried?: { at: number; input?: string };
  // The cut was its own process crashing, not a restart.
  crashed?: boolean;
}

// What the panel tells an agent whose turn a restart cut off.
export const CARRY_ON = "A server restart cut your turn off. Carry on where you left off.";
// A carry-on cut off again this soon is not sent a second time: whatever
// keeps cutting it wants a look first (a server that an agent's own work
// brings down would otherwise go round for ever).
export const CARRY_AGAIN_MS = 10 * 60_000;

// A message an agent got and the turns it drove: their replies (a wake-up's
// included, not a local command's), what cut the latest short, and whether
// its sender has heard what came of it.
export interface TurnInput {
  id: string;
  replies: string[];
  stopped?: "user" | "restart";
  answered?: boolean;
  // Background work or a wake-up was still to come: a crash cuts it off.
  waiting?: boolean;
}

export interface WorkspaceCallbacks {
  // The wait before a start nobody asked for (a command's end waking an
  // idle agent): starts are spaced across the server.
  startSlot?: () => number;
  // Brings an unloaded (archived) history back; false when it cannot be read.
  loadMessages?: (wsId: string) => boolean;
  onNewMessage: (wsId: string, msg: Message) => void;
  onStreamEvent: (wsId: string, msg: Message, event: StreamEvent) => void;
  onMessageDone: (
    wsId: string,
    msgId: string,
    status: MessageStatus,
    content: string,
    events?: StreamEvent[],
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "turnUsage">>,
  ) => void;
  onAgentBusy?: (wsId: string, agentId: string) => void;
  onAgentIdle?: (wsId: string, agentId: string) => void;
  onCommandsChanged?: (wsId: string, commands: CommandInfo[]) => void;
  onRateLimit?: (
    wsId: string,
    agentId: string,
    info: { rateLimitType?: string; resetsAt?: number },
  ) => void;
  onAgentActivity?: (wsId: string, agentId: string, activity: string | null) => void;
  onAgentState?: (wsId: string, agentId: string, state: RunState) => void;
  // Agent attributes changed: persistent ones (effort level...) or, when
  // `transient`, runtime-only ones (background tasks) that need no save.
  onAgentUpdated?: (wsId: string, agent: AgentRuntimeInfo, transient?: boolean) => void;
  // A Codex session's account limits changed (its rate-limit update).
  onCodexQuota?: (limits: RateLimitSnapshot) => void;
  // A message left the list (an empty reply a steered message replaced).
  onMessageRemoved?: (wsId: string, msgId: string) => void;
  // An SDK message the session did not know how to render; logged so a
  // missing rendering is diagnosable instead of silent.
  onUnhandled?: (wsId: string, agentId: string, msg: unknown) => void;
  // Credentials and provider settings a model runs with for an account (a
  // DeepSeek model talks to another endpoint than a Claude one).
  sessionEnv?: (model: string, account?: string) => Record<string, string> | undefined;
}

// Persisted events from older versions may lack fields the renderer
// indexes (content), and running tasks cannot survive a restart — at any
// nesting depth.
export function normalizeEvents(events: StreamEvent[]): void {
  for (const ev of events) {
    if (typeof ev.content !== "string") ev.content = "";
    const sa = ev.subagent;
    if (!sa) continue;
    if (ev.kind === "subagent_start" && (sa.status === "running" || sa.status == null)) {
      sa.status = "stopped";
    } else if (sa.status === "running") {
      sa.status = "stopped";
    }
    if (sa.events) normalizeEvents(sa.events);
  }
}

// Apply an inner event to a subagent's transcript. Carriers nest: a
// grandchild's event arrives as progress(child, _innerEvent: progress(grand,
// _innerEvent: ev)), so recurse into the nested start's own transcript.
function applyInnerEvent(saEvents: StreamEvent[], innerEvent: StreamEvent): void {
  if (innerEvent.kind === "tool_result" && innerEvent.toolUseId) {
    const i = saEvents.findIndex(
      (e) => e.kind === "tool_use" && e.toolUseId === innerEvent.toolUseId,
    );
    if (i >= 0) {
      saEvents[i].toolResult = innerEvent.content;
      if (innerEvent.isError) saEvents[i].toolResultIsError = true;
      if (innerEvent.durationMs != null) saEvents[i].durationMs = innerEvent.durationMs;
      return;
    }
  }
  if (innerEvent.kind === "subagent_progress" && innerEvent.subagent?.taskId) {
    const nid = innerEvent.subagent.taskId;
    const nested = innerEvent.subagent._innerEvent;
    if (nested) {
      const si = saEvents.findIndex(
        (e) => e.kind === "subagent_start" && e.subagent?.taskId === nid,
      );
      if (si >= 0) applyInnerEvent((saEvents[si].subagent!.events ??= []), nested);
      // No start here: the carrier has nowhere to go; drop it.
      return;
    }
    const i = saEvents.findIndex(
      (e) => e.kind === "subagent_progress" && e.subagent?.taskId === nid,
    );
    if (i >= 0) {
      saEvents[i] = innerEvent;
      return;
    }
  }
  if (innerEvent.kind === "subagent_done" && innerEvent.subagent?.taskId) {
    const nid = innerEvent.subagent.taskId;
    const pi = saEvents.findIndex(
      (e) => e.kind === "subagent_progress" && e.subagent?.taskId === nid,
    );
    if (pi >= 0) saEvents.splice(pi, 1);
    const si = saEvents.findIndex((e) => e.kind === "subagent_start" && e.subagent?.taskId === nid);
    if (si >= 0) {
      saEvents[si].subagent!.status = innerEvent.subagent.status;
      saEvents[si].subagent!.summary = innerEvent.subagent.summary;
      saEvents[si].subagent!.usage = innerEvent.subagent.usage;
      saEvents[si].subagent!.durationMs = innerEvent.subagent.durationMs;
    }
  }
  saEvents.push(innerEvent);
}

export class Workspace {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  agents = new Map<string, AgentEntry>();
  messages: Message[] = [];
  createdAt: number;
  // Timestamp of the newest message; maintained so it survives unloading.
  lastActivityAt: number;
  archivedAt: number | null = null;
  projectLink?: ProjectLink;
  // Messages since a client last showed it (WorkspaceInfo.unread).
  unseen = 0;
  // False once the history has been unloaded (archived workspace). Every
  // path that touches `messages` must call ensureLoaded via the server first.
  messagesLoaded = true;
  // Filled by the server's background git scanner; getInfo must never run
  // git itself (a synchronous call here used to block the whole event loop).
  git: GitInfo | null = null;
  pr: PrInfo | null = null;

  private cb?: WorkspaceCallbacks;
  private hostRegistry: HostRegistry;
  private disposed = false;
  private stopping = false;
  // The panel's tools for every agent here (a project's); each agent's
  // own `run` comes from its host.
  private panelTools: PanelToolset | null = null;
  // Messages changed since the history was last saved; new and dropped
  // ones are found without it (HistoryDb.save).
  private changed = new Set<string>();
  // The last event appended for it, and what the events said last: each
  // agent's scheduling state, and the messages they follow.
  journalSeq: number | undefined;
  private journaledAgents = new Map<string, string>();
  private journaledMsgs = new Map<string, string>();
  // Per agent: the queue's next look once the current event is done, and
  // the end of its hold.
  private nextLook = new Map<string, NodeJS.Timeout>();
  private holdTimers = new Map<string, { at: number; timer: NodeJS.Timeout }>();

  constructor(
    id: string,
    name: string,
    project: string,
    hostId: string,
    cwd: string,
    hostRegistry: HostRegistry,
    cb?: WorkspaceCallbacks,
  ) {
    this.id = id;
    this.name = name;
    this.project = project;
    this.hostId = hostId;
    this.cwd = cwd;
    this.hostRegistry = hostRegistry;
    this.createdAt = Date.now();
    this.lastActivityAt = this.createdAt;
    this.cb = cb;
  }

  get isArchived(): boolean {
    return this.archivedAt !== null;
  }

  get isIdle(): boolean {
    for (const a of this.agents.values()) {
      if (a.session.isRunning) return false;
      if (this.agentState(a) === "waiting") return false;
    }
    return !this.messages.some((m) => m.status === "queued" || m.status === "streaming");
  }

  // Nothing will run here until a message arrives: no turn, queued message,
  // background task, scheduled wake-up or rate-limit pause.
  get isQuiet(): boolean {
    if (!this.isIdle) return false;
    const now = Date.now();
    for (const a of this.agents.values()) {
      if (this.agentState(a) !== "idle") return false;
      if (a.retryPending || (a.pausedUntil && now < a.pausedUntil)) return false;
    }
    return true;
  }

  // Per agent, the last message another session sent it and what came of
  // it: the replies of the turns it drove, whether the latest was stopped,
  // and whether the user has written to the agent since.
  lastDelivered(): Array<{
    agentId: string;
    input: Message;
    replies: Message[];
    stopped?: "user" | "restart";
    answered: boolean;
    since: boolean;
  }> {
    const out = [];
    for (const [agentId, a] of this.agents) {
      const d = a.delivered;
      const input = d && this.messages.find((m) => m.id === d.id);
      if (!input) continue;
      const replies = this.messages.filter((m) => d.replies.includes(m.id));
      out.push({
        agentId,
        input,
        replies,
        stopped: d.stopped,
        answered: !!d.answered,
        since: a.input !== d,
      });
    }
    return out;
  }

  // Per agent, the last message it got, the replies of the turns it drove
  // and what cut the latest short. A restart keeps that record only for a
  // message from another session; for the user's the messages stand in: the
  // last one not a slash command (the panel may have answered it itself)
  // and the replies up to the next.
  lastTurns(): Array<{
    agentId: string;
    input: Message;
    replies: Message[];
    stopped?: "user" | "restart";
  }> {
    const out = [];
    for (const [agentId, a] of this.agents) {
      const t = a.input;
      if (t) {
        const input = this.messages.find((m) => m.id === t.id);
        if (!input) continue;
        const replies = this.messages.filter((m) => t.replies.includes(m.id));
        out.push({ agentId, input, replies, stopped: t.stopped });
        continue;
      }
      const typed = (m: Message) =>
        m.kind === "user" && m.status !== "queued" && !m.content.trimStart().startsWith("/");
      let i = this.messages.length - 1;
      while (i >= 0 && !typed(this.messages[i])) i--;
      if (i < 0) continue;
      let next = i + 1;
      while (next < this.messages.length && this.messages[next].kind !== "user") next++;
      const replies = this.messages.slice(i + 1, next).filter((m) => m.agentId === agentId);
      out.push({ agentId, input: this.messages[i], replies });
    }
    return out;
  }

  // Archived: no retry is left to run, and nobody waits on a word from it.
  settleForArchive(): void {
    for (const a of this.agents.values()) {
      this.dropRetry(a);
      if (a.delivered) a.delivered.answered = true;
    }
  }

  // The session no longer reports to the lead: a rate-limit retry of what
  // the lead sent is not run.
  dropLeadRetries(): void {
    for (const a of this.agents.values()) {
      const from = this.messages.find((m) => m.id === a.input?.id)?.from?.role;
      if (from !== "lead" && from !== "panel") continue;
      this.dropRetry(a);
      a.lastPrompt = undefined;
    }
  }

  // Its sender has heard what came of a delivered message.
  markAnswered(messageId: string): void {
    for (const a of this.agents.values()) {
      if (a.delivered?.id === messageId) a.delivered.answered = true;
    }
  }

  takeChanged(): Set<string> {
    const changed = this.changed;
    this.changed = new Set();
    return changed;
  }

  hasChanges(): boolean {
    return this.changed.size > 0;
  }

  touch(ids: Iterable<string>): void {
    for (const id of ids) this.changed.add(id);
  }

  // Every change a client is told about is one to save.
  private streamed(msg: Message, event: StreamEvent): void {
    this.changed.add(msg.id);
    this.cb?.onStreamEvent(this.id, msg, event);
  }

  private finished(
    id: string,
    status: MessageStatus,
    content: string,
    events?: StreamEvent[],
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "turnUsage">>,
  ): void {
    this.changed.add(id);
    this.cb?.onMessageDone(this.id, id, status, content, events, patch);
  }

  private pushMessage(msg: Message): void {
    this.messages.push(msg);
    this.changed.add(msg.id);
    if (msg.timestamp > this.lastActivityAt) this.lastActivityAt = msg.timestamp;
    this.unseen++;
    this.cb?.onNewMessage(this.id, msg);
  }

  // Drop the history from memory (it stays on disk). Only meaningful for an
  // idle workspace; the server persists before calling this.
  unloadMessages(): void {
    this.messages = [];
    this.messagesLoaded = false;
    for (const entry of this.agents.values()) entry.currentMsg = null;
  }

  setMessages(messages: Message[]): void {
    for (const m of messages) if (m.events) normalizeEvents(m.events);
    this.messages = messages;
    this.messagesLoaded = true;
    const last = messages[messages.length - 1];
    if (last && last.timestamp > this.lastActivityAt) this.lastActivityAt = last.timestamp;
    // A hold that ended while the history was away is looked at again.
    for (const id of this.agents.keys()) this.later(id);
  }

  private pushSystemMessage(content: string): void {
    const msg: Message = {
      id: genId("msg"),
      kind: "system",
      agentId: null,
      content,
      timestamp: Date.now(),
      status: "done",
    };
    this.pushMessage(msg);
  }

  private makeAgentMsg(agentId: string): Message {
    const session = this.agents.get(agentId)?.session;
    const config = session?.nextTurnOptions ?? session?.getState().config;
    const effort = config?.effort ?? session?.effectiveEffort ?? undefined;
    const model = config?.model ?? this.agents.get(agentId)?.info.model;
    const entry = this.agents.get(agentId);
    if (entry) entry.usageMark = { ...entry.session.usage };
    return {
      id: genId("msg"),
      kind: "agent",
      agentId,
      content: "",
      timestamp: Date.now(),
      status: "streaming",
      events: [],
      turnId: genId("turn"),
      ...(effort && { effort }),
      ...(config?.fast && { fast: true }),
      ...(model && { model }),
    };
  }

  // A reply no result will finish: done as it stands, and clients told.
  private settle(msg: Message): void {
    if (msg.status !== "streaming") return;
    msg.status = "done";
    this.finished(msg.id, "done", msg.content, msg.events);
  }

  // Every reply of the agent left streaming that no running turn will finish.
  private settleStale(entry: AgentEntry): void {
    const live = entry.session.isRunning ? entry.currentMsg : null;
    for (const m of this.messages) if (m.agentId === entry.info.id && m !== live) this.settle(m);
    if (entry.currentMsg && !live) {
      entry.currentMsg = null;
      this.cb?.onAgentIdle?.(this.id, entry.info.id);
    }
  }

  private ensureAgentMsg(entry: AgentEntry): Message {
    if (!entry.currentMsg) {
      // A turn the CLI started itself: no prompt of ours to retry, unless
      // one is still waiting for its retry.
      if (!entry.retryPending) entry.lastPrompt = undefined;
      entry.currentMsg = this.makeAgentMsg(entry.info.id);
      entry.input?.replies.push(entry.currentMsg.id);
      this.pushMessage(entry.currentMsg);
    }
    return entry.currentMsg;
  }

  // Process subagent progress/done on a specific message (may differ from currentMsg
  // when events arrive after the originating message was finalized by a result event).
  private handleSubagentOnMsg(msg: Message, event: StreamEvent): void {
    if (!msg.events) msg.events = [];
    const taskId = event.subagent?.taskId;

    if (event.kind === "subagent_progress") {
      const innerEvent = event.subagent?._innerEvent;
      const startIdx = msg.events.findIndex(
        (e) => e.kind === "subagent_start" && e.subagent?.taskId === taskId,
      );

      if (innerEvent && startIdx >= 0) {
        const saEvents = (msg.events[startIdx].subagent!.events ??= []);
        applyInnerEvent(saEvents, innerEvent);
        this.streamed(msg, event);
        return;
      }
      if (innerEvent) {
        // A carrier for a task whose start this message does not hold: not
        // renderable on its own, and pushing it made a phantom, permanently
        // running card. Drop it.
        return;
      }

      if (startIdx >= 0) event.contentOffset = msg.events[startIdx].contentOffset;
      const prev = msg.events.findIndex(
        (e) => e.kind === "subagent_progress" && e.subagent?.taskId === taskId,
      );
      if (prev >= 0) msg.events[prev] = event;
      else msg.events.push(event);
    } else if (event.kind === "subagent_done") {
      const startIdx = msg.events.findIndex(
        (e) => e.kind === "subagent_start" && e.subagent?.taskId === taskId,
      );
      if (startIdx >= 0) {
        event.contentOffset = msg.events[startIdx].contentOffset;
        msg.events[startIdx].subagent!.status = event.subagent?.status;
        msg.events[startIdx].subagent!.summary = event.subagent?.summary;
        msg.events[startIdx].subagent!.usage = event.subagent?.usage;
        // As the client merges it: an end without a time keeps the card's.
        if (event.subagent?.durationMs != null) {
          msg.events[startIdx].subagent!.durationMs = event.subagent.durationMs;
        }
      }
      const progIdx = msg.events.findIndex(
        (e) => e.kind === "subagent_progress" && e.subagent?.taskId === taskId,
      );
      if (progIdx >= 0) msg.events.splice(progIdx, 1);
      msg.events.push(event);
    }
    this.streamed(msg, event);
  }

  // Subagent events can arrive after the message containing subagent_start is
  // finalized. Search backwards to find the message that owns this subagent.
  private findToolUseOwner(toolUseId: string): Message | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.events?.some((e) => e.kind === "tool_use" && e.toolUseId === toolUseId)) return m;
    }
    return null;
  }

  private findSubagentOwner(taskId: string): Message | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.events?.some((e) => e.kind === "subagent_start" && e.subagent?.taskId === taskId)) {
        return m;
      }
    }
    return null;
  }

  private createEventHandler(agentId: string): (event: StreamEvent) => void {
    return (event: StreamEvent) => {
      const entry = this.agents.get(agentId);
      if (!entry) return;

      // Route subagent events to the message containing their subagent_start,
      // even if that message was already finalized. This prevents orphaned
      // subagent entries from appearing in a new message bubble.
      if (event.kind === "subagent_progress" || event.kind === "subagent_done") {
        const taskId = event.subagent?.taskId;
        if (taskId) {
          const ownerMsg = this.findSubagentOwner(taskId);
          if (ownerMsg && ownerMsg !== entry.currentMsg) {
            this.handleSubagentOnMsg(ownerMsg, event);
            return;
          }
        }
      }

      // Nothing in flight: a late tool result belongs to the call that
      // made it, and a banner (CLI notice, post-turn compaction, hook
      // failure) is a system line — opening an agent bubble for either left
      // a "streaming" message nothing would ever finish.
      if (!entry.currentMsg && !entry.session.isRunning) {
        if (event.kind === "tool_result" && event.toolUseId) {
          const owner = this.findToolUseOwner(event.toolUseId);
          if (owner) {
            const call = owner.events!.find(
              (e) => e.kind === "tool_use" && e.toolUseId === event.toolUseId,
            )!;
            call.toolResult = event.content;
            if (event.isMarkdown) call.toolResultIsMarkdown = true;
            if (event.isError) call.toolResultIsError = true;
            if (event.durationMs != null) call.durationMs = event.durationMs;
            this.streamed(owner, event);
            this.finished(owner.id, owner.status, owner.content, owner.events);
            return;
          }
          return;
        }
        if (event.kind === "notice" || event.kind === "compact" || event.kind === "retry") {
          this.pushSystemMessage(event.content);
          return;
        }
        // A card update whose card is in no loaded message (see above).
        if (event.kind === "subagent_progress" || event.kind === "subagent_done") return;
        // A task no turn of ours started: its card gets a reply of its own,
        // finished at once; its updates find it like any finished card's.
        if (event.kind === "subagent_start") {
          const msg = this.makeAgentMsg(agentId);
          this.pushMessage(msg);
          event.contentOffset = 0;
          msg.events!.push(event);
          this.streamed(msg, event);
          this.settle(msg);
          return;
        }
      }

      if (
        !entry.currentMsg &&
        event.kind !== "result" &&
        event.kind !== "error" &&
        event.kind !== "compact"
      ) {
        this.cb?.onAgentBusy?.(this.id, agentId);
      }

      if (event.kind === "text_delta") {
        const msg = this.ensureAgentMsg(entry);
        msg.content += event.content;
        this.streamed(msg, event);
      } else if (event.kind === "thinking_delta") {
        // Live only: relayed so the client can show thinking as it streams;
        // the finished block arrives as a "thinking" event and is what stays.
        const msg = this.ensureAgentMsg(entry);
        this.streamed(msg, event);
      } else if (event.kind === "thinking_tokens") {
        const msg = this.ensureAgentMsg(entry);
        const block = lastThinking(msg.events!);
        if (block && block.tokens == null) block.tokens = event.tokens;
        this.streamed(msg, event);
      } else if (event.kind === "text") {
        // text comes via text_delta streaming; finalized text event is redundant
      } else if (event.kind === "result") {
        if (entry.currentMsg) {
          // Defense in depth: a turn that ends with neither text nor any
          // visible event is a failure (CLI crash, network drop, spawn
          // problem) — render a diagnostic instead of a silent empty bubble.
          if (event.interrupted) {
            if (entry.input) entry.input.stopped = "user";
            entry.currentMsg.content = withInterrupted(entry.currentMsg.content);
          } else if (!entry.currentMsg.content.trim() && !(entry.currentMsg.events ?? []).length) {
            entry.currentMsg.content =
              "*(no output — the session ended without producing anything; check network/credentials or server logs)*";
          }
          entry.currentMsg.status = "done";
          // The retry succeeded; "API retry 2/10 in 5s" is no longer true.
          if (entry.currentMsg.events?.some((e) => e.kind === "retry")) {
            entry.currentMsg.events = entry.currentMsg.events.filter((e) => e.kind !== "retry");
          }
          if (event.context) {
            entry.currentMsg.context = event.context;
            entry.lastContext = event.context;
            this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
          }
          if (event.effort) entry.currentMsg.effort = event.effort;
          if (event.thinking) entry.currentMsg.thinking = event.thinking;
          const turnUsage = spent(entry, entry.currentMsg, event.turnUsage);
          if (turnUsage) entry.currentMsg.turnUsage = turnUsage;
          const patch = {
            ...(event.context && { context: event.context }),
            ...(event.effort && { effort: event.effort }),
            ...(event.thinking && { thinking: event.thinking }),
            ...(turnUsage && { turnUsage }),
          };
          this.finished(
            entry.currentMsg.id,
            "done",
            entry.currentMsg.content,
            entry.currentMsg.events,
            Object.keys(patch).length ? patch : undefined,
          );
          // A turn the model answered while a retry waits (a wake-up, a
          // task's report): the limit is over. That turn saw the cut prompt,
          // so the retry carries on rather than sending it again, and now.
          if (entry.retryPending && answered(entry.currentMsg)) {
            entry.lastPrompt = undefined;
            entry.pausedUntil = Date.now();
          }
        }
        entry.currentMsg = null;
        this.cb?.onAgentIdle?.(this.id, agentId);
        this.later(agentId);
      } else if (event.kind === "error") {
        // The error is an event (rendered as a red banner where it
        // happened); appending it to the text as well showed it twice.
        const msg = this.ensureAgentMsg(entry);
        // The model saw the prompt a waiting retry would send: it carries on.
        if (entry.retryPending && answered(msg)) entry.lastPrompt = undefined;
        msg.status = "error";
        event.contentOffset = msg.content.length;
        msg.events!.push(event);
        this.streamed(msg, event);
        this.finished(msg.id, "error", msg.content, msg.events);
        entry.currentMsg = null;
        this.cb?.onAgentIdle?.(this.id, agentId);
        this.later(agentId);
      } else if (event.kind === "subagent_progress" || event.kind === "subagent_done") {
        const msg = this.ensureAgentMsg(entry);
        this.handleSubagentOnMsg(msg, event);
      } else if (event.kind === "retry") {
        // One retry banner per turn, updated in place.
        const msg = this.ensureAgentMsg(entry);
        const prev = msg.events!.findIndex((e) => e.kind === "retry");
        if (prev >= 0) {
          event.contentOffset = msg.events![prev].contentOffset;
          msg.events![prev] = event;
        } else {
          event.contentOffset = msg.content.length;
          msg.events!.push(event);
        }
        this.streamed(msg, event);
      } else if (event.kind === "tool_result" && event.toolUseId) {
        const msg = this.ensureAgentMsg(entry);
        const matchIdx = msg.events!.findIndex(
          (e) => e.kind === "tool_use" && e.toolUseId === event.toolUseId,
        );
        // A call an earlier reply of the turn made (a steered message
        // started a new one while it ran).
        const owner = matchIdx < 0 ? this.findToolUseOwner(event.toolUseId) : null;
        if (owner && owner !== msg) {
          const call = owner.events!.find(
            (e) => e.kind === "tool_use" && e.toolUseId === event.toolUseId,
          )!;
          call.toolResult = event.content;
          if (event.isMarkdown) call.toolResultIsMarkdown = true;
          if (event.isError) call.toolResultIsError = true;
          if (event.durationMs != null) call.durationMs = event.durationMs;
          this.streamed(owner, event);
          this.finished(owner.id, owner.status, owner.content, owner.events);
          return;
        }
        if (matchIdx >= 0) {
          msg.events![matchIdx].toolResult = event.content;
          if (event.isMarkdown) msg.events![matchIdx].toolResultIsMarkdown = true;
          if (event.isError) msg.events![matchIdx].toolResultIsError = true;
          if (event.durationMs != null) msg.events![matchIdx].durationMs = event.durationMs;
        } else {
          event.contentOffset = msg.content.length;
          msg.events!.push(event);
        }
        this.streamed(msg, event);
      } else {
        const msg = this.ensureAgentMsg(entry);
        event.contentOffset = msg.content.length;
        msg.events!.push(event);
        this.streamed(msg, event);
      }
    };
  }

  addAgent(
    name: string,
    model: string,
    avatar: string,
    color: string,
    config: Partial<SessionConfig>,
    account?: string,
  ): AgentInfo {
    const host = this.hostRegistry.get(this.hostId);
    if (!host) throw new Error(`Host not found: ${this.hostId}`);
    if (!host.connected) throw new Error(`Host not connected: ${this.hostId}`);

    const id = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const isDefault = this.agents.size === 0;

    const info: AgentInfo = { id, name, model, avatar, color, isDefault, account };
    const session = host.createSession(id, { cwd: this.cwd, model, ...config });
    const handler = this.attachSession(id, session);

    this.agents.set(id, { info, session, handler, currentMsg: null });
    this.pushSystemMessage(`${avatar} **${name}** joined the team`);
    return info;
  }

  private attachSession(agentId: string, session: HostSessionHandle): (e: StreamEvent) => void {
    const handler = this.createEventHandler(agentId);
    session.on("event", handler);
    session.on("commands", (cmds: CommandInfo[]) => {
      this.cb?.onCommandsChanged?.(this.id, cmds);
    });
    session.on("rateLimit", (info: { rateLimitType?: string; resetsAt?: number }) => {
      this.cb?.onRateLimit?.(this.id, agentId, info);
    });
    session.on("steered", (inputId: string) => this.steered(agentId, inputId));
    session.on("unread", (ids: string[]) => this.unread(ids));
    session.on("quota", (limits: RateLimitSnapshot) => this.cb?.onCodexQuota?.(limits));
    session.on("backgroundTasks", () => {
      const entry = this.agents.get(agentId);
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    });
    session.on("wake", () => {
      const entry = this.agents.get(agentId);
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    });
    session.on("wakeDue", () => this.dequeueNext(agentId));
    session.on("taskEnd", (name: string, text: string) => this.notifyTask(agentId, name, text));
    session.on("lost", () => this.sessionLost(agentId));
    session.on("runState", (state: RunState) => {
      const entry = this.agents.get(agentId);
      if (entry) entry.runState = state;
      if (entry?.input) {
        if (state === "working") delete entry.input.stopped;
        if (state === "waiting" || state === "sleeping") entry.input.waiting = true;
        else delete entry.input.waiting;
      }
      this.cb?.onAgentState?.(this.id, agentId, state);
      // The pending wake-up (and its time) comes and goes with the state.
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
      // A turn a session's abort ended has no terminal event; this is the
      // one signal that the queue may move.
      if (state === "idle") this.later(agentId);
    });
    session.on("activity", (activity: string | null) => {
      const entry = this.agents.get(agentId);
      if (entry) entry.activity = activity;
      this.cb?.onAgentActivity?.(this.id, agentId, activity);
    });
    session.on("unhandled", (msg: unknown) => {
      this.cb?.onUnhandled?.(this.id, agentId, msg);
    });
    return handler;
  }

  // Returns the ids of the agent's queued messages, which are dropped with
  // it; null if there is no such agent.
  removeAgent(agentId: string): string[] | null {
    const entry = this.agents.get(agentId);
    if (!entry) return null;

    this.releaseSession(agentId, entry);
    this.finalizeAbort(entry, false);
    this.clearTimers(agentId);
    this.agents.delete(agentId);

    if (entry.info.isDefault && this.agents.size > 0) {
      const first = this.agents.values().next().value!;
      first.info.isDefault = true;
    }
    // What another session sent waits for the agent that takes over; the
    // sender was told it was queued and expects an answer.
    const heir = this.resolveAgent();
    const queued = this.messages.filter((m) => m.status === "queued" && m.queuedFor === agentId);
    for (const m of queued) {
      if (!heir || !m.from) continue;
      m.queuedFor = heir.info.id;
      delete m.steering;
      this.changed.add(m.id);
    }
    const dropped = queued.filter((m) => m.queuedFor === agentId).map((m) => m.id);
    this.messages = this.messages.filter((m) => !dropped.includes(m.id));
    if (heir && dropped.length < queued.length) {
      this.later(heir.info.id);
    }

    this.pushSystemMessage(`${entry.info.avatar} **${entry.info.name}** left the team`);
    return dropped;
  }

  // Stopped first, detached after: stopping closes the agent's open cards
  // through its own events.
  private releaseSession(agentId: string, entry: AgentEntry): void {
    const host = this.hostRegistry.get(this.hostId);
    if (host) host.destroySession(agentId);
    else entry.session.abort();
    entry.session.removeAllListeners();
  }

  setPanelTools(tools: PanelToolset | null, agentId?: string): void {
    this.panelTools = tools;
    for (const a of this.agents.values()) {
      if (agentId && a.info.id !== agentId) continue;
      // agy runs its own commands.
      const run =
        backendForModel(a.info.model) === "agy" ? null : { workspaceId: this.id, cwd: this.cwd };
      a.session.setPanelTools?.(tools, run);
    }
  }

  // The server goes down and its sessions go on (in the host process):
  // nothing more starts here, nothing is cut.
  freeze(): void {
    this.stopping = true;
    this.clearTimers();
  }

  // The workspace is being deleted: stop every session and let the host
  // forget it, without starting anything still queued.
  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    for (const [agentId, entry] of this.agents) this.releaseSession(agentId, entry);
    this.agents.clear();
  }

  setDefaultAgent(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;

    for (const a of this.agents.values()) {
      a.info.isDefault = a.info.id === agentId;
    }
    return true;
  }

  resolveAgent(target?: string): AgentEntry | null {
    if (target) {
      for (const entry of this.agents.values()) {
        if (entry.info.id === target || entry.info.name === target) {
          return entry;
        }
      }
      return null;
    }
    for (const entry of this.agents.values()) {
      if (entry.info.isDefault) return entry;
    }
    const first = this.agents.values().next();
    return first.done ? null : first.value;
  }

  // A slash command handled here answers locally (string), rewrites the
  // prompt that goes to the agent ({ forward }), or is not ours (null).
  private async tryHandleCommand(text: string, agent: AgentEntry): Promise<CommandOutcome> {
    if (text === "/usage" || text === "/cost") {
      const data = await agent.session.getUsageInfo?.();
      if (!data) return "No active session — send a message first to start a session.";
      return formatUsageInfo(data);
    }
    if (text === "/context") {
      const data = await agent.session.getContextUsage?.();
      if (!data) return "No active session — send a message first to start a session.";
      return formatContextUsage(data);
    }
    if (text === "/effort" || text.startsWith("/effort ")) {
      return this.handleEffortCommand(text.slice("/effort".length).trim(), agent);
    }
    if (text === "/model" || text.startsWith("/model ")) {
      return this.handleModelCommand(text.slice("/model".length).trim(), agent);
    }
    if (text === "/fast" || text.startsWith("/fast ")) {
      return this.handleFastCommand(text.slice("/fast".length).trim(), agent);
    }
    // agy keeps goals itself: its /goal goes through as typed.
    const agy = backendForModel(agent.info.model) === "agy";
    if (!agy && (text === "/goal" || text.startsWith("/goal "))) {
      return this.handleGoalCommand(text.slice("/goal".length).trim(), agent);
    }
    return null;
  }

  private handleFastCommand(arg: string, agent: AgentEntry): string {
    const model = agent.info.model;
    const name = agent.info.name;
    const lacks = `**${name}** (${model}) does not support fast mode.`;
    const current = Boolean(agent.session.getState().config.fast);
    // What is on can still be turned off: the model's CLI may list no Fast
    // mode for it any more.
    if (!agent.session.setFastMode || (!supportsFastMode(model) && !current)) return lacks;
    const want = arg === "" ? !current : arg.toLowerCase();
    if (want !== true && want !== false && want !== "on" && want !== "off") {
      return `Usage: \`/fast [on|off]\` — fast mode for **${name}** is currently **${current ? "on" : "off"}**.`;
    }
    const on = want === true || want === "on";
    if (on && !supportsFastMode(model)) return lacks;
    if (on === current) {
      return `Fast mode for **${name}** is already **${on ? "on" : "off"}**.`;
    }
    agent.session.setFastMode(on);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    const cost = on ? " Faster responses at higher usage." : "";
    return `Fast mode for **${name}** turned **${on ? "on" : "off"}**.${cost} ${this.appliesWhen(agent)}`;
  }

  // Codex goals: the objective lives in the codex thread (create_goal /
  // update_goal tools), so setting or clearing one is a prompt to the agent;
  // the server only remembers the text for display.
  private handleGoalCommand(arg: string, agent: AgentEntry): CommandOutcome {
    const name = agent.info.name;
    if (backendForModel(agent.info.model) !== "codex" || !agent.session.setGoal) {
      return `**${name}** (${agent.info.model}) does not support goals; they are a Codex feature.`;
    }
    const current = agent.session.getState().config.goal ?? null;
    if (arg === "" || arg.toLowerCase() === "show") {
      return current
        ? `**${name}** is pursuing the goal:\n\n> ${current.replace(/\n/g, "\n> ")}\n\nUse \`/goal <objective>\` to replace it or \`/goal clear\` to end it.`
        : `**${name}** has no active goal. Use \`/goal <objective>\` to set one.`;
    }
    if (arg.toLowerCase() === "clear") {
      if (!current) return `**${name}** has no active goal.`;
      agent.session.setGoal(null);
      this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
      return {
        forward:
          "The user ended the current goal. Mark it complete with the update_goal tool " +
          "(if this thread has no goal, just say so), summarise where things stand, and stop.",
      };
    }
    agent.session.setGoal(arg);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    return {
      forward:
        "Start a goal for this thread with the create_goal tool using the objective below, " +
        "then begin working toward it. If the create_goal tool is not available, say so and " +
        "treat the objective as your standing task for this session instead.\n\n" +
        `Objective:\n${arg}`,
    };
  }

  // A session is a transcript, not tied to a model: the next turn resumes it
  // on the new one. Only within a backend (a Codex thread is not a Claude
  // session, nor a Cursor agent), and only where the session can change it.
  private handleModelCommand(arg: string, agent: AgentEntry): string {
    const { name, model: current } = agent.info;
    const backend = backendForModel(current);
    const choices = modelOptions().filter((m) => m.backend === backend);
    const label = (id: string) => findModelOption(id)?.label ?? id;
    if (!arg) {
      return [
        `**${name}** runs on **${label(current)}** (\`${current}\`).`,
        `Available: ${choices.map((m) => (m.id === current ? `**${m.id}**` : `\`${m.id}\``)).join(" · ")}`,
        "",
        "Use `/model <id>` to switch; the conversation carries over.",
      ].join("\n");
    }
    const next = arg;
    if (next === current) return `**${name}** already runs on **${label(current)}**.`;
    if (backendForModel(next) !== backend) {
      const [kind, of] = {
        claude: ["Claude session", "Claude"],
        codex: ["Codex thread", "Codex"],
        cursor: ["Cursor agent", "Cursor"],
        agy: ["agy conversation", "agy"],
        dsh: ["dsh conversation", "dsh"],
        codebuddy: ["CodeBuddy conversation", "CodeBuddy"],
      }[backend];
      return `**${name}** cannot move to \`${next}\`: a ${kind} continues only on a ${of} model.`;
    }
    if (!agent.session.setModel) {
      return `**${name}** cannot switch models; add an agent on \`${next}\` instead.`;
    }
    // The effort carries over where the new model declares it, else it starts
    // as a fresh agent on that model would; fast mode where it has one.
    const declared = effortLevelsForModel(next);
    const effort = agent.session.getState().config.effort;
    const keep =
      effort && declared.includes(effort) ? effort : (defaultEffortForModel(next) ?? undefined);
    const fast = Boolean(agent.session.getState().config.fast) && supportsFastMode(next);
    agent.session.setModel(next, keep, fast);
    agent.session.setProviderEnv?.(this.cb?.sessionEnv?.(next, agent.info.account));
    agent.info.model = next;
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    const known = modelOptions().some((m) => m.id === next);
    return [
      `**${name}** moves from ${label(current)} to **${label(next)}**; the conversation carries over. ${this.appliesWhen(agent)}`,
      ...(known
        ? []
        : [
            "",
            `\`${next}\` is not in the model list: if the CLI does not know it, the next turn fails.`,
          ]),
    ].join("\n");
  }

  private handleEffortCommand(arg: string, agent: AgentEntry): string {
    const model = agent.info.model;
    const levels = effortLevelsForModel(model);
    if (levels.length === 0) {
      return `**${agent.info.name}** (${model}) does not support effort levels.`;
    }

    const current = agent.session.getState().config.effort;
    const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");

    if (!arg) {
      return [
        `**${agent.info.name}** (${model})`,
        `Effort: ${current ?? "*(default)*"}`,
        `Available: ${levelList}`,
        "",
        "Use `/effort <level>` to change it.",
      ].join("\n");
    }

    const level = arg.toLowerCase();
    if (!levels.includes(level)) {
      return `Invalid effort level \`${arg}\` for ${model}. Available: ${levelList}`;
    }
    if (level === current) {
      return `Effort for **${agent.info.name}** is already **${level}**.`;
    }
    if (!agent.session.setEffort) {
      return `**${agent.info.name}** does not support changing the effort level.`;
    }

    agent.session.setEffort(level);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    return `Effort for **${agent.info.name}** set to **${level}**${current ? ` (was ${current})` : ""}. ${this.appliesWhen(agent)}`;
  }

  private appliesWhen(agent: AgentEntry): string {
    const state = this.agentState(agent);
    return agent.session.optionsPending && (state === "waiting" || state === "sleeping")
      ? `Applies once **${agent.info.name}** has no background work or pending wake-up.`
      : "Applies from the next message.";
  }

  async sendMessage(
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string; path: string }>,
    quote?: { messageId: string; agentId: string | null; content: string },
    range?: { firstId: string; lastId: string },
  ): Promise<void> {
    let resolvedTarget = target;
    let cleanContent = content;
    const mentionMatch = content.match(/(?:^|\s)@(\S+)/);
    if (mentionMatch) {
      if (!resolvedTarget) resolvedTarget = mentionMatch[1];
      cleanContent = content.replace(/(?:^|\s)@\S+\s*/, " ").trim();
    }

    const agent = this.resolveAgent(resolvedTarget);
    if (!agent)
      throw new Error(resolvedTarget ? `Agent not found: ${resolvedTarget}` : "No default agent");

    let cmdResult = await this.tryHandleCommand(cleanContent.trim(), agent);
    if (cmdResult !== null && typeof cmdResult !== "string") {
      cleanContent = cmdResult.forward;
      cmdResult = null;
    }
    if (cmdResult !== null) {
      const userMsg: Message = {
        id: genId("msg"),
        kind: "user",
        agentId: null,
        content,
        timestamp: Date.now(),
        status: "done",
      };
      this.pushMessage(userMsg);

      const agentMsg = this.makeAgentMsg(agent.info.id);
      agentMsg.content = cmdResult;
      agentMsg.status = "done";
      this.pushMessage(agentMsg);
      this.finished(agentMsg.id, "done", cmdResult);
      return;
    }

    const msgImages = images?.map(({ name, url }) => ({ name, url }));

    let forwardRef: ForwardRef | undefined;
    if (quote) {
      const author = this.authorOf(
        this.messages.find((m) => m.id === quote.messageId) ?? { agentId: quote.agentId },
      );
      const preview = quote.content.slice(0, 120) + (quote.content.length > 120 ? "..." : "");
      forwardRef = {
        messageId: quote.messageId,
        fromAgent: author.name,
        fromAvatar: author.avatar,
        preview,
      };
    }

    let prompt = cleanContent;
    if (quote) {
      const quotedFrom = forwardRef?.fromAgent ?? "Unknown";
      prompt = `[Quoted from ${quotedFrom}]:\n${quote.content}\n\n${prompt}`;
    }
    let segment: ConversationSegment | undefined;
    if (range) {
      const nameOf = (id: string) => this.agents.get(id)?.info.name ?? id;
      const built = buildSegment(this.id, this.messages, range.firstId, range.lastId, nameOf);
      if (!built) throw new Error("The attached conversation is no longer there");
      segment = built.segment;
      prompt = `${built.text}\n\n${prompt || "请先阅读上面的对话片段。"}`;
    }
    const pictures = images?.filter((f) => isImageName(f.path)) ?? [];
    const files = images?.filter((f) => !isImageName(f.path)) ?? [];
    if (files.length) {
      const refs = files.map((f) => `${f.name}: ${f.path}`).join("\n");
      prompt = `[User attached file(s), saved at:\n${refs}]\n\n${prompt || "Please look at the attached file(s)."}`;
    }
    if (pictures.length) {
      const refs = pictures.map((img) => img.path).join("\n");
      prompt = `[User attached image(s). Use the Read tool to view:\n${refs}]\n\n${prompt || "Please look at the attached image(s)."}`;
    }

    // A busy agent queues the message instead of rejecting it; the queue
    // drains in order whenever the agent becomes idle. A pending rate-limit
    // retry goes first: the user writing is the cue to try now. A carry-on
    // would only hold their message up: it goes in its place.
    if (!agent.lastPrompt) this.dropRetry(agent);
    const retried = agent.retryPending && !agent.session.isRunning && this.retryLast(agent.info.id);
    const busy =
      retried || agent.session.isRunning || this.usersWaiting(agent) || this.startHeld(agent);
    const steering = busy && !retried && this.steerable(agent, true);
    const userMsg: Message = {
      id: genId("msg"),
      kind: "user",
      agentId: null,
      content,
      timestamp: Date.now(),
      status: busy ? "queued" : "done",
      images: msgImages?.length ? msgImages : undefined,
      forwardRef,
      to: agent.info.id,
      ...(segment && { segment }),
      ...(busy && { queuedFor: agent.info.id, queuedPrompt: prompt }),
      ...(steering && { steering: true }),
    };
    this.pushMessage(userMsg);
    if (steering) await this.steer(agent, userMsg);
    if (busy) return this.dequeueNext(agent.info.id);

    await this.dispatchPrompt(agent, prompt, userMsg);
  }

  // Whether a message for the agent now goes into its running turn: the
  // backend takes one mid-turn (Codex), and neither messages waiting ahead
  // nor a rate limit hold the queue. Decided before the message is shown,
  // so clients know it from the start (no cancelling it).
  // The user's message goes ahead of the others', so only theirs count.
  private steerable(agent: AgentEntry, user = false): boolean {
    return (
      !!agent.session.steer &&
      agent.session.isRunning &&
      agent.session.canSteer !== false &&
      !this.held(agent) &&
      !this.messages.some(
        (m) =>
          m.status === "queued" &&
          m.queuedFor === agent.info.id &&
          !m.steering &&
          (!user || itemKind(m) === "user"),
      )
    );
  }

  // A restart's start slot holds even the user's message (scheduler.ts).
  private startHeld(agent: AgentEntry): boolean {
    return (
      !agent.retryPending &&
      agent.holdKind === "start" &&
      !!agent.pausedUntil &&
      Date.now() < agent.pausedUntil
    );
  }

  private usersWaiting(agent: AgentEntry): boolean {
    return this.messages.some(
      (m) =>
        m.status === "queued" &&
        m.queuedFor === agent.info.id &&
        !m.steering &&
        itemKind(m) === "user",
    );
  }

  // A message handed to the running turn stays queued until the model reads
  // it (steered); not taken, it waits like any other.
  private async steer(agent: AgentEntry, msg: Message): Promise<void> {
    const taken = await agent.session.steer!(msg.queuedPrompt ?? msg.content, msg.id).catch(
      () => false,
    );
    // Given back meanwhile (unread) when the turn ended under the request.
    if (taken || !msg.steering) return;
    delete msg.steering;
    this.dequeueNext(agent.info.id);
  }

  // The model read a steered message: what follows answers it, as a reply
  // of its own under it.
  private steered(agentId: string, inputId: string): void {
    const entry = this.agents.get(agentId);
    const msg = this.messages.find((m) => m.id === inputId);
    if (!entry || !msg) return;
    delete msg.steering;
    delete msg.queuedFor;
    delete msg.queuedPrompt;
    msg.status = "done";
    this.finished(msg.id, "done", msg.content);
    const current = entry.currentMsg;
    if (current && !current.content.trim() && !current.events?.length) {
      // Read with the prompt, before any output: the empty reply goes.
      this.messages = this.messages.filter((m) => m !== current);
      if (entry.input) entry.input.replies = entry.input.replies.filter((id) => id !== current.id);
      this.cb?.onMessageRemoved?.(this.id, current.id);
    } else if (current) {
      this.settle(current);
    }
    // The model has seen every prompt so far: a usage limit from here on
    // is retried by carrying on, not by sending one of them again.
    if (!entry.retryPending) entry.lastPrompt = undefined;
    entry.input = { id: msg.id, replies: [] };
    if (fromSession(msg.from)) entry.delivered = entry.input;
    entry.currentMsg = this.makeAgentMsg(agentId);
    entry.input.replies.push(entry.currentMsg.id);
    this.pushMessage(entry.currentMsg);
  }

  // Steered messages a turn ended without reading: the queue's again, and
  // it runs them next; the lead's, once the session no longer reports to
  // it, are dropped.
  private unread(ids: string[]): void {
    const back = this.messages.filter((m) => m.steering && ids.includes(m.id));
    for (const m of back) {
      delete m.steering;
      if (this.projectLink?.unreported && (m.from?.role === "lead" || m.from?.role === "panel")) {
        this.messages.splice(this.messages.indexOf(m), 1);
        this.cb?.onMessageRemoved?.(this.id, m.id);
      }
    }
  }

  // Who wrote a message, for quotes and forwards.
  private authorOf(msg: Pick<Message, "agentId" | "from">): { name: string; avatar: string } {
    const agent = msg.agentId ? this.agents.get(msg.agentId) : undefined;
    if (agent) return { name: agent.info.name, avatar: agent.info.avatar };
    if (msg.from) return { name: originLabel(msg.from), avatar: "◆" };
    return { name: "User", avatar: "👤" };
  }

  // A message from another session, to the default agent: the panel shows
  // `text` with its sender, the model reads `prompt`. It waits in the queue
  // behind a running turn, earlier queued messages or a rate-limit pause,
  // unless it can be steered into the running turn.
  deliver(text: string, from: MessageOrigin, prompt: string): "sent" | "queued" | "steered" {
    const agent = this.resolveAgent();
    if (!agent) throw new Error(`"${this.name}" has no agent to take the message`);
    // A turn a restart cut off carries on first: the message would take
    // its place, and the agent never hear of it. Not when the message is
    // that word itself (the project manager's, to a worker): it is the
    // carry-on, and takes the waiting ends of commands along.
    if (text === CARRY_ON) {
      agent.cut = false;
      prompt = [prompt, ...this.takeTaskEnds(agent.info.id)].join("\n\n");
    }
    const cut = !!agent.cut && !this.isArchived;
    const paused = this.held(agent);
    const waiting = this.messages.some(
      (m) => m.status === "queued" && m.queuedFor === agent.info.id && !m.steering,
    );
    const queued = cut || agent.session.isRunning || paused || waiting;
    const steering = queued && this.steerable(agent);
    const msg: Message = {
      id: genId("msg"),
      kind: "user",
      agentId: null,
      content: text,
      timestamp: Date.now(),
      status: queued ? "queued" : "done",
      from,
      ...(queued && { queuedFor: agent.info.id, queuedPrompt: prompt }),
      ...(steering && { steering: true }),
    };
    this.pushMessage(msg);
    if (!queued) {
      void this.dispatchPrompt(agent, prompt, msg);
      return "sent";
    }
    if (!steering) {
      // A cut turn carries on ahead of it.
      this.dequeueNext(agent.info.id);
      return "queued";
    }
    void this.steer(agent, msg);
    return "steered";
  }

  // The end of a command the panel ran for the agent: it reaches the
  // running turn if that takes one, else a turn of its own after what the
  // agent was sent (ends that wait together go as one).
  // One that would start an idle agent waits for a start slot: many ends
  // at once (a restart's) start no burst of sessions.
  notifyTask(agentId: string, name: string, prompt: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || this.disposed) return;
    // An archived workspace's history comes back first: the end is kept.
    if (!this.messagesLoaded && !this.cb?.loadMessages?.(this.id)) {
      console.error(`[tasks] ${this.id}: history not readable; the end of ${name} is not kept`);
      return;
    }
    // Told already: a restart replayed it after the message was saved.
    if (
      this.messages.some((m) => m.from?.role === "task" && m.from.name === name && m.to === agentId)
    ) {
      return;
    }
    const from: MessageOrigin = { workspaceId: this.id, name, role: "task" };
    const steering = this.steerable(agent);
    const msg: Message = {
      id: genId("msg"),
      kind: "user",
      agentId: null,
      content: prompt,
      timestamp: Date.now(),
      status: "queued",
      from,
      to: agentId,
      queuedFor: agentId,
      queuedPrompt: prompt,
      ...(steering && { steering: true }),
    };
    this.pushMessage(msg);
    if (steering) return void this.steer(agent, msg);
    const slot = agent.session.isRunning || this.held(agent) ? 0 : (this.cb?.startSlot?.() ?? 0);
    if (slot > 0) this.pauseAgent(agentId, Date.now() + slot, false, "start");
    else this.dequeueNext(agentId);
  }

  // `banner` opens the reply of a turn no message of the user's started.
  private async dispatchPrompt(
    agent: AgentEntry,
    prompt: string,
    input?: Message,
    banner?: StreamEvent,
  ): Promise<void> {
    agent.lastPrompt = prompt;
    agent.cut = false;
    if (input) {
      agent.input = { id: input.id, replies: [] };
      if (fromSession(input.from)) agent.delivered = agent.input;
    }
    this.cb?.onAgentBusy?.(this.id, agent.info.id);

    if (agent.currentMsg) this.settle(agent.currentMsg);
    agent.currentMsg = this.makeAgentMsg(agent.info.id);
    agent.input?.replies.push(agent.currentMsg.id);
    this.pushMessage(agent.currentMsg);
    if (banner) agent.handler(banner);

    try {
      await agent.session.send(prompt);
    } catch (err) {
      console.error("[dispatchPrompt]", err);
      agent.handler({
        kind: "error",
        content: `[send failed] ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // The queue's next look, once the event at hand is done (the session's
  // own bookkeeping, isRunning, settles with it). Many asks, one look.
  private later(agentId: string): void {
    if (this.nextLook.has(agentId)) return;
    this.nextLook.set(
      agentId,
      setTimeout(() => {
        this.nextLook.delete(agentId);
        this.dequeueNext(agentId);
      }, 0),
    );
  }

  private schedView(entry: AgentEntry) {
    const id = entry.info.id;
    return {
      now: Date.now(),
      running: entry.session.isRunning,
      hold: entry.retryPending
        ? { until: entry.pausedUntil ?? 0, kind: "retry" as const }
        : entry.pausedUntil !== undefined
          ? { until: entry.pausedUntil, kind: entry.holdKind ?? ("spacing" as const) }
          : null,
      cut: !!entry.cut && !this.isArchived,
      queue: this.messages
        .filter((m) => m.status === "queued" && m.queuedFor === id && !m.steering)
        .map((m) => ({ id: m.id, kind: itemKind(m) })),
      wakeDue: !!entry.session.wakeDue,
    };
  }

  // Moves the agent's queue as far as it goes now (scheduler.ts decides):
  // a retry that fell due, the user's messages, a cut turn's carry-on,
  // other sessions' messages, ends of commands, a wake-up. A hold leaves a
  // timer for its end.
  dequeueNext(agentId: string): void {
    if (this.stopping) return this.clearTimers();
    // Archived, it starts nothing: what came waits for it to be back.
    if (this.isArchived) return;
    for (let step = 0; step < 8; step++) {
      const entry = this.agents.get(agentId);
      if (this.disposed || !entry || !this.messagesLoaded) return;
      const d = decide(this.schedView(entry));
      switch (d.act) {
        case "wait":
          this.holdUntil(agentId, d.until);
          return;
        case "release":
          entry.pausedUntil = undefined;
          entry.holdKind = undefined;
          continue;
        case "retry":
          if (this.retryLast(agentId)) return;
          continue;
        case "carry_on":
          if (this.carryOn(agentId)) return;
          entry.cut = false;
          continue;
        case "wake": {
          const wake = entry.session.takeWake?.();
          if (wake) {
            void this.dispatchPrompt(entry, wake.prompt, undefined, {
              kind: "notice",
              level: "wakeup",
              content:
                wake.banner ??
                "Scheduled wake-up fired — sent by the panel: the CLI process that held it is gone.",
            });
          }
          return;
        }
        case "dispatch": {
          const msgs = d.ids.map((id) => this.messages.find((m) => m.id === id)!);
          const prompts = msgs.map((m) => m.queuedPrompt ?? m.content);
          for (const m of msgs) {
            m.status = "done";
            delete m.queuedPrompt;
            delete m.queuedFor;
            this.finished(m.id, "done", m.content);
          }
          const wake = d.wake ? entry.session.takeWake?.() : null;
          if (wake) prompts.push(wake.prompt);
          void this.dispatchPrompt(entry, prompts.join("\n\n"), msgs[0]);
          return;
        }
      }
    }
  }

  private holdUntil(agentId: string, at: number | undefined): void {
    const had = this.holdTimers.get(agentId);
    if (had?.at === at) return;
    if (had) clearTimeout(had.timer);
    this.holdTimers.delete(agentId);
    if (at === undefined) return;
    // Its timer firing ends the hold, a millisecond early too.
    const timer = setTimeout(
      () => {
        this.holdTimers.delete(agentId);
        const entry = this.agents.get(agentId);
        if (entry?.pausedUntil === at) {
          if (entry.retryPending) entry.pausedUntil = Math.min(at, Date.now());
          else {
            entry.pausedUntil = undefined;
            entry.holdKind = undefined;
          }
        }
        this.dequeueNext(agentId);
      },
      Math.max(0, at - Date.now()),
    );
    this.holdTimers.set(agentId, { at, timer });
  }

  private clearTimers(agentId?: string): void {
    for (const map of [this.nextLook, this.holdTimers] as Array<Map<string, unknown>>) {
      for (const [id, v] of map) {
        if (agentId && id !== agentId) continue;
        clearTimeout((v as { timer?: NodeJS.Timeout }).timer ?? (v as NodeJS.Timeout));
        map.delete(id);
      }
    }
  }

  // Ends of commands that wait for the agent (cut off with its turn): they
  // go along with the carry-on, one turn.
  private takeTaskEnds(agentId: string): string[] {
    const ends = this.messages.filter(
      (m) =>
        m.status === "queued" && m.queuedFor === agentId && !m.steering && itemKind(m) === "task",
    );
    const told = ends.map((m) => m.queuedPrompt ?? m.content);
    for (const m of ends) {
      m.status = "done";
      delete m.queuedFor;
      delete m.queuedPrompt;
      this.finished(m.id, "done", m.content);
    }
    return told;
  }

  // After a restart: whether the agent is to be told to carry on the turn
  // it cut off (carryOn, once its start slot comes); a cut that is not is
  // settled here. Not one cut off again within CARRY_AGAIN_MS of being
  // carried on, which is left as it stands and said so. With no history
  // read, nothing is known of the turn: the next start asks again.
  takeCut(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry?.cut || !this.messagesLoaded) return false;
    entry.cut = !this.isArchived;
    const carried = entry.carried;
    if (
      entry.cut &&
      carried &&
      carried.input === entry.input?.id &&
      Date.now() - carried.at < CARRY_AGAIN_MS
    ) {
      entry.cut = false;
      this.pushSystemMessage(
        `↻ **${entry.info.name}** was cut off again right after it carried on: left as it is, for you to look at.`,
      );
    }
    return entry.cut;
  }

  // Another has the cut turn carry on (the project manager, a worker's on
  // its lead's word).
  dropCut(agentId: string): false {
    const entry = this.agents.get(agentId);
    if (entry) entry.cut = false;
    return false;
  }

  // Tells the agent to carry on. The turn stays the one of the message it
  // was on: its replies go on under it, as after a usage limit, and what
  // was queued behind it follows. False when the user wrote to the agent,
  // stopped it or archived the workspace meanwhile, or a rate-limit pause
  // holds it (its retry carries on).
  carryOn(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (this.disposed || this.isArchived || !entry?.cut || !this.messagesLoaded) return false;
    if (entry.session.isRunning || this.held(entry)) return false;
    entry.carried = { at: Date.now(), ...(entry.input && { input: entry.input.id }) };
    if (entry.input) delete entry.input.stopped;
    this.pushSystemMessage(
      entry.crashed
        ? `↻ **${entry.info.name}** was told to carry on in a new process.`
        : `↻ **${entry.info.name}** was told to carry on where the server restart cut it off.`,
    );
    entry.crashed = false;
    void this.dispatchPrompt(
      entry,
      [`[From the panel] ${CARRY_ON}`, ...this.takeTaskEnds(agentId)].join("\n\n"),
    );
    return true;
  }

  // The user retries a turn that ended in an error, from its reply: the
  // agent's latest, while nothing runs or holds it. The prompt goes again
  // when the model saw none of it (a thread another codex holds, a failed
  // start), else the agent carries on; the replies go on under the same
  // message. A refusal says why.
  retryTurn(agentId: string, messageId: string): string | null {
    const entry = this.agents.get(agentId);
    if (!entry || this.disposed || this.isArchived || !this.messagesLoaded) {
      return "Nothing to retry";
    }
    const latest = [...this.messages].reverse().find((m) => m.agentId === agentId);
    if (latest?.id !== messageId || latest.status !== "error") {
      return "Only the latest failed turn can be retried";
    }
    if (entry.session.isRunning || this.held(entry)) return `${entry.info.name} is busy`;
    if (entry.input) delete entry.input.stopped;
    // lastPrompt is not saved: after a restart the message's own text stands in.
    const input = this.messages.find((m) => m.id === entry.input?.id);
    const prompt = answered(latest)
      ? "[From the panel] Your last turn ended with an error. Carry on where you left off."
      : (entry.lastPrompt ??
        (input
          ? `[From the panel] Your last turn failed before it reached you. The message it was on:\n\n${input.content}`
          : "[From the panel] Your last turn failed before it reached you. Carry on where you left off."));
    void this.dispatchPrompt(entry, prompt);
    return null;
  }

  // Hold an agent's queue until `until`; with `retry`, a rate-limit backoff
  // that only its retry ends. The queue moves on by itself at the end.
  pauseAgent(
    agentId: string,
    until: number,
    retry = false,
    kind: Exclude<HoldKind, "retry"> = "spacing",
  ): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    entry.pausedUntil = until;
    entry.retryPending = retry;
    entry.holdKind = retry ? undefined : kind;
    this.later(agentId);
  }

  // A spacing pause is over before its time: lift it and move the queue,
  // behind the turn a restart cut.
  endPause(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.retryPending) return;
    entry.pausedUntil = undefined;
    entry.holdKind = undefined;
    this.dequeueNext(agentId);
  }

  private held(entry: AgentEntry): boolean {
    return !!entry.retryPending || (!!entry.pausedUntil && Date.now() < entry.pausedUntil);
  }

  private dropRetry(entry: AgentEntry): void {
    if (!entry.retryPending) return;
    entry.retryPending = false;
    entry.pausedUntil = undefined;
    this.holdUntil(entry.info.id, undefined);
  }

  // Rate-limit recovery, if a retry is still pending (a stop or an archive
  // drops it): re-dispatch the last prompt, or tell the agent to carry on
  // when the turn cut was one the CLI started. A turn running now keeps it
  // pending; it goes when that turn ends.
  retryLast(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry?.retryPending || entry.session.isRunning) return false;
    entry.pausedUntil = undefined;
    entry.retryPending = false;
    if (entry.lastPrompt) {
      void this.dispatchPrompt(entry, entry.lastPrompt);
      return true;
    }
    // A message waiting for the agent resumes it as well as a carry-on.
    if (this.messages.some((m) => m.status === "queued" && m.queuedFor === agentId)) return false;
    this.pushSystemMessage(
      `↻ **${entry.info.name}** was told to carry on where the usage limit cut it off.`,
    );
    void this.dispatchPrompt(
      entry,
      "[From the panel] A usage limit cut your turn off. Carry on where you left off.",
    );
    // Cut off again, it is told to carry on again, not as a prompt of ours.
    entry.lastPrompt = undefined;
    return true;
  }

  postSystemMessage(content: string): void {
    this.pushSystemMessage(content);
  }

  // Remove a still-queued message. Returns false if it no longer exists or
  // already started running.
  // A steered one is the running turn's already: only a stop that ends the
  // turn with it (`evenSteered`) takes it back.
  cancelQueued(messageId: string, evenSteered = false): boolean {
    const idx = this.messages.findIndex(
      (m) => m.id === messageId && m.status === "queued" && (evenSteered || !m.steering),
    );
    if (idx < 0) return false;
    this.messages.splice(idx, 1);
    return true;
  }

  async forwardMessage(messageId: string, targetAgentId: string): Promise<void> {
    const original = this.messages.find((m) => m.id === messageId);
    if (!original || !original.content) throw new Error("Message not found");

    const author = this.authorOf(original);

    const agent = this.resolveAgent(targetAgentId);
    if (!agent) throw new Error("Target agent not found");

    const preview = original.content.slice(0, 120) + (original.content.length > 120 ? "..." : "");
    const forwardRef: ForwardRef = {
      messageId,
      fromAgent: author.name,
      fromAvatar: author.avatar,
      preview,
    };

    const prompt = `[Forwarded message from ${author.name}]:\n\n${original.content}`;
    if (!agent.lastPrompt) this.dropRetry(agent);
    const retried = agent.retryPending && !agent.session.isRunning && this.retryLast(agent.info.id);
    const busy =
      retried || agent.session.isRunning || this.usersWaiting(agent) || this.startHeld(agent);
    const userMsg: Message = {
      id: genId("msg"),
      kind: "user",
      agentId: null,
      content: "",
      timestamp: Date.now(),
      status: busy ? "queued" : "done",
      forwardRef,
      ...(busy && { queuedFor: agent.info.id, queuedPrompt: prompt }),
    };
    this.pushMessage(userMsg);
    if (busy) return this.dequeueNext(agent.info.id);

    await this.dispatchPrompt(agent, prompt, userMsg);
  }

  cancelSubagent(agentId: string, taskId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) throw new Error(`Agent not found: ${agentId}`);
    if (!entry.session.stopTask) throw new Error("This backend does not support stopping tasks");
    entry.session.stopTask(taskId).catch((err) => {
      console.error("[cancelSubagent]", err);
    });
  }

  abortAgent(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    const busy = this.hasWork(entry);
    entry.session.abort();
    this.finalizeAbort(entry, busy);
  }

  abortAll(by: "user" | "restart" = "user"): void {
    // The server is going down: nothing more starts here; the next start
    // takes up what was cut.
    if (by === "restart") this.stopping = true;
    for (const entry of this.agents.values()) {
      const busy = this.hasWork(entry);
      entry.session.abort();
      this.finalizeAbort(entry, busy, by);
    }
  }

  // Background work or a wake-up still to come that the user did not stop
  // the turn of: a crash now would cut it.
  private owedWork(entry: AgentEntry): boolean {
    const state = this.agentState(entry);
    return (state === "waiting" || state === "sleeping") && entry.input?.stopped !== "user";
  }

  // A turn, background task or wake-up that a stop would cut short.
  // Its session's process ended unasked (a crash; no other agent's did):
  // what it was doing is cut off and carries on in a new one, as after a
  // restart, but not round and round (takeCut).
  private sessionLost(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry || this.disposed || this.stopping) return;
    const busy = this.hasWork(entry);
    entry.runState = "idle";
    this.pushSystemMessage(`⚠ **${entry.info.name}**'s session process ended unexpectedly.`);
    this.finalizeAbort(entry, busy, "restart");
    entry.crashed = entry.cut;
    if (entry.cut) this.takeCut(agentId);
    // Many at once (an out-of-memory kill) start no burst of sessions.
    const slot = entry.cut ? (this.cb?.startSlot?.() ?? 0) : 0;
    if (slot > 0) this.pauseAgent(agentId, Date.now() + slot, false, "start");
  }

  private hasWork(entry: AgentEntry): boolean {
    return entry.currentMsg?.status === "streaming" || this.agentState(entry) !== "idle";
  }

  // Stop the running turns and nothing else: background tasks and pending
  // wake-ups go on. A Stop the backend cannot take as an interrupt stops by
  // abort: a second one while the first is unanswered (the SDK's request has
  // no timeout), or one while the process is still starting.
  async interruptAgent(agentId: string): Promise<void> {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    this.dropRetry(entry);
    entry.cut = false;
    const session = entry.session;
    if (!session.interrupt || session.interruptPending) {
      this.abortAgent(agentId);
      return;
    }
    this.settleStale(entry);
    if (session.isRunning && !(await session.interrupt())) this.abortAgent(agentId);
  }

  async interruptAll(): Promise<void> {
    await Promise.all([...this.agents.keys()].map((id) => this.interruptAgent(id)));
  }

  // Drops an agent's pending wake-up; null once dropped, else why not.
  cancelWake(agentId: string): string | null {
    const entry = this.agents.get(agentId);
    if (!entry?.session.cancelWake) return "No wake-up to cancel";
    const refused = entry.session.cancelWake();
    if (refused) return refused;
    if (entry.input) entry.input.stopped = "user";
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    return null;
  }

  private finalizeAbort(entry: AgentEntry, busy: boolean, by: "user" | "restart" = "user"): void {
    // What the user stopped stays stopped: background work a restart then
    // cuts is not carried on.
    const stopped = entry.input?.stopped === "user";
    if (busy && entry.input && !(stopped && by === "restart")) entry.input.stopped = by;
    // The user's Stop also calls off a carry-on still to come.
    entry.cut = by === "restart" && !stopped && (busy || !!entry.cut);
    if (by === "user") this.dropRetry(entry);
    if (entry.currentMsg && entry.currentMsg.status === "streaming") {
      entry.currentMsg.content = withInterrupted(entry.currentMsg.content);
      entry.currentMsg.status = "done";
      this.finished(entry.currentMsg.id, "done", entry.currentMsg.content, entry.currentMsg.events);
    }
    entry.currentMsg = null;
    this.settleStale(entry);
    this.cb?.onAgentIdle?.(this.id, entry.info.id);
    this.later(entry.info.id);
  }

  clearContext(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    if (entry.session.isRunning) return false;
    if (this.hasWork(entry) && entry.input) entry.input.stopped = "user";
    entry.cut = false;
    this.dropRetry(entry);
    entry.session.abort();
    entry.session.sessionId = null;
    entry.lastContext = null;
    entry.session.usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      turns: 0,
      duration_ms: 0,
    };
    this.settleStale(entry);
    this.pushSystemMessage(`${entry.info.avatar} **${entry.info.name}** context cleared`);
    return true;
  }

  private agentState(a: AgentEntry): RunState {
    return a.runState ?? a.session.runState ?? (a.session.isRunning ? "working" : "idle");
  }

  agentInfo(a: AgentEntry): AgentRuntimeInfo {
    return {
      ...a.info,
      busy: a.session.isRunning,
      state: this.agentState(a),
      activity: a.activity ?? null,
      effort: a.session.getState().config.effort ?? null,
      effortLevels: effortLevelsForModel(a.info.model),
      fast: Boolean(a.session.getState().config.fast),
      goal: a.session.getState().config.goal ?? null,
      backgroundTasks: a.session.backgroundTaskList ?? [],
      context: this.lastContext(a),
      wake: a.session.wake ?? null,
    };
  }

  // From the newest reply that recorded one; an unloaded history (archived)
  // leaves it unknown.
  private lastContext(a: AgentEntry): ContextUsage | null {
    if (a.lastContext !== undefined) return a.lastContext;
    if (!this.messagesLoaded) return null;
    let found: ContextUsage | null = null;
    for (let i = this.messages.length - 1; i >= 0 && !found; i--) {
      const m = this.messages[i];
      if (m.agentId === a.info.id && m.context) found = m.context;
    }
    a.lastContext = found;
    return found;
  }

  getInfo(includeMessages = true): WorkspaceInfo {
    return {
      id: this.id,
      name: this.name,
      project: this.project,
      hostId: this.hostId,
      cwd: this.cwd,
      git: this.git,
      pr: this.pr,
      agents: [...this.agents.values()].map((a) => this.agentInfo(a)),
      messages: includeMessages ? this.messages : [],
      createdAt: this.createdAt,
      lastMessageAt: this.lastActivityAt,
      archivedAt: this.archivedAt,
      ...(this.projectLink && { projectLink: this.projectLink }),
      unread: this.unseen,
    };
  }

  getMessages(): Message[] {
    return this.messages;
  }

  getState(): WorkspaceState {
    return {
      id: this.id,
      name: this.name,
      project: this.project,
      hostId: this.hostId,
      cwd: this.cwd,
      agents: [...this.agents.values()].map((a) => {
        const session = a.session.getState();
        // Account tokens and provider keys: recomputed from config.toml on
        // restore, never written to the state files.
        return {
          ...a.info,
          session: { ...session, config: { ...session.config, providerEnv: undefined } },
          ...this.agentSched(a),
        };
      }),
      ...(this.messagesLoaded && { messages: this.messages }),
      ...(this.journalSeq !== undefined && { seq: this.journalSeq }),
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      archivedAt: this.archivedAt,
      ...(this.projectLink && { projectLink: this.projectLink }),
      ...(this.unseen && { unread: this.unseen }),
    };
  }

  private agentSched(a: AgentEntry): AgentSched {
    return {
      ...(a.delivered && {
        delivered: { ...a.delivered, ...(a.input !== a.delivered && { since: true }) },
      }),
      ...(a.retryPending && { pausedUntil: a.pausedUntil, lastPrompt: a.lastPrompt }),
      ...(a.retryPending
        ? { hold: { until: a.pausedUntil ?? 0, kind: "retry" as const } }
        : a.pausedUntil !== undefined &&
          a.pausedUntil > Date.now() && {
            hold: { until: a.pausedUntil, kind: a.holdKind ?? ("spacing" as const) },
          }),
      ...(a.input && a.input !== a.delivered && { input: a.input }),
      // A reply still coming is a turn a stop now would cut off: saved so,
      // a crash before its end carries it on.
      ...((a.cut || this.owedWork(a) || a.currentMsg?.status === "streaming") && { cut: true }),
      ...(a.carried && Date.now() - a.carried.at < CARRY_AGAIN_MS && { carried: a.carried }),
    };
  }

  // What changed since the events last appended: each agent whose
  // scheduling state did, and the messages it follows (queued ones, and
  // the user's new or changed ones). `commit` once they are on disk.
  takeJournal(): { events: JournalEvent[]; commit: (seq: number) => void } {
    const events: JournalEvent[] = [];
    const agents = new Map<string, string>();
    for (const a of this.agents.values()) {
      const sched = schedOf(this.agentSched(a));
      const json = JSON.stringify(sched);
      agents.set(a.info.id, json);
      if (this.journaledAgents.get(a.info.id) !== json) {
        events.push({ type: "agent", agent: a.info.id, sched });
      }
    }
    let msgs = this.journaledMsgs;
    if (this.messagesLoaded) {
      msgs = new Map();
      for (const m of this.messages) {
        const had = this.journaledMsgs.get(m.id);
        const follows = m.status === "queued" || (m.kind === "user" && this.changed.has(m.id));
        if (!follows && had === undefined) continue;
        const json = JSON.stringify(m);
        if (follows) msgs.set(m.id, json);
        if (had !== json) events.push({ type: "message", message: JSON.parse(json) as Message });
      }
      for (const id of this.journaledMsgs.keys()) {
        if (!this.messages.some((m) => m.id === id)) events.push({ type: "message_removed", id });
      }
    }
    return {
      events,
      commit: (seq) => {
        this.journalSeq = seq;
        this.journaledAgents = agents;
        this.journaledMsgs = msgs;
      },
    };
  }

  static fromState(
    state: WorkspaceState,
    hostRegistry: HostRegistry,
    cb?: WorkspaceCallbacks,
  ): Workspace {
    const hostId = state.hostId || "local";
    const ws = new Workspace(
      state.id,
      state.name,
      state.project,
      hostId,
      state.cwd,
      hostRegistry,
      cb,
    );
    ws.createdAt = state.createdAt;
    ws.archivedAt = state.archivedAt ?? null;
    ws.projectLink = state.projectLink;
    ws.unseen = state.unread ?? 0;
    // No messages: the history could not be read, and a save must not
    // write an empty one over it.
    ws.messagesLoaded = state.messages !== undefined;
    const host = hostRegistry.get(hostId) ?? hostRegistry.getDefault()!;
    // Their sessions went on without the server: what they were saying,
    // they still say.
    const live = host.liveAgents ?? new Set<string>();
    const going = new Map<string, Message>();
    for (const m of state.messages ?? []) {
      if (m.status === "streaming" && m.agentId && live.has(m.agentId)) going.set(m.agentId, m);
    }
    const cut = new Set<string>();
    ws.messages = (state.messages ?? []).map((m) => {
      if (m.agentId && going.get(m.agentId) === m) {
        const msg = { ...m };
        if (msg.events) normalizeEvents(msg.events);
        going.set(m.agentId, msg);
        return msg;
      }
      const msg = {
        ...m,
        kind: m.kind ?? (m.agentId === null ? "user" : "agent"),
        status: m.status === "streaming" ? ("done" as MessageStatus) : m.status,
      };
      // The turn it was steered into went with the process.
      delete msg.steering;
      // Cut off by a server restart or crash mid-turn.
      if (m.status === "streaming") {
        msg.content = m.content ? `${m.content}\n\n*\\[interrupted\\]*` : "*\\[interrupted\\]*";
        ws.changed.add(m.id);
        cut.add(m.id);
      }
      if (msg.events) normalizeEvents(msg.events);
      return msg;
    });
    // Queued for an agent that no longer exists: nothing will ever run it.
    const agentIds = new Set(state.agents.map((a) => a.id));
    ws.messages = ws.messages.filter(
      (m) => m.status !== "queued" || !m.queuedFor || agentIds.has(m.queuedFor),
    );
    const lastMsg = ws.messages[ws.messages.length - 1];
    ws.lastActivityAt = Math.max(
      state.lastActivityAt ?? 0,
      lastMsg?.timestamp ?? 0,
      state.createdAt,
    );

    for (const agentState of state.agents) {
      const on = live.has(agentState.id);
      const session = host.restoreSession(agentState.id, agentState.session);
      const handler = ws.attachSession(agentState.id, session);
      ws.agents.set(agentState.id, {
        info: {
          id: agentState.id,
          name: agentState.name,
          model: agentState.model,
          avatar: agentState.avatar,
          color: agentState.color,
          isDefault: agentState.isDefault,
          account: agentState.account,
        },
        session,
        handler,
        currentMsg: going.get(agentState.id) ?? null,
        pausedUntil: agentState.hold?.until ?? agentState.pausedUntil,
        lastPrompt: agentState.lastPrompt,
        retryPending: agentState.hold
          ? agentState.hold.kind === "retry"
          : agentState.pausedUntil !== undefined,
        ...(agentState.hold &&
          agentState.hold.kind !== "retry" && { holdKind: agentState.hold.kind }),
        // Saved as cut, or a reply of its was still coming when the server
        // went down unsaved.
        cut:
          ws.archivedAt === null &&
          !on &&
          (!!agentState.cut ||
            ws.messages.some((m) => cut.has(m.id) && m.agentId === agentState.id)),
      });
      if (agentState.delivered) {
        const { since, waiting, ...delivered } = agentState.delivered;
        const last = delivered.replies[delivered.replies.length - 1];
        if (!on && delivered.stopped !== "user" && (waiting || cut.has(last))) {
          delivered.stopped = "restart";
        }
        const entry = ws.agents.get(agentState.id)!;
        entry.delivered = delivered;
        if (!since) entry.input = delivered;
      }
      if (agentState.input) {
        const { waiting, ...input } = agentState.input;
        const last = input.replies[input.replies.length - 1];
        if (!on && input.stopped !== "user" && (waiting || cut.has(last))) {
          input.stopped = "restart";
        }
        ws.agents.get(agentState.id)!.input = input;
      }
      if (agentState.carried) ws.agents.get(agentState.id)!.carried = agentState.carried;
    }
    // The state as restored is what the next events are told apart from.
    ws.takeJournal().commit(state.seq ?? -1);
    ws.journalSeq = state.seq;

    return ws;
  }
}

function itemKind(m: Message): ItemKind {
  return !m.from ? "user" : m.from.role === "task" ? "task" : "session";
}

// The model answered in the reply: text, thinking or a tool call, not just
// the notices and retry banners of a turn the API refused.
function answered(msg: Message): boolean {
  const output = ["thinking", "tool_use", "subagent_start"];
  return !!msg.content.trim() || !!msg.events?.some((e) => output.includes(e.kind));
}

function lastThinking(events: StreamEvent[]): StreamEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].kind === "thinking") return events[i];
  return undefined;
}

function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatUsageInfo(data: Record<string, unknown>): string {
  const lines: string[] = ["## Session Usage"];

  const session = data.session as Record<string, unknown> | undefined;
  if (session) {
    const cost = session.total_cost_usd as number | undefined;
    if (cost != null) lines.push(`**Session cost:** $${cost.toFixed(4)}`);
    const dur = session.total_duration_ms as number | undefined;
    if (dur != null) lines.push(`**Duration:** ${Math.round(dur / 1000)}s`);
    const added = session.total_lines_added as number | undefined;
    const removed = session.total_lines_removed as number | undefined;
    if (added != null || removed != null)
      lines.push(`**Lines:** +${added ?? 0} / -${removed ?? 0}`);
  }

  const sub = data.subscription_type as string | undefined;
  if (sub) lines.push(`**Plan:** ${sub}`);

  const rl = data.rate_limits as Record<string, unknown> | undefined;
  if (rl) {
    lines.push("", "### Rate Limits");
    for (const key of ["five_hour", "seven_day"] as const) {
      const w = rl[key] as Record<string, unknown> | undefined;
      if (!w) continue;
      const util = w.utilization as number;
      const resets = w.resets_at as string | undefined;
      const label = key === "five_hour" ? "5-hour" : "7-day";
      const bar = renderBar(util);
      const resetStr = resets ? ` (resets ${new Date(resets).toLocaleTimeString()})` : "";
      lines.push(`**${label}:** ${bar} ${util.toFixed(1)}%${resetStr}`);
    }
  }

  return lines.join("\n");
}

function formatContextUsage(data: Record<string, unknown>): string {
  const total = data.totalTokens as number | undefined;
  const max = data.maxTokens as number | undefined;
  const pct = data.percentage as number | undefined;
  const model = data.model as string | undefined;
  const categories = data.categories as Array<Record<string, unknown>> | undefined;

  const lines: string[] = ["## Context Usage"];
  if (model) lines.push(`**Model:** ${model}`);
  if (total != null && max != null) {
    const bar = renderBar(pct ?? (total / max) * 100);
    lines.push(
      `**Tokens:** ${(total / 1000).toFixed(1)}k / ${(max / 1000).toFixed(1)}k ${bar} ${(pct ?? 0).toFixed(1)}%`,
    );
  }

  if (categories?.length) {
    lines.push("", "| Category | Tokens | % |", "|---|---:|---:|");
    for (const c of categories) {
      const name = c.name as string;
      const tokens = c.tokens as number;
      const share = max ? ((tokens / max) * 100).toFixed(1) : "—";
      lines.push(`| ${name} | ${(tokens / 1000).toFixed(1)}k | ${share}% |`);
    }
  }

  const api = data.apiUsage as Record<string, number> | undefined;
  if (api) {
    lines.push("", "### API Usage (this session)");
    lines.push(`- **Input:** ${(api.input_tokens / 1000).toFixed(1)}k`);
    lines.push(`- **Output:** ${(api.output_tokens / 1000).toFixed(1)}k`);
    if (api.cache_read_input_tokens)
      lines.push(`- **Cache read:** ${(api.cache_read_input_tokens / 1000).toFixed(1)}k`);
    if (api.cache_creation_input_tokens)
      lines.push(`- **Cache write:** ${(api.cache_creation_input_tokens / 1000).toFixed(1)}k`);
  }

  return lines.join("\n");
}

function renderBar(pct: number): string {
  const filled = Math.max(0, Math.min(20, Math.round(pct / 5)));
  return "█".repeat(filled) + "░".repeat(20 - filled);
}

// A turn the user stopped keeps what it said, marked.
function withInterrupted(content: string): string {
  return content ? `${content}\n\n*\\[interrupted\\]*` : "*\\[interrupted\\]*";
}

// What a reply's turn spent: the session's usage since the reply began.
// Without the model's own time from the session, the speed counts the turn
// less the time its tool calls ran.
function spent(
  entry: AgentEntry,
  msg: Message,
  told?: StreamEvent["turnUsage"],
): TurnUsage | undefined {
  const mark = entry.usageMark;
  const now = entry.session.usage;
  entry.usageMark = { ...now };
  if (!mark) return undefined;
  const d = (k: keyof UsageStats) => Math.max(0, now[k] - mark[k]);
  const usage: TurnUsage = {
    input: d("input_tokens"),
    output: d("output_tokens"),
    cacheRead: d("cache_read_tokens"),
    cacheWrite: d("cache_creation_tokens"),
  };
  if (!usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite) return undefined;
  if (told?.genMs) usage.genMs = told.genMs;
  else {
    const ms = Date.now() - msg.timestamp - toolTime(msg.events ?? []);
    if (ms > 0) Object.assign(usage, { genMs: ms, approx: true });
  }
  if (told?.allOutput != null && told.allOutput > usage.output) usage.allOutput = told.allOutput;
  return usage;
}

// The time some tool call of the turn was running, overlaps counted once.
function toolTime(events: StreamEvent[]): number {
  const spans = events
    .filter((e) => e.kind === "tool_use" && e.startedAt != null && e.durationMs != null)
    .map((e) => [e.startedAt!, e.startedAt! + e.durationMs!] as const)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of spans) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}
