import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { z } from "zod";
import { HostServer } from "../../src/host/server";
import { WorkerHost } from "../../src/session/remote";
import { HostRegistry } from "../../src/session/host";
import { CARRY_ON, Workspace, type WorkspaceState } from "../../src/workspace/workspace";
import { FakeHost, FakeSession } from "./fakes";

const dirs: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

// Session processes in this one: each agent's its own HostServer on its own
// socket, its sessions fakes. `build` is the version a new one runs.
// `toolWaitMs`: how long a tool call waits for a server; long, but for the
// test of giving up (a short one would fail calls meant to outlive a
// restart on a slow machine).
function processes(toolWaitMs = 60_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-workers-"));
  dirs.push(dir);
  const procs = new Map<string, { server: HostServer; version: string; spawned: number }>();
  const sessions = new Map<string, FakeSession>();
  let spawned = 0;
  const env = { build: "v1", tasks: 0, dead: false };
  const spawn = (agentId: string, sock: string) => {
    // A build that does not start: nothing ever listens.
    if (env.dead) return;
    const fake = new FakeHost() as FakeHost & { runningTasks?: () => number };
    fake.runningTasks = () => env.tasks;
    const keep = (s: FakeSession) => (sessions.set(agentId, s), s);
    const create = fake.createSession.bind(fake);
    const restore = fake.restoreSession.bind(fake);
    fake.createSession = (id, config) => keep(create(id, config) as FakeSession);
    fake.restoreSession = (id, state) => keep(restore(id, state) as FakeSession);
    const version = env.build;
    const server: HostServer = new HostServer(fake, {
      version,
      toolWaitMs,
      onEmpty: () => {
        server.close();
        fs.rmSync(sock, { force: true });
      },
    });
    procs.set(agentId, { server, version, spawned: ++spawned });
    void server.listen(sock);
    cleanups.push(() => server.close());
  };
  // A process that dies: its socket closes, its session with it.
  const crash = (agentId: string) => procs.get(agentId)!.server.close();
  return { dir, spawn, procs, sessions, env, crash };
}

async function server(p: ReturnType<typeof processes>) {
  const host = await WorkerHost.discover({
    id: "local",
    label: "Local",
    dir: p.dir,
    spawn: p.spawn,
    version: () => p.env.build,
    startMs: 500,
  });
  const registry = new HostRegistry();
  registry.register(host);
  cleanups.push(() => host.close());
  return { host, registry };
}

const callbacks = { onNewMessage: () => {}, onStreamEvent: () => {}, onMessageDone: () => {} };
const echo = (who: string) => ({
  instructions: "Use echo.",
  tools: [
    {
      name: "echo",
      description: "Echoes",
      shape: { x: z.string() },
      handler: (a: Record<string, unknown>) => Promise.resolve(`${who} got ${String(a.x)}`),
    },
  ],
});
const end = (s: FakeSession) => {
  s.isRunning = false;
  s.emit("event", { kind: "result", content: "" });
};

describe("each session in a process of its own", () => {
  it("sends, says and runs the panel's tools across its socket", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    ws.setPanelTools(echo("server"));
    host.ready();
    await ws.sendMessage("go");
    await until(() => p.sessions.get(agent.id)?.sent.length === 1, "the send");
    const s = p.sessions.get(agent.id)!;
    expect(await s.panelTools!.tools[0].handler({ x: "1" })).toBe("server got 1");
    s.emit("event", { kind: "text_delta", content: "hello" });
    await until(() => ws.messages.some((m) => m.content === "hello"), "the reply");
    end(s);
    await until(() => ws.messages.at(-1)?.status === "done", "the turn's end");
    ws.dispose();
  });

  it("go on while the server restarts: the turn, what it said meanwhile, a tool call that waited", async () => {
    const p = processes();
    const first = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", first.registry, callbacks);
    const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    ws.setPanelTools(echo("first"));
    first.host.ready();
    await ws.sendMessage("long job");
    await until(() => p.sessions.get(agent.id)?.sent.length === 1, "the send");
    const s = p.sessions.get(agent.id)!;
    s.emit("event", { kind: "text_delta", content: "step 1. " });
    await until(() => ws.messages.at(-1)?.content === "step 1. ", "the first words");
    ws.freeze();
    const saved = JSON.parse(JSON.stringify(ws.getState())) as WorkspaceState;
    for (const a of ws.agents.values()) a.session.acked?.();
    await new Promise((r) => setTimeout(r, 20));
    first.host.close();
    await new Promise((r) => setTimeout(r, 20));

    s.emit("event", { kind: "text_delta", content: "step 2. " });
    const asked = s.panelTools!.tools[0].handler({ x: "2" });

    const second = await server(p);
    expect([...second.host.liveAgents]).toEqual([agent.id]);
    const back = Workspace.fromState(saved, second.registry, callbacks);
    back.setPanelTools(echo("second"));
    second.host.ready();
    expect(await asked).toBe("second got 2");
    await until(
      () => back.messages.at(-1)?.content === "step 1. step 2. ",
      "what it said meanwhile",
    );
    expect(back.agents.get(agent.id)!.cut).toBe(false);
    // Events leave the session's state out when it did not change: the
    // server keeps the whole of it.
    expect(back.agents.get(agent.id)!.session.getState().config.model).toBe("claude-fable-5");
    end(s);
    await until(() => back.messages.at(-1)?.status === "done", "the turn's end");
    expect(s.sent).toEqual(["long job"]);
    expect(p.procs.get(agent.id)!.spawned).toBe(1);
    back.dispose();
  });

  it("cuts off only the agent whose process crashed, and carries it on in a new one", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    const a = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    const b = ws.addAgent("B", "claude-fable-5", "b", "#888", { backend: "claude" });
    host.ready();
    await ws.sendMessage("work", a.id);
    await ws.sendMessage("work", b.id);
    await until(
      () => p.sessions.get(a.id)?.sent.length === 1 && p.sessions.get(b.id)?.sent.length === 1,
      "both turns",
    );
    const sb = p.sessions.get(b.id)!;
    const firstA = p.procs.get(a.id)!.spawned;

    p.crash(a.id);
    await until(() => p.procs.get(a.id)!.spawned !== firstA, "a new process for A");
    await until(() => p.sessions.get(a.id)!.sent.length === 1, "A told to carry on");
    expect(p.sessions.get(a.id)!.sent).toEqual([`[From the panel] ${CARRY_ON}`]);
    expect(ws.messages.some((m) => m.content.includes("session process ended"))).toBe(true);
    expect(ws.messages.some((m) => m.content.includes("carry on in a new process"))).toBe(true);

    // B never noticed.
    sb.emit("event", { kind: "text_delta", content: "B goes on" });
    await until(() => ws.messages.some((m) => m.content === "B goes on"), "B's words");
    expect(sb.sent).toEqual(["work"]);
    expect(p.procs.get(b.id)!.spawned).toBeLessThan(p.procs.get(a.id)!.spawned);
    ws.dispose();
  });

  it("moves an idle session to a newer build, and a running one only once it is idle", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    const a = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    host.ready();
    await ws.sendMessage("first");
    await until(() => p.sessions.get(a.id)?.sent.length === 1, "the send");
    const old = p.sessions.get(a.id)!;
    p.env.build = "v2";
    old.emit("event", { kind: "text_delta", content: "still on v1" });
    await until(() => ws.messages.some((m) => m.content === "still on v1"), "words");
    expect(p.procs.get(a.id)!.version).toBe("v1");

    end(old);
    await until(() => ws.messages.at(-1)?.status === "done", "the turn's end");
    // Idle now: its process goes; the next message starts the session again
    // on v2, as it was.
    await ws.sendMessage("second");
    await until(() => p.procs.get(a.id)!.version === "v2", "a v2 process");
    await until(() => p.sessions.get(a.id)!.sent.length === 1, "the send on v2");
    expect(p.sessions.get(a.id)!.sent).toEqual(["second"]);
    expect(old.sent).toEqual(["first"]);
    // What the new process says reaches the server: its events count anew.
    p.sessions.get(a.id)!.emit("event", { kind: "text_delta", content: "from v2" });
    await until(() => ws.messages.at(-1)?.content === "from v2", "the v2 reply");
    ws.dispose();
  });

  it("starts no process for a restored agent until it is needed, and gives a new one its tools", async () => {
    const p = processes();
    const first = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", first.registry, callbacks);
    const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    first.host.ready();
    // A new agent holds no process until it is written to.
    await new Promise((r) => setTimeout(r, 50));
    expect(p.procs.has(agent.id)).toBe(false);
    await ws.sendMessage("first");
    await until(() => p.procs.has(agent.id), "its process");
    end(p.sessions.get(agent.id)!);
    const saved = JSON.parse(JSON.stringify(ws.getState())) as WorkspaceState;
    ws.dispose();
    p.procs.get(agent.id)!.server.close();
    first.host.close();
    await new Promise((r) => setTimeout(r, 20));

    const second = await server(p);
    const spawned = p.procs.get(agent.id)!.spawned;
    const back = Workspace.fromState(saved, second.registry, callbacks);
    back.setPanelTools(echo("second"));
    second.host.ready();
    await new Promise((r) => setTimeout(r, 50));
    expect(p.procs.get(agent.id)!.spawned).toBe(spawned);

    await back.sendMessage("now");
    await until(() => p.sessions.get(agent.id)?.sent.length === 1, "the send in a new process");
    expect(p.procs.get(agent.id)!.spawned).toBeGreaterThan(spawned);
    expect(p.sessions.get(agent.id)!.panelTools?.tools.map((t) => t.name)).toEqual(["echo"]);
    p.sessions.get(agent.id)!.emit("event", { kind: "text_delta", content: "back" });
    await until(() => back.messages.at(-1)?.content === "back", "the reply");
    back.dispose();
  });

  it("lets a look from outside ask a process how it is, taking nothing over", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    host.ready();
    await ws.sendMessage("go");
    await until(() => p.sessions.get(agent.id)?.sent.length === 1, "the send");
    const sock = fs.readdirSync(p.dir).find((f) => f.endsWith(".sock"))!;
    const net = await import("net");
    const answer = await new Promise<string>((resolve) => {
      const c = net.connect(path.join(p.dir, sock), () =>
        c.write(JSON.stringify({ type: "req", id: 1, method: "status" }) + "\n"),
      );
      c.on("data", (d) => {
        resolve(String(d));
        c.end();
      });
    });
    expect(answer).toContain(agent.id);
    p.sessions.get(agent.id)!.emit("event", { kind: "text_delta", content: "still mine" });
    await until(() => ws.messages.at(-1)?.content === "still mine", "the server still connected");
    ws.dispose();
  });

  it("fails only the agent whose process does not start", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    host.ready();
    p.env.dead = true;
    ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    await ws.sendMessage("go");
    await until(() => ws.messages.at(-1)?.status === "error", "the failed turn");
    p.env.dead = false;
    const b = ws.addAgent("B", "claude-fable-5", "b", "#888", { backend: "claude" });
    await ws.sendMessage("go", b.id);
    await until(() => p.sessions.get(b.id)?.sent.length === 1, "the other agent's turn");
    ws.dispose();
  });

  it("ends a process whose agent was removed while it started", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    host.ready();
    const a = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    ws.removeAgent(a.id);
    await until(() => fs.readdirSync(p.dir).every((f) => !f.endsWith(".sock")), "its process gone");
    ws.dispose();
  });

  it("starts a crashed agent's process again at once when it left commands running", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    const a = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    host.ready();
    p.env.tasks = 1;
    await ws.sendMessage("go");
    await until(() => p.sessions.get(a.id)?.sent.length === 1, "the send");
    end(p.sessions.get(a.id)!);
    await until(() => ws.messages.at(-1)?.status === "done", "idle, a command still running");
    const first = p.procs.get(a.id)!.spawned;
    p.crash(a.id);
    await until(() => p.procs.get(a.id)!.spawned !== first, "a new process, unasked");
    ws.dispose();
  });

  it("keeps one process when two hold one agent, and heeds only it", async () => {
    const p = processes();
    const first = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", first.registry, callbacks);
    const a = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    first.host.ready();
    await ws.sendMessage("go");
    await until(() => p.sessions.get(a.id)?.sent.length === 1, "the send");
    ws.freeze();
    const saved = JSON.parse(JSON.stringify(ws.getState())) as WorkspaceState;
    first.host.close();
    await new Promise((r) => setTimeout(r, 20));
    // A second process for A, idle, as a late start leaves one.
    const extra = path.join(p.dir, "extra.sock");
    const twin = new HostServer(new FakeHost(), { version: "v1" });
    await twin.listen(extra);
    cleanups.push(() => twin.close());
    const net = await import("net");
    await new Promise<void>((resolve) => {
      const c = net.connect(extra, () => {
        c.write(JSON.stringify({ type: "req", id: 1, method: "hello", protocol: 1 }) + "\n");
        c.write(
          JSON.stringify({ type: "req", id: 2, method: "create", agentId: a.id, config: {} }) +
            "\n",
        );
        setTimeout(() => (c.end(), resolve()), 50);
      });
    });
    const second = await server(p);
    expect([...second.host.liveAgents]).toEqual([a.id]);
    const back = Workspace.fromState(saved, second.registry, callbacks);
    await until(() => twin.sessionCount === 0, "the extra one let go");
    p.sessions.get(a.id)!.emit("event", { kind: "text_delta", content: "the one that ran" });
    await until(() => back.messages.at(-1)?.content === "the one that ran", "its words");
    expect(back.messages.some((m) => m.content.includes("ended unexpectedly"))).toBe(false);
    back.dispose();
  });

  it("hands each agent the commands the panel left before it ran sessions apart", async () => {
    const p = processes();
    const legacyDir = path.join(p.dir, "..", "tasks");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "tasks.json"),
      JSON.stringify([{ id: "r1-aaaa", agentId: "agent-x", workspaceId: "ws-1", command: "make" }]),
    );
    fs.writeFileSync(path.join(legacyDir, "r1-aaaa.exit"), "0\n");
    const first = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", first.registry, callbacks);
    ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    const state = JSON.parse(JSON.stringify(ws.getState())) as WorkspaceState;
    state.agents[0].id = "agent-x";
    ws.dispose();
    const mine = path.join(legacyDir, "agent-x");
    expect(JSON.parse(fs.readFileSync(path.join(mine, "tasks.json"), "utf-8"))).toHaveLength(1);
    expect(fs.existsSync(path.join(mine, "r1-aaaa.exit"))).toBe(true);
    expect(fs.existsSync(path.join(legacyDir, "tasks.json"))).toBe(false);
    const back = Workspace.fromState(state, first.registry, callbacks);
    await until(() => p.procs.has("agent-x"), "a process for it, unasked");
    back.dispose();
  });

  it("ends the process of an agent removed while it runs a turn", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    const a = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    host.ready();
    await ws.sendMessage("go");
    await until(() => p.sessions.get(a.id)?.sent.length === 1, "the turn");
    expect(p.procs.get(a.id)!.server.sessionCount).toBe(1);
    ws.removeAgent(a.id);
    await until(() => p.procs.get(a.id)!.server.sessionCount === 0, "its session gone");
    await until(() => fs.readdirSync(p.dir).every((f) => !f.endsWith(".sock")), "its process gone");
    ws.dispose();
  });

  it("hands no message into a running turn of a backend that takes none", async () => {
    const p = processes();
    const { host, registry } = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", registry, callbacks);
    const a = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    host.ready();
    await ws.sendMessage("go");
    await until(() => p.sessions.get(a.id)?.sent.length === 1, "the turn");
    p.sessions.get(a.id)!.emit("event", { kind: "text_delta", content: "x" });
    await until(() => ws.messages.at(-1)?.content === "x", "a snapshot from it");
    await ws.sendMessage("more");
    const more = ws.messages.find((m) => m.content === "more")!;
    expect(more.status).toBe("queued");
    expect(more.steering).toBeUndefined();
    ws.dispose();
  });

  it("fails a tool call that waited too long for a server, so the session comes to rest", async () => {
    const p = processes(150);
    const first = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", first.registry, callbacks);
    const a = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    ws.setPanelTools(echo("first"));
    first.host.ready();
    await ws.sendMessage("go");
    await until(() => !!p.sessions.get(a.id)?.panelTools, "the tools");
    ws.freeze();
    first.host.close();
    await new Promise((r) => setTimeout(r, 20));
    const asked = p.sessions.get(a.id)!.panelTools!.tools[0].handler({ x: "1" });
    await expect(asked).rejects.toThrow(/away for too long/);
    // Asked again with still no server: no new wait.
    await expect(p.sessions.get(a.id)!.panelTools!.tools[0].handler({ x: "2" })).rejects.toThrow(
      /panel is away/,
    );
    ws.dispose();
  });

  it("does not take a saved position from another process for this one's", async () => {
    const p = processes();
    const first = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", first.registry, callbacks);
    const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    await ws.sendMessage("go");
    await until(() => p.sessions.get(agent.id)?.sent.length === 1, "the send");
    const s = p.sessions.get(agent.id)!;
    for (const c of "abcde") s.emit("event", { kind: "text_delta", content: c });
    await until(() => ws.messages.at(-1)?.content === "abcde", "the words");
    ws.freeze();
    const saved = JSON.parse(JSON.stringify(ws.getState())) as WorkspaceState;
    first.host.close();
    await new Promise((r) => setTimeout(r, 20));
    saved.agents[0].session.hostInstance = "an-earlier-process";
    saved.agents[0].session.hostSeq = 999;
    saved.messages = saved.messages!.map((m) => (m.kind === "agent" ? { ...m, content: "" } : m));
    const second = await server(p);
    const back = Workspace.fromState(saved, second.registry, callbacks);
    await until(() => back.messages.at(-1)?.content === "abcde", "all it said in this process");
    back.dispose();
  });

  it("never runs a tool call again that a server took and did not answer", async () => {
    const p = processes();
    const first = await server(p);
    const ws = new Workspace("ws-1", "t", "p", "local", "/tmp", first.registry, callbacks);
    const agent = ws.addAgent("A", "claude-fable-5", "a", "#888", { backend: "claude" });
    let runs = 0;
    const slow = {
      instructions: "",
      tools: [
        {
          name: "start_session",
          description: "Starts one",
          shape: { task: z.string() },
          handler: () => {
            runs++;
            return new Promise<string>(() => {});
          },
        },
      ],
    };
    ws.setPanelTools(slow);
    first.host.ready();
    await ws.sendMessage("go");
    await until(() => !!p.sessions.get(agent.id)?.panelTools, "the tools");
    const asked = p.sessions.get(agent.id)!.panelTools!.tools[0].handler({ task: "x" });
    await until(() => runs === 1, "the first run");
    ws.freeze();
    const saved = JSON.parse(JSON.stringify(ws.getState())) as WorkspaceState;
    first.host.close();
    await new Promise((r) => setTimeout(r, 20));
    const second = await server(p);
    const back = Workspace.fromState(saved, second.registry, callbacks);
    back.setPanelTools(slow);
    second.host.ready();
    await expect(asked).rejects.toThrow(/may or may not have taken effect/);
    expect(runs).toBe(1);
    back.dispose();
  });
});
