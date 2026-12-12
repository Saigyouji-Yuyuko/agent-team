import { describe, it, expect } from "vitest";
import { decide, type SchedView } from "../../src/workspace/scheduler";
import { Workspace, type MessageOrigin, type WorkspaceState } from "../../src/workspace/workspace";
import { HostRegistry } from "../../src/session/host";
import { FakeHost, FakeSession } from "./fakes";

const view = (v: Partial<SchedView>): SchedView => ({
  now: 1000,
  running: false,
  hold: null,
  cut: false,
  queue: [],
  wakeDue: false,
  ...v,
});
const u = (id: string) => ({ id, kind: "user" as const });
const s = (id: string) => ({ id, kind: "session" as const });
const t = (id: string) => ({ id, kind: "task" as const });

describe("decide", () => {
  it("waits while a turn runs, whatever waits", () => {
    expect(decide(view({ running: true, queue: [u("a")], cut: true }))).toEqual({ act: "wait" });
  });

  it("puts the user's messages first, then a cut turn's carry-on, then other sessions', then ends of commands, then a wake-up", () => {
    const all = view({ cut: true, wakeDue: true, queue: [s("s1"), t("t1"), u("u1"), t("t2")] });
    expect(decide(all)).toEqual({ act: "dispatch", ids: ["u1"], wake: false });
    expect(decide({ ...all, queue: [s("s1"), t("t1"), t("t2")] })).toEqual({ act: "carry_on" });
    expect(decide({ ...all, cut: false, queue: [t("t1"), s("s1")] })).toEqual({
      act: "dispatch",
      ids: ["s1"],
      wake: false,
    });
    // Ends that wait together, with a wake-up due, go as one turn.
    expect(decide({ ...all, cut: false, queue: [t("t1"), t("t2")] })).toEqual({
      act: "dispatch",
      ids: ["t1", "t2"],
      wake: true,
    });
    expect(decide({ ...all, cut: false, queue: [] })).toEqual({ act: "wake" });
    expect(decide(view({}))).toEqual({ act: "wait" });
  });

  it("lets the user's message pass a spacing hold, and nothing else", () => {
    const spacing = view({ hold: { until: 5000, kind: "spacing" }, queue: [s("s1"), u("u1")] });
    expect(decide(spacing)).toEqual({ act: "dispatch", ids: ["u1"], wake: false });
    expect(decide({ ...spacing, queue: [s("s1")] })).toEqual({ act: "wait", until: 5000 });
    for (const kind of ["retry", "start"] as const) {
      expect(decide({ ...spacing, hold: { until: 5000, kind } })).toEqual({
        act: "wait",
        until: 5000,
      });
    }
  });

  it("ends a hold at its time: a retry's in the retry, another's in the queue moving", () => {
    expect(decide(view({ hold: { until: 1000, kind: "retry" }, queue: [u("u1")] }))).toEqual({
      act: "retry",
    });
    expect(decide(view({ hold: { until: 999, kind: "start" } }))).toEqual({ act: "release" });
  });
});

const tick = () => new Promise((r) => setTimeout(r, 5));
// Polls rather than sleeping a fixed time: a loaded machine runs timers late.
const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};
const LEAD: MessageOrigin = { workspaceId: "ws-lead", name: "Lead", role: "lead" };

function makeWorkspace() {
  const host = new FakeHost();
  const registry = new HostRegistry();
  registry.register(host);
  const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, {
    onNewMessage: () => {},
    onStreamEvent: () => {},
    onMessageDone: () => {},
  });
  const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
  return { ws, agent, session: host.lastSession!, registry, host };
}

const end = async (s: FakeSession) => {
  s.isRunning = false;
  s.emit("event", { kind: "result", content: "" });
  await tick();
};

describe("the queue", () => {
  it("takes the user's message ahead of another session's that came first", async () => {
    const { ws, session } = makeWorkspace();
    await ws.sendMessage("busy");
    ws.deliver("from the lead", LEAD, "lead prompt");
    await ws.sendMessage("mine");
    await end(session);
    expect(session.sent).toEqual(["busy", "mine"]);
    await end(session);
    expect(session.sent).toEqual(["busy", "mine", "lead prompt"]);
    ws.dispose();
  });

  it("holds another session's message through a spacing pause, not the user's", async () => {
    const { ws, agent, session } = makeWorkspace();
    ws.pauseAgent(agent.id, Date.now() + 60_000);
    expect(ws.deliver("from the lead", LEAD, "lead prompt")).toBe("queued");
    await tick();
    expect(session.sent).toEqual([]);
    await ws.sendMessage("mine");
    expect(session.sent).toEqual(["mine"]);
    ws.dispose();
  });

  it("keeps a spacing hold through a restart and moves on at its end", async () => {
    const { ws, agent, host } = makeWorkspace();
    const end = Date.now() + 40;
    ws.pauseAgent(agent.id, end);
    ws.deliver("from the lead", LEAD, "lead prompt");
    const state = JSON.parse(JSON.stringify(ws.getState())) as WorkspaceState;
    ws.dispose();
    expect(state.agents[0].hold).toEqual({ until: end, kind: "spacing" });

    const back = Workspace.fromState(
      state,
      (() => {
        const r = new HostRegistry();
        r.register(host);
        return r;
      })(),
    );
    back.dequeueNext(agent.id);
    await tick();
    expect(host.lastSession!.sent).toEqual([]);
    await until(() => host.lastSession!.sent.length === 1, "the hold's end");
    expect(host.lastSession!.sent).toEqual(["lead prompt"]);
    back.dispose();
  });

  it("holds the user's message too while a restart's start slot holds the agent", async () => {
    const { ws, agent, session } = makeWorkspace();
    ws.pauseAgent(agent.id, Date.now() + 40, false, "start");
    await ws.sendMessage("mine");
    expect(session.sent).toEqual([]);
    expect(ws.messages.at(-1)?.status).toBe("queued");
    await until(() => session.sent.length === 1, "the slot's end");
    expect(session.sent).toEqual(["mine"]);
    ws.dispose();
  });

  it("starts nothing once the server stops it for a restart", async () => {
    const { ws, session } = makeWorkspace();
    await ws.sendMessage("go");
    ws.abortAll("restart");
    await tick();
    expect(session.sent).toEqual(["go"]);
    ws.dispose();
  });
});

describe("ends of commands", () => {
  it("reach an idle agent as a turn of their own, after what it was sent, and together", async () => {
    const { ws, agent, session } = makeWorkspace();
    await ws.sendMessage("go");
    ws.notifyTask(agent.id, "t1", "[Command t1 ended] exit 0");
    ws.deliver("from the lead", LEAD, "lead prompt");
    ws.notifyTask(agent.id, "t2", "[Command t2 ended] exit 1");
    await end(session);
    expect(session.sent.at(-1)).toBe("lead prompt");
    await end(session);
    expect(session.sent.at(-1)).toBe("[Command t1 ended] exit 0\n\n[Command t2 ended] exit 1");
    const ends = ws.messages.filter((m) => m.from?.role === "task");
    expect(ends.map((m) => m.status)).toEqual(["done", "done"]);
    ws.dispose();
  });

  it("wait for a start slot when they would start an idle agent", async () => {
    const host = new FakeHost();
    const registry = new HostRegistry();
    registry.register(host);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
      startSlot: () => 30,
    });
    ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    const session = host.lastSession!;
    session.emit("taskEnd", "t1", "[Command t1 was cut off]");
    await tick();
    expect(session.sent).toEqual([]);
    await until(() => session.sent.length === 1, "the slot's end");
    expect(session.sent).toEqual(["[Command t1 was cut off]"]);
    expect(ws.messages.at(-2)?.from).toMatchObject({ role: "task", name: "t1" });
    ws.dispose();
  });

  it("wait while the workspace is archived, and go once it is back", async () => {
    const { ws, agent, session } = makeWorkspace();
    ws.archivedAt = Date.now();
    session.emit("taskEnd", "t1", "[Command t1 ended] exit 0");
    await tick();
    expect(session.sent).toEqual([]);
    ws.archivedAt = null;
    ws.dequeueNext(agent.id);
    expect(session.sent).toEqual(["[Command t1 ended] exit 0"]);
    ws.dispose();
  });

  it("go into a running turn that takes one", async () => {
    const { ws, agent, session } = makeWorkspace();
    const steered: string[] = [];
    Object.assign(session, {
      steer: (text: string) => {
        steered.push(text);
        return Promise.resolve(true);
      },
    });
    await ws.sendMessage("go");
    ws.notifyTask(agent.id, "t1", "[Command t1 ended] exit 0");
    await tick();
    expect(steered).toEqual(["[Command t1 ended] exit 0"]);
    expect(session.sent).toEqual(["go"]);
    ws.dispose();
  });
});
