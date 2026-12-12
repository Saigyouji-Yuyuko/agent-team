import { EventEmitter } from "events";
import {
  ClaudeSession,
  RunState,
  SessionConfig,
  SessionState,
  UsageStats,
  BackgroundTask,
} from "./claude";
import { CodexSession } from "./codex";
import { CursorSession } from "./cursor";
import { AgySession } from "./agy";
import { DshSession } from "./dsh";
import { CodebuddySession } from "./codebuddy";
import type { PanelToolset } from "../project/tools";
import { taskTools } from "./agy-tasks";
import { CommandRunner, RUN_INSTRUCTIONS } from "./runner";

// Where an agent's own `run` runs, and for whom (runner.ts).
export interface RunScope {
  workspaceId: string;
  cwd: string;
}

export interface HostSessionHandle extends EventEmitter {
  sessionId: string | null;
  usage: UsageStats;
  readonly isRunning: boolean;
  // Richer than isRunning; sessions that don't track it fall back to it.
  readonly runState?: RunState;
  // Effort in force when none was set explicitly (backend default).
  readonly effectiveEffort?: string | null;
  // Live background tasks (Claude: background Bash, subagents, Monitor).
  readonly backgroundTaskList?: BackgroundTask[];
  // Claude: effort/fast the next turn runs with, and whether a changed one
  // waits for the process to become idle.
  readonly nextTurnOptions?: { model?: string; effort?: string; fast?: boolean };
  readonly optionsPending?: boolean;
  send(message: string): Promise<void>;
  // Codex: a message for the running turn; false when no turn takes it.
  steer?(message: string, inputId: string): Promise<boolean>;
  // False while the running turn takes no message (it waits to retry).
  readonly canSteer?: boolean;
  abort(): void;
  setEffort?(level: string): void;
  setFastMode?(on: boolean): void;
  setModel?(model: string, effort: string | undefined, fast: boolean): void;
  setGoal?(goal: string | null): void;
  interrupt?(): Promise<boolean>;
  readonly interruptPending?: boolean;
  // Null once cancelled, else why it was not.
  cancelWake?(): string | null;
  readonly wake?: { at: number; reason: string } | null;
  // A wake-up the backend let pass (Claude), or a panel task's end (agy):
  // its prompt for the workspace to send, under `banner` if it names one.
  readonly wakeDue?: boolean;
  takeWake?(): { prompt: string; reason: string; banner?: string } | null;
  // `run`: the agent's own `run` beside the panel's tools (none for agy,
  // which has its own).
  setPanelTools?(tools: PanelToolset | null, run?: RunScope | null): void;
  // What takeWake would hand over now, taking nothing.
  peekWake?(): { prompt: string; reason: string; banner?: string } | null;
  // It ran on while the panel's server was down (in the host process): its
  // turn goes on, its events since the saved state follow.
  readonly live?: boolean;
  // Its state as just saved holds everything it said so far.
  acked?(): void;
  stopTask?(taskId: string): Promise<void>;
  simulateRateLimit?(info: { rateLimitType?: string; resetsAt?: number }): void;
  setProviderEnv?(env: Record<string, string> | undefined): void;
  getState(): SessionState;
  getContextUsage?(): Promise<Record<string, unknown> | null>;
  getUsageInfo?(): Promise<Record<string, unknown> | null>;
}

export interface HostInfo {
  id: string;
  label: string;
  type: "local" | "remote";
  connected: boolean;
}

export interface Host {
  readonly id: string;
  readonly label: string;
  readonly type: "local" | "remote";
  readonly connected: boolean;
  getInfo(): HostInfo;
  createSession(agentId: string, config: SessionConfig): HostSessionHandle;
  destroySession(agentId: string): void;
  restoreSession(agentId: string, state: SessionState): HostSessionHandle;
  // Agents whose sessions ran on while the panel's server was down (a host
  // in another process): restored, they go on.
  readonly liveAgents?: ReadonlySet<string>;
  // The commands an agent left running, after a restart: their ends.
  restoreTasks?(): void;
  stopTasks?(workspaceId: string): void;
  // Commands the agent's `run` left running.
  runningTasks?(agentId: string): number;
  close?(): void;
}

type AnySession =
  ClaudeSession | CodexSession | CursorSession | AgySession | DshSession | CodebuddySession;

export class LocalHost implements Host {
  readonly id: string;
  readonly label: string;
  readonly type = "local" as const;
  readonly connected = true;
  private sessions = new Map<string, AnySession>();
  private runner: CommandRunner | null;
  // Ends of commands for agents with no session yet (a start restores them).
  private notices = new Map<string, Array<[string, string]>>();

  constructor(id: string, label: string, opts?: { tasksDir?: string }) {
    this.id = id;
    this.label = label;
    this.runner = opts?.tasksDir
      ? new CommandRunner(opts.tasksDir, (task, text) => this.notice(task.agentId, task.id, text))
      : null;
  }

  private notice(agentId: string, name: string, text: string): void {
    const s = this.sessions.get(agentId);
    if (s) s.emit("taskEnd", name, text);
    else this.notices.set(agentId, [...(this.notices.get(agentId) ?? []), [name, text]]);
  }

  // Each agent's own `run` beside the panel's tools; the ends of its
  // commands come out of the session as "taskEnd".
  private adopt(agentId: string, session: AnySession): AnySession {
    this.sessions.set(agentId, session);
    const set = session.setPanelTools.bind(session);
    const runner = this.runner;
    (session as HostSessionHandle).setPanelTools = (tools, run) => {
      const own =
        run && runner
          ? {
              instructions: RUN_INSTRUCTIONS,
              tools: taskTools(runner.handlers(run.workspaceId, agentId, run.cwd)),
            }
          : null;
      set(
        own && tools
          ? {
              instructions: `${tools.instructions}\n\n${own.instructions}`,
              tools: [...tools.tools, ...own.tools],
            }
          : (own ?? tools),
      );
    };
    const waiting = this.notices.get(agentId);
    if (waiting) {
      this.notices.delete(agentId);
      setImmediate(() => {
        for (const [name, text] of waiting) session.emit("taskEnd", name, text);
      });
    }
    return session;
  }

  restoreTasks(): void {
    this.runner?.restore();
  }

  stopTasks(workspaceId: string): void {
    this.runner?.stopFor(workspaceId);
  }

  runningTasks(agentId: string): number {
    return this.runner?.running(agentId) ?? 0;
  }

  close(): void {
    this.runner?.close();
  }

  getInfo(): HostInfo {
    return { id: this.id, label: this.label, type: this.type, connected: this.connected };
  }

  createSession(agentId: string, config: SessionConfig): HostSessionHandle {
    const session =
      config.backend === "codex"
        ? new CodexSession(config)
        : config.backend === "cursor"
          ? new CursorSession(config)
          : config.backend === "agy"
            ? new AgySession(config)
            : config.backend === "dsh"
              ? new DshSession(config)
              : config.backend === "codebuddy"
                ? new CodebuddySession(config)
                : new ClaudeSession(config);
    return this.adopt(agentId, session);
  }

  destroySession(agentId: string): void {
    const s = this.sessions.get(agentId);
    if (s) {
      s.abort();
      this.sessions.delete(agentId);
    }
    this.runner?.stopAgent(agentId);
    this.notices.delete(agentId);
  }

  restoreSession(agentId: string, state: SessionState): HostSessionHandle {
    const session =
      state.config.backend === "codex"
        ? CodexSession.fromState(state)
        : state.config.backend === "cursor"
          ? CursorSession.fromState(state)
          : state.config.backend === "agy"
            ? AgySession.fromState(state)
            : state.config.backend === "dsh"
              ? DshSession.fromState(state)
              : state.config.backend === "codebuddy"
                ? CodebuddySession.fromState(state)
                : ClaudeSession.fromState(state);
    return this.adopt(agentId, session);
  }
}

export class HostRegistry {
  private hosts = new Map<string, Host>();

  register(host: Host): void {
    this.hosts.set(host.id, host);
  }

  get(id: string): Host | undefined {
    return this.hosts.get(id);
  }

  getDefault(): Host | undefined {
    for (const host of this.hosts.values()) {
      if (host.type === "local") return host;
    }
    return this.hosts.values().next().value;
  }

  getAll(): Host[] {
    return [...this.hosts.values()];
  }

  getAllInfo(): HostInfo[] {
    return this.getAll().map((h) => h.getInfo());
  }
}
