import { describe, it, expect } from "vitest";
import { EventEmitter } from "events";
import {
  CARRY_AGAIN_MS,
  CARRY_ON,
  Workspace,
  WorkspaceCallbacks,
  type Message,
  type WorkspaceState,
} from "../../src/workspace/workspace";
import { HostRegistry, Host, HostSessionHandle, HostInfo, LocalHost } from "../../src/session/host";
import { SessionConfig, SessionState, UsageStats } from "../../src/session/claude";

const emptyUsage: UsageStats = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  turns: 0,
  duration_ms: 0,
};

// Like ClaudeSession: abort() clears the running flag synchronously.
class FakeSession extends EventEmitter implements HostSessionHandle {
  sessionId: string | null = null;
  usage: UsageStats = { ...emptyUsage };
  isRunning = false;
  sent: string[] = [];
  constructor(private config: SessionConfig) {
    super();
  }
  send(prompt: string): Promise<void> {
    this.sent.push(prompt);
    this.isRunning = true;
    return Promise.resolve();
  }
  abort(): void {
    this.isRunning = false;
  }
  // As ClaudeSession's: never while a turn runs.
  due = false;
  get wakeDue(): boolean {
    return this.due && !this.isRunning;
  }
  pendingWake: { prompt: string; reason: string; banner?: string } | null = null;
  takeWake(): { prompt: string; reason: string; banner?: string } | null {
    const w = this.pendingWake;
    this.pendingWake = null;
    this.due = false;
    return w;
  }
  getState(): SessionState {
    return { sessionId: this.sessionId, config: this.config, usage: this.usage };
  }
}

class FakeHost implements Host {
  readonly id = "local";
  readonly label = "Local";
  readonly type = "local" as const;
  readonly connected = true;
  sessions = new Map<string, FakeSession>();
  getInfo(): HostInfo {
    return { id: this.id, label: this.label, type: this.type, connected: this.connected };
  }
  createSession(agentId: string, config: SessionConfig): HostSessionHandle {
    const s = new FakeSession(config);
    this.sessions.set(agentId, s);
    return s;
  }
  destroySession(agentId: string): void {
    this.sessions.get(agentId)?.abort();
    this.sessions.delete(agentId);
  }
  restoreSession(agentId: string, state: SessionState): HostSessionHandle {
    return this.createSession(agentId, state.config);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function makeWorkspace(cb: Partial<WorkspaceCallbacks> = {}) {
  const host = new FakeHost();
  const registry = new HostRegistry();
  registry.register(host);
  const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, {
    onNewMessage: () => {},
    onStreamEvent: () => {},
    onMessageDone: () => {},
    ...cb,
  });
  const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", {
    backend: "claude",
    providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "sk-secret" },
  });
  const session = host.sessions.get(agent.id)!;
  return { ws, host, agent, session };
}

describe("Workspace teardown", () => {
  it("dispose does not start a queued prompt and releases the sessions", async () => {
    const { ws, host, session } = makeWorkspace();
    await ws.sendMessage("running");
    await ws.sendMessage("queued");
    ws.dispose();
    await tick();
    expect(session.sent).toEqual(["running"]);
    expect(host.sessions.size).toBe(0);
    expect(session.listenerCount("event")).toBe(0);
  });

  it("a real LocalHost forgets the sessions of a disposed workspace", () => {
    const host = new LocalHost("local", "Local");
    const registry = new HostRegistry();
    registry.register(host);
    const ws = new Workspace("ws-d", "d", "p", "local", "/tmp", registry);
    ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    ws.dispose();
    expect((host as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  it("removing an agent mid-turn finishes its reply and drops its queue", async () => {
    const done: string[] = [];
    const { ws, agent } = makeWorkspace({
      onMessageDone: (_ws, id, status) => done.push(`${id}:${status}`),
    });
    await ws.sendMessage("go");
    await ws.sendMessage("later");
    const reply = ws.messages.find((m) => m.kind === "agent")!;
    const queued = ws.messages.find((m) => m.status === "queued")!;

    expect(ws.removeAgent(agent.id)).toEqual([queued.id]);
    expect(reply.status).toBe("done");
    expect(done).toContain(`${reply.id}:done`);
    expect(ws.messages.some((m) => m.id === queued.id)).toBe(false);
    expect(ws.isIdle).toBe(true);
    expect(ws.removeAgent(agent.id)).toBeNull();
  });
});

describe("Workspace persistence", () => {
  it("never writes account tokens into the state", () => {
    const { ws } = makeWorkspace();
    expect(JSON.stringify(ws.getState())).not.toContain("sk-secret");
  });

  it("background-task churn is reported as transient", () => {
    const updates: Array<boolean | undefined> = [];
    const { session } = makeWorkspace({
      onAgentUpdated: (_ws, _agent, transient) => updates.push(transient),
    });
    session.emit("backgroundTasks", []);
    expect(updates).toEqual([true]);
  });

  it("a reply cut off by a restart is marked interrupted, and orphaned queue entries go", () => {
    const registry = new HostRegistry();
    registry.register(new FakeHost());
    const agent = {
      id: "agent-1",
      name: "A",
      model: "claude-fable-5",
      avatar: "a",
      color: "#888",
      isDefault: true,
      session: {
        sessionId: null,
        config: { cwd: "/tmp", backend: "claude" as const },
        usage: emptyUsage,
      },
    };
    const ws = Workspace.fromState(
      {
        id: "ws-r",
        name: "r",
        project: "p",
        hostId: "local",
        cwd: "/tmp",
        createdAt: 1,
        agents: [agent],
        messages: [
          { id: "u", kind: "user", agentId: null, content: "go", timestamp: 2, status: "done" },
          {
            id: "r",
            kind: "agent",
            agentId: "agent-1",
            content: "half",
            timestamp: 3,
            status: "streaming",
          },
          {
            id: "q1",
            kind: "user",
            agentId: null,
            content: "next",
            timestamp: 4,
            status: "queued",
            queuedFor: "agent-1",
          },
          {
            id: "q2",
            kind: "user",
            agentId: null,
            content: "lost",
            timestamp: 5,
            status: "queued",
            queuedFor: "agent-gone",
          },
        ],
      },
      registry,
    );
    const reply = ws.messages.find((m) => m.id === "r")!;
    expect(reply.status).toBe("done");
    expect(reply.content).toBe("half\n\n*\\[interrupted\\]*");
    expect(ws.messages.map((m) => m.id)).toEqual(["u", "r", "q1"]);
  });
});

describe("Workspace after a restart", () => {
  // The workspace as a start finds it: from its saved state, on a new host.
  const restart = (state: WorkspaceState) => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const ws = Workspace.fromState(JSON.parse(JSON.stringify(state)) as WorkspaceState, registry);
    return { ws, session: (id: string) => host.sessions.get(id)! };
  };
  // A turn on "go" that a shutdown cut off, as saved.
  const cutOff = async (queued?: string) => {
    const { ws, agent } = makeWorkspace();
    await ws.sendMessage("go");
    if (queued) await ws.sendMessage(queued);
    ws.abortAll("restart");
    const state = ws.getState();
    ws.dispose();
    return { state, id: agent.id };
  };
  const panel = (ws: Workspace) => ws.messages.filter((m) => m.from?.role === "panel");

  it("tells an agent whose turn it cut off to carry on, ahead of what was queued for it", async () => {
    const { state, id } = await cutOff("then this");
    expect(state.agents[0].cut).toBe(true);
    const cut = state.messages!.find((m) => m.kind === "agent")!;
    expect(cut.content).toBe("*\\[interrupted\\]*");

    const { ws, session } = restart(state);
    expect(ws.takeCut(id)).toBe(true);
    expect(ws.carryOn(id)).toBe(true);
    expect(session(id).sent).toEqual([`[From the panel] ${CARRY_ON}`]);
    expect(panel(ws)).toMatchObject([{ kind: "user", content: CARRY_ON, status: "done" }]);
    expect(ws.messages.find((m) => m.content === "then this")?.status).toBe("queued");
    // Told once: not again by this start, nor after the next.
    expect(ws.carryOn(id)).toBe(false);
    expect(ws.getState().agents[0].cut).toBeUndefined();

    session(id).isRunning = false;
    session(id).emit("event", { kind: "result", content: "" });
    await tick();
    expect(session(id).sent).toEqual([`[From the panel] ${CARRY_ON}`, "then this"]);
    ws.dispose();
  });

  it("carries on a turn cut off again before its slot came, and one a crash cut mid-reply", async () => {
    const { state, id } = await cutOff();
    const first = restart(state);
    first.ws.abortAll("restart");
    const again = restart(first.ws.getState());
    expect(again.ws.takeCut(id)).toBe(true);
    first.ws.dispose();
    again.ws.dispose();

    const live = makeWorkspace();
    await live.ws.sendMessage("go");
    const crashed = live.ws.getState();
    live.ws.dispose();
    expect(crashed.messages!.at(-1)!.status).toBe("streaming");
    const back = restart(crashed);
    expect(back.ws.takeCut(live.agent.id)).toBe(true);
    back.ws.dispose();
  });

  it("counts background work and a wake-up still to come when the state was saved as cut", () => {
    const { ws, session, agent } = makeWorkspace();
    expect(ws.getState().agents[0].cut).toBeUndefined();
    session.emit("runState", "waiting");
    expect(ws.getState().agents[0].cut).toBe(true);
    session.emit("runState", "sleeping");
    const back = restart(ws.getState());
    expect(back.ws.takeCut(agent.id)).toBe(true);
    session.emit("runState", "idle");
    expect(ws.getState().agents[0].cut).toBeUndefined();
    ws.dispose();
    back.ws.dispose();
  });

  it("carries nothing on that the user stopped, cleared, or has written to since", async () => {
    const stopped = makeWorkspace();
    await stopped.ws.sendMessage("go");
    stopped.ws.abortAll();
    expect(stopped.ws.getState().agents[0].cut).toBeUndefined();
    stopped.ws.dispose();

    const { state, id } = await cutOff();
    const wrote = restart(state);
    expect(wrote.ws.takeCut(id)).toBe(true);
    await wrote.ws.sendMessage("never mind, do this");
    expect(wrote.ws.carryOn(id)).toBe(false);
    expect(wrote.session(id).sent).toEqual(["never mind, do this"]);
    wrote.ws.dispose();

    const cleared = restart(state);
    expect(cleared.ws.clearContext(id)).toBe(true);
    expect(cleared.ws.carryOn(id)).toBe(false);
    cleared.ws.dispose();

    const stop = restart(state);
    stop.ws.abortAll();
    expect(stop.ws.carryOn(id)).toBe(false);
    expect(panel(stop.ws)).toEqual([]);
    stop.ws.dispose();

    const archived = restart({ ...state, archivedAt: 5 });
    expect(archived.ws.takeCut(id)).toBe(false);
    archived.ws.dispose();
  });

  it("leaves a carry-on cut off again within minutes as it is, and says so; a later one carries on", async () => {
    const { state, id } = await cutOff();
    const told = (at: number): WorkspaceState => {
      const carry: Message = {
        id: "carry",
        kind: "user",
        agentId: null,
        content: CARRY_ON,
        timestamp: at,
        status: "done",
        from: { workspaceId: state.id, name: state.name, role: "panel" },
      };
      const reply: Message = {
        id: "r2",
        kind: "agent",
        agentId: id,
        content: "*\\[interrupted\\]*",
        timestamp: at + 1,
        status: "done",
      };
      return {
        ...state,
        messages: [...state.messages!, carry, reply],
        agents: [
          {
            ...state.agents[0],
            cut: true,
            delivered: { id: "carry", replies: ["r2"], stopped: "restart", answered: true },
          },
        ],
      };
    };
    const soon = restart(told(Date.now() - 60_000));
    expect(soon.ws.takeCut(id)).toBe(false);
    expect(soon.ws.messages.at(-1)).toMatchObject({ kind: "system" });
    expect(soon.ws.messages.at(-1)!.content).toContain("cut off again right after it carried on");
    expect(soon.ws.carryOn(id)).toBe(false);
    soon.ws.dispose();

    const later = restart(told(Date.now() - CARRY_AGAIN_MS - 1000));
    expect(later.ws.takeCut(id)).toBe(true);
    later.ws.dispose();
  });

  it("leaves a worker's turn on its lead's word to the project manager, and carries on its own", async () => {
    const { state, id } = await cutOff();
    const lead = { workspaceId: "ws-lead", name: "lead", role: "lead" as const };
    const task = { ...state.messages!.find((m) => m.content === "go")!, from: lead };
    const reply = state.messages!.find((m) => m.kind === "agent")!;
    const worker: WorkspaceState = {
      ...state,
      messages: state.messages!.map((m) => (m.id === task.id ? task : m)),
      projectLink: { projectId: "p", role: "worker" },
      agents: [
        {
          ...state.agents[0],
          delivered: { id: task.id, replies: [reply.id], stopped: "restart" },
        },
      ],
    };
    const reporting = restart(worker);
    expect(reporting.ws.takeCut(id)).toBe(false);
    expect(reporting.ws.carryOn(id)).toBe(false);
    reporting.ws.dispose();

    // One the user switched off is theirs, whatever drove the turn.
    const own = restart({ ...worker, projectLink: { ...worker.projectLink!, unreported: true } });
    expect(own.ws.takeCut(id)).toBe(true);
    own.ws.dispose();

    // The user wrote to the worker after the lead's task: that turn was cut.
    const talk: Message = {
      id: "u2",
      kind: "user",
      agentId: null,
      content: "and the tests?",
      timestamp: reply.timestamp + 1,
      status: "done",
    };
    const answer: Message = { ...reply, id: "r2", timestamp: reply.timestamp + 2 };
    const since = restart({
      ...worker,
      messages: [...worker.messages!, talk, answer],
      agents: [
        {
          ...worker.agents[0],
          delivered: { id: task.id, replies: [reply.id], since: true },
        },
      ],
    });
    expect(since.ws.takeCut(id)).toBe(true);
    expect(since.ws.carryOn(id)).toBe(true);
    // Nobody waits on what comes of it: the lead is told nothing.
    expect(since.ws.lastDelivered()).toMatchObject([
      { input: { content: CARRY_ON }, answered: true },
    ]);
    since.ws.dispose();
  });
});

describe("Workspace wake-ups", () => {
  it("sends a wake-up the backend let pass once the agent is free, after its queue", async () => {
    const { ws, session } = makeWorkspace();
    const finish = async () => {
      session.isRunning = false;
      session.emit("event", { kind: "result", content: "" });
      await tick();
    };
    await ws.sendMessage("first");
    await ws.sendMessage("queued");
    session.pendingWake = { prompt: "Check the runs.", reason: "runs" };
    session.due = true;
    session.emit("wakeDue");
    await tick();
    expect(session.sent).toEqual(["first"]);
    await finish();
    expect(session.sent).toEqual(["first", "queued"]);
    await finish();
    expect(session.sent).toEqual(["first", "queued", "Check the runs."]);
    const reply = ws.messages.at(-1)!;
    expect(reply.kind).toBe("agent");
    expect(reply.events?.[0]).toMatchObject({ kind: "notice", level: "wakeup" });
    expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
      "first",
      "queued",
    ]);
  });

  it("opens the reply under the banner the session names for its wake-up (an agy task's end)", async () => {
    const { ws, session } = makeWorkspace();
    session.pendingWake = {
      prompt: "[agent-team panel] Background task t1 (`make`) exited with code 0 after 9 s.",
      reason: "`make` finished",
      banner: "`make` finished",
    };
    session.due = true;
    session.emit("wakeDue");
    await tick();
    expect(session.sent).toEqual([
      "[agent-team panel] Background task t1 (`make`) exited with code 0 after 9 s.",
    ]);
    expect(ws.messages.filter((m) => m.kind === "user")).toEqual([]);
    expect(ws.messages.at(-1)!.events?.[0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
      content: "`make` finished",
    });
  });

  it("holds a due wake-up while the queue is paused, and sends it once the pause ends", async () => {
    const { ws, agent, session } = makeWorkspace();
    ws.pauseAgent(agent.id, Date.now() + 60_000);
    session.pendingWake = { prompt: "Check the runs.", reason: "runs" };
    session.due = true;
    session.emit("wakeDue");
    await tick();
    expect(session.sent).toEqual([]);
    ws.endPause(agent.id);
    await tick();
    expect(session.sent).toEqual(["Check the runs."]);
  });

  it("a pending rate-limit retry goes before a due wake-up", async () => {
    const { ws, agent, session } = makeWorkspace();
    await ws.sendMessage("first");
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "Usage limit reached (session)." });
    await tick();
    ws.pauseAgent(agent.id, Date.now() - 1, true);
    session.pendingWake = { prompt: "Check the runs.", reason: "runs" };
    session.due = true;
    session.emit("wakeDue");
    await tick();
    expect(session.sent).toEqual(["first"]);
    expect(ws.retryLast(agent.id)).toBe(true);
    expect(session.sent).toEqual(["first", "first"]);
    session.isRunning = false;
    session.emit("event", { kind: "result", content: "" });
    await tick();
    expect(session.sent).toEqual(["first", "first", "Check the runs."]);
  });
});
