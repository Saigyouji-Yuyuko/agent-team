import { describe, it, expect } from "vitest";
import { EventEmitter } from "events";
import {
  CARRY_AGAIN_MS,
  CARRY_ON,
  Workspace,
  WorkspaceCallbacks,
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
  const PROMPT = `[From the panel] ${CARRY_ON}`;
  const TOLD = "was told to carry on where the server restart cut it off";
  // What the panel said of a cut turn.
  const lines = (ws: Workspace) =>
    ws.messages
      .filter((m) => m.kind === "system" && m.content.startsWith("↻"))
      .map((m) => m.content);
  const end = async (s: FakeSession) => {
    s.isRunning = false;
    s.emit("event", { kind: "result", content: "" });
    await tick();
  };

  it("tells an agent whose turn it cut off to carry on, under the message it was on and ahead of what was queued", async () => {
    const { state, id } = await cutOff("then this");
    expect(state.agents[0].cut).toBe(true);
    const go = state.messages!.find((m) => m.content === "go")!;
    const cut = state.messages!.find((m) => m.kind === "agent")!;
    expect(cut.content).toBe("*\\[interrupted\\]*");
    expect(state.agents[0].input).toEqual({ id: go.id, replies: [cut.id], stopped: "restart" });

    const { ws, session } = restart(state);
    expect(ws.takeCut(id)).toBe(true);
    expect(ws.carryOn(id)).toBe(true);
    expect(session(id).sent).toEqual([PROMPT]);
    // A line of the panel's, no message of anyone's: the turn stays the user's.
    expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
      "go",
      "then this",
    ]);
    expect(lines(ws).at(-1)).toContain(TOLD);
    const reply = ws.messages.filter((m) => m.kind === "agent").at(-1)!;
    expect(reply.id).not.toBe(cut.id);
    expect(ws.getState().agents[0].input).toEqual({ id: go.id, replies: [cut.id, reply.id] });
    expect(ws.messages.find((m) => m.content === "then this")?.status).toBe("queued");
    // Told once: not again by this start, nor after the next (cut while
    // its reply comes, the guard against carrying on again holds it).
    expect(ws.carryOn(id)).toBe(false);
    expect(ws.getState().agents[0]).toMatchObject({ cut: true, carried: { input: go.id } });

    await end(session(id));
    expect(session(id).sent).toEqual([PROMPT, "then this"]);
    await end(session(id));
    expect(ws.getState().agents[0].cut).toBeUndefined();
    ws.dispose();
  });

  it("carries on a turn cut off again before its slot came, and one a crash cut mid-reply", async () => {
    const { state, id } = await cutOff();
    const first = restart(state);
    expect(first.ws.takeCut(id)).toBe(true);
    first.ws.abortAll("restart");
    const again = restart(first.ws.getState());
    expect(again.ws.takeCut(id)).toBe(true);
    expect(lines(again.ws)).toEqual([]);
    first.ws.dispose();
    again.ws.dispose();

    const live = makeWorkspace();
    await live.ws.sendMessage("go");
    const crashed = live.ws.getState();
    live.ws.dispose();
    expect(crashed.messages!.at(-1)!.status).toBe("streaming");
    const back = restart(crashed);
    expect(back.ws.takeCut(live.agent.id)).toBe(true);
    expect(back.ws.getState().agents[0].input).toMatchObject({ stopped: "restart" });
    back.ws.dispose();
  });

  it("carries on the agent that was cut and no other", async () => {
    const { ws, agent } = makeWorkspace();
    const other = ws.addAgent("B", "claude-fable-5", "b", "#777", { backend: "claude" });
    await ws.sendMessage("first, for A");
    ws.agents.get(agent.id)!.session.abort();
    ws.agents.get(agent.id)!.session.emit("event", { kind: "result", content: "" });
    await tick();
    await ws.sendMessage("go", other.id);
    ws.abortAll("restart");
    const state = ws.getState();
    ws.dispose();
    expect(state.agents.map((a) => a.cut)).toEqual([undefined, true]);

    const back = restart(state);
    expect(back.ws.takeCut(agent.id)).toBe(false);
    expect(back.ws.takeCut(other.id)).toBe(true);
    expect(back.ws.carryOn(agent.id)).toBe(false);
    expect(back.ws.carryOn(other.id)).toBe(true);
    expect(back.session(agent.id).sent).toEqual([]);
    expect(back.session(other.id).sent).toEqual([PROMPT]);
    expect(lines(back.ws).at(-1)).toContain("**B** was told to carry on");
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

  it("leaves background work alone when the user stopped the turn it came from", async () => {
    const { ws, session, agent } = makeWorkspace();
    await ws.sendMessage("go");
    session.isRunning = false;
    session.emit("event", { kind: "result", content: "", interrupted: true });
    session.emit("runState", "waiting");
    await tick();
    // A crash now, or a shutdown: neither is a turn to carry on.
    expect(ws.getState().agents[0].cut).toBeUndefined();
    const crashed = restart(ws.getState());
    expect(crashed.ws.takeCut(agent.id)).toBe(false);
    crashed.ws.dispose();

    ws.abortAll("restart");
    const state = ws.getState();
    expect(state.agents[0].cut).toBeUndefined();
    expect(state.agents[0].input).toMatchObject({ stopped: "user" });
    const back = restart(state);
    expect(back.ws.takeCut(agent.id)).toBe(false);
    expect(back.ws.carryOn(agent.id)).toBe(false);
    expect(back.session(agent.id).sent).toEqual([]);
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
    stop.ws.dispose();

    // Stop on an agent that runs nothing yet calls the carry-on off too.
    const idle = restart(state);
    expect(idle.ws.takeCut(id)).toBe(true);
    await idle.ws.interruptAgent(id);
    expect(idle.ws.carryOn(id)).toBe(false);
    expect(idle.ws.getState().agents[0].cut).toBeUndefined();
    expect(idle.session(id).sent).toEqual([]);
    expect(lines(idle.ws)).toEqual([]);
    idle.ws.dispose();

    const archived = restart({ ...state, archivedAt: 5 });
    expect(archived.ws.takeCut(id)).toBe(false);
    expect(archived.ws.getState().agents[0].cut).toBeUndefined();
    archived.ws.dispose();
  });

  it("tells the ends of commands cut off with the turn in the carry-on itself", async () => {
    const { state, id } = await cutOff();
    const { ws, session } = restart(state);
    expect(ws.takeCut(id)).toBe(true);
    ws.pauseAgent(id, Date.now() + 60_000, false, "start");
    session(id).emit("taskEnd", "r1-x", "[Command r1-x was cut off]");
    await tick();
    expect(session(id).sent).toEqual([]);
    ws.endPause(id);
    expect(session(id).sent).toEqual([`${PROMPT}\n\n[Command r1-x was cut off]`]);
    ws.dispose();
  });

  it("takes the waiting ends of commands along in the project manager's carry-on too", async () => {
    const { state, id } = await cutOff();
    const { ws, session } = restart(state);
    // The manager owes this worker's carry-on: its word comes as a message.
    ws.dropCut(id);
    ws.pauseAgent(id, Date.now() + 60_000, false, "start");
    session(id).emit("taskEnd", "r1-x", "[Command r1-x was cut off]");
    const panel = { workspaceId: "ws-lead", name: "Lead", role: "panel" as const };
    expect(ws.deliver(CARRY_ON, panel, PROMPT)).toBe("queued");
    await tick();
    expect(session(id).sent).toEqual([]);
    ws.endPause(id);
    expect(session(id).sent).toEqual([`${PROMPT}\n\n[Command r1-x was cut off]`]);
    ws.dispose();
  });

  it("carries the cut turn on before a message from another workspace that came ahead of its slot", async () => {
    const { state, id } = await cutOff();
    const { ws, session } = restart(state);
    expect(ws.takeCut(id)).toBe(true);
    const lead = { workspaceId: "ws-lead", name: "lead", role: "lead" as const };
    expect(ws.deliver("and the tests?", lead, "[From the project lead]\n\nand the tests?")).toBe(
      "queued",
    );
    expect(session(id).sent).toEqual([PROMPT]);
    expect(lines(ws).at(-1)).toContain(TOLD);
    // The slot, when it comes, finds the turn running.
    expect(ws.carryOn(id)).toBe(false);
    ws.dequeueNext(id);
    expect(session(id).sent).toEqual([PROMPT]);

    await end(session(id));
    expect(session(id).sent).toEqual([PROMPT, "[From the project lead]\n\nand the tests?"]);
    ws.dispose();
  });

  it("carries the cut turn on when a pause that held it through its slot ends, ahead of the message that waited", async () => {
    const { state, id } = await cutOff();
    const { ws, session } = restart(state);
    expect(ws.takeCut(id)).toBe(true);
    // As the project manager spaces a lead's message out (spaceStart).
    ws.pauseAgent(id, Date.now() + 60_000);
    const lead = { workspaceId: "ws-lead", name: "lead", role: "lead" as const };
    expect(ws.deliver("status?", lead, "[From the project lead]\n\nstatus?")).toBe("queued");
    // The turn's own slot comes during the pause.
    expect(ws.carryOn(id)).toBe(false);
    ws.dequeueNext(id);
    expect(session(id).sent).toEqual([]);

    ws.endPause(id);
    expect(session(id).sent).toEqual([PROMPT]);
    expect(lines(ws).at(-1)).toContain(TOLD);
    await end(session(id));
    expect(session(id).sent).toEqual([PROMPT, "[From the project lead]\n\nstatus?"]);
    ws.dispose();
  });

  it("calls the carry-on off on a Stop the backend takes as an interrupt, with nothing running", async () => {
    const { state, id } = await cutOff();
    const { ws, session } = restart(state);
    expect(ws.takeCut(id)).toBe(true);
    const interrupts: string[] = [];
    Object.assign(session(id), {
      interrupt: () => {
        interrupts.push("interrupt");
        return Promise.resolve(true);
      },
    });
    await ws.interruptAgent(id);
    // Nothing runs: no interrupt goes out, and no abort stands in for it.
    expect(interrupts).toEqual([]);
    expect(ws.carryOn(id)).toBe(false);
    expect(ws.getState().agents[0].cut).toBeUndefined();
    expect(session(id).sent).toEqual([]);
    ws.dispose();
  });

  it("reads a turn on another session's message that the user stopped as stopped, whatever still ran in the background", async () => {
    const { ws, session } = makeWorkspace();
    const lead = { workspaceId: "ws-lead", name: "lead", role: "lead" as const };
    expect(ws.deliver("build it", lead, "[From the project lead]\n\nbuild it")).toBe("sent");
    session.isRunning = false;
    session.emit("event", { kind: "result", content: "", interrupted: true });
    session.emit("runState", "waiting");
    await tick();
    const saved = ws.getState();
    expect(saved.agents[0].delivered).toMatchObject({ stopped: "user", waiting: true });
    // A crash now: the state as it was last written.
    const back = restart(saved);
    expect(back.ws.lastDelivered()).toMatchObject([{ stopped: "user" }]);
    ws.dispose();
    back.ws.dispose();
  });

  it("keeps the cut for the next start when the history was not read", async () => {
    const { state, id } = await cutOff();
    const { messages: _unread, ...rest } = state;
    const { ws, session } = restart(rest);
    expect(ws.messagesLoaded).toBe(false);
    expect(ws.takeCut(id)).toBe(false);
    expect(ws.carryOn(id)).toBe(false);
    expect(session(id).sent).toEqual([]);
    expect(ws.getState().agents[0].cut).toBe(true);
    ws.dispose();
  });

  it("leaves a turn cut off again within minutes of carrying on as it is, and says so; a later one carries on", async () => {
    const { state, id } = await cutOff();
    const go = state.messages!.find((m) => m.content === "go")!;
    // Carried on, then cut again by the next restart, `ago` ms later.
    const again = (ago: number) => {
      const first = restart(state);
      expect(first.ws.takeCut(id)).toBe(true);
      expect(first.ws.carryOn(id)).toBe(true);
      first.ws.abortAll("restart");
      const saved = first.ws.getState();
      first.ws.dispose();
      expect(saved.agents[0]).toMatchObject({ cut: true, carried: { input: go.id } });
      saved.agents[0].carried!.at = Date.now() - ago;
      return saved;
    };

    const soon = restart(again(60_000));
    expect(soon.ws.takeCut(id)).toBe(false);
    expect(lines(soon.ws).at(-1)).toContain("cut off again right after it carried on");
    expect(soon.ws.carryOn(id)).toBe(false);
    expect(soon.session(id).sent).toEqual([]);
    expect(soon.ws.getState().agents[0].cut).toBeUndefined();
    soon.ws.dispose();

    const later = restart(again(CARRY_AGAIN_MS + 1000));
    expect(later.ws.takeCut(id)).toBe(true);
    expect(later.ws.carryOn(id)).toBe(true);
    later.ws.dispose();
  });

  it("carries on the next message's turn though the one before it was carried on minutes ago", async () => {
    const { state, id } = await cutOff("then this");
    const first = restart(state);
    expect(first.ws.takeCut(id)).toBe(true);
    expect(first.ws.carryOn(id)).toBe(true);
    await end(first.session(id));
    expect(first.session(id).sent).toEqual([PROMPT, "then this"]);
    first.ws.abortAll("restart");
    const saved = first.ws.getState();
    first.ws.dispose();
    const then = saved.messages!.find((m) => m.content === "then this")!;
    expect(saved.agents[0]).toMatchObject({ cut: true, input: { id: then.id } });

    const back = restart(saved);
    expect(back.ws.takeCut(id)).toBe(true);
    expect(back.ws.carryOn(id)).toBe(true);
    expect(back.session(id).sent).toEqual([PROMPT]);
    back.ws.dispose();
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
    // The retry is due: it goes by itself, and first; the wake-up waits.
    expect(session.sent).toEqual(["first", "first"]);
    expect(ws.retryLast(agent.id)).toBe(false);
    session.isRunning = false;
    session.emit("event", { kind: "result", content: "" });
    await tick();
    expect(session.sent).toEqual(["first", "first", "Check the runs."]);
  });
});

describe("Retrying a failed turn", () => {
  const ERROR = "[Codex error] thread t-1 already has an active writer";
  const fail = async (s: FakeSession, text?: string) => {
    if (text) s.emit("event", { kind: "text_delta", content: text });
    s.isRunning = false;
    s.emit("event", { kind: "error", content: ERROR });
    await tick();
  };
  const lastReply = (ws: Workspace) => ws.messages.filter((m) => m.kind === "agent").at(-1)!;

  it("sends the prompt again when the model saw none of it, the replies under the same message", async () => {
    const { ws, agent, session } = makeWorkspace();
    await ws.sendMessage("review this");
    await fail(session);
    const failed = lastReply(ws);
    expect(failed.status).toBe("error");

    expect(ws.retryTurn(agent.id, failed.id)).toBeNull();
    expect(session.sent).toEqual(["review this", "review this"]);
    expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
      "review this",
    ]);
    const go = ws.messages.find((m) => m.kind === "user")!;
    expect(ws.getState().agents[0].input).toEqual({
      id: go.id,
      replies: [failed.id, lastReply(ws).id],
    });
    ws.dispose();
  });

  it("after a restart, passes the message the turn was on, its prompt no longer known", async () => {
    const { ws, session } = makeWorkspace();
    await ws.sendMessage("review this");
    await fail(session);
    const state = ws.getState();
    ws.dispose();
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const back = Workspace.fromState(JSON.parse(JSON.stringify(state)) as WorkspaceState, registry);
    const id = state.agents[0].id;
    expect(back.retryTurn(id, lastReply(back).id)).toBeNull();
    const sent = host.sessions.get(id)!.sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/failed before it reached you[\s\S]*review this$/);
    back.dispose();
  });

  it("has the agent carry on when the turn failed after the model answered", async () => {
    const { ws, agent, session } = makeWorkspace();
    await ws.sendMessage("review this");
    await fail(session, "Looking at it");
    expect(ws.retryTurn(agent.id, lastReply(ws).id)).toBeNull();
    expect(session.sent[1]).toContain("Carry on where you left off");
    ws.dispose();
  });

  it("refuses a turn that is not the agent's latest, one that did not fail, and a busy agent", async () => {
    const { ws, agent, session } = makeWorkspace();
    await ws.sendMessage("first");
    await fail(session);
    const failed = lastReply(ws);
    expect(ws.retryTurn(agent.id, failed.id)).toBeNull();
    expect(ws.retryTurn(agent.id, lastReply(ws).id)).toMatch(/latest failed turn/);
    expect(ws.retryTurn(agent.id, failed.id)).toMatch(/latest failed turn/);
    session.isRunning = false;
    session.emit("event", { kind: "result", content: "" });
    await tick();
    expect(ws.retryTurn(agent.id, lastReply(ws).id)).toMatch(/latest failed turn/);

    await ws.sendMessage("second");
    await fail(session);
    const again = lastReply(ws);
    session.isRunning = true;
    expect(ws.retryTurn(agent.id, again.id)).toMatch(/busy/);
    expect(session.sent).toEqual(["first", "first", "second"]);
    ws.dispose();
  });
});
