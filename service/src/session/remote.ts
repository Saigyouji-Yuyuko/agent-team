import { createHash, randomBytes } from "crypto";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { spawn } from "child_process";
import { z } from "zod";
import type { SessionConfig, SessionState, UsageStats, RunState, BackgroundTask } from "./claude";
import type { Host, HostInfo, HostSessionHandle, RunScope } from "./host";
import type { PanelToolset } from "../project/tools";
import { setOfferedModels, type Backend, type ModelOption } from "../config/presets";
import {
  PROTOCOL,
  readFrames,
  writeFrame,
  type Frame,
  type HelloReply,
  type Request,
  type Snapshot,
} from "../host/protocol";

// Each agent's session runs in a process of its own (host/worker.ts): one
// that crashes takes no other agent with it, the panel's server restarts
// without touching any, and a new build takes each session over once it is
// idle. This is the server's side: a Host whose sessions are those
// processes. What a session is now comes with each of its events and
// answers (Snapshot); what the server does to one goes as a request, the
// few the workspace expects to take hold at once (a send, an abort, its
// settings) also mirrored here at once.

type Res = Frame & { type: "res" };
type AgentRequest = Extract<Request, { agentId: string }>;

// What a session needs of whoever carries its requests.
interface SessionPort {
  request(r: AgentRequest): Promise<Res>;
  toolsSet(agentId: string): void;
  instanceOf(agentId: string): string;
}

const GONE = "the session's process is gone";
// An idle session's process goes after this long; its next request starts
// one again (resumed, as after a restart).
const IDLE_MS = 30 * 60_000;
// What needs no process: kept here, and part of the state a new one is
// started with.
const KEPT_CALLS = new Set([
  "setEffort",
  "setFastMode",
  "setModel",
  "setGoal",
  "setProviderEnv",
  "cancelWake",
  "simulateRateLimit",
  "abort",
]);

// One connection to one session process.
class Link {
  private sock: net.Socket | null = null;
  private nextId = 0;
  private waiting = new Map<number, (f: Res) => void>();
  instance = "";
  version = "";
  // Asked to go (a newer build): its close is no crash.
  retiring = false;
  closed = false;
  onFrame: (f: Frame) => void = () => {};
  onClose: () => void = () => {};

  constructor(readonly socketPath: string) {}

  // Tries until the process listens (it was just started) or `ms` pass.
  async open(ms: number): Promise<HelloReply> {
    const until = Date.now() + ms;
    for (;;) {
      try {
        await this.connect();
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const hello = await this.ask<HelloReply>({ method: "hello", protocol: PROTOCOL }, 15_000);
    if (hello.protocol !== PROTOCOL) {
      this.close();
      throw new Error(`it speaks protocol ${hello.protocol}, this server ${PROTOCOL}`);
    }
    this.instance = hello.instance;
    this.version = hello.version;
    return hello;
  }

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.socketPath);
      sock.once("error", reject);
      sock.once("connect", () => {
        sock.off("error", reject);
        sock.on("error", () => {});
        this.sock = sock;
        sock.on("close", () => {
          this.closed = true;
          for (const done of this.waiting.values())
            done({ type: "res", id: -1, ok: false, error: GONE });
          this.waiting.clear();
          this.onClose();
        });
        readFrames(sock, (f) => {
          if (f.type === "res") {
            const done = this.waiting.get(f.id);
            this.waiting.delete(f.id);
            done?.(f);
          } else this.onFrame(f);
        });
        resolve();
      });
    });
  }

  request(r: Request): Promise<Res> {
    const id = ++this.nextId;
    return new Promise((resolve) => {
      if (!this.sock || this.closed) {
        resolve({ type: "res", id, ok: false, error: GONE });
        return;
      }
      this.waiting.set(id, resolve);
      writeFrame(this.sock, { type: "req", id, ...r });
    });
  }

  async ask<T>(r: Request, ms?: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const res = await Promise.race([
      this.request(r),
      ...(ms
        ? [
            new Promise<Res>((resolve) => {
              timer = setTimeout(
                () => resolve({ type: "res", id: -1, ok: false, error: "no answer" }),
                ms,
              );
            }),
          ]
        : []),
    ]);
    clearTimeout(timer);
    if (!res.ok) throw new Error(res.error);
    return res.value as T;
  }

  send(f: Frame): void {
    if (this.sock && !this.closed) writeFrame(this.sock, f);
  }

  close(): void {
    this.sock?.end();
  }
}

// How a session process is started: the real one runs dist/worker.js; a
// test starts one in its own process.
export type Spawner = (agentId: string, socketPath: string) => void;

export interface WorkerHostOptions {
  id: string;
  label: string;
  // Where the processes listen, one socket each.
  dir: string;
  spawn?: Spawner;
  // The build a process should run; one on another takes its session up
  // again once idle. Empty: never.
  version?: () => string;
  // How long a new process has to listen (20 s).
  startMs?: number;
}

export class WorkerHost implements Host, SessionPort {
  readonly type = "local" as const;
  readonly connected = true;
  readonly id: string;
  readonly label: string;
  private links = new Map<string, Link>();
  // Processes being started, for the requests that wait for them.
  private starting = new Map<string, Promise<Link>>();
  private sessions = new Map<string, RemoteSession>();
  // What still ran when this server started.
  private live = new Map<string, { seq: number; snap: Snapshot; link: Link }>();
  private toolQueue: Array<Frame & { type: "tool" }> = [];
  private isReady = false;
  private executables: Record<string, string> | null = null;
  // Each agent's tools as last set: a new process gets them too.
  private tools = new Map<string, AgentRequest>();
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private opts: WorkerHostOptions) {
    this.id = opts.id;
    this.label = opts.label;
    fs.mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  }

  // The processes still running from before this server: each says which
  // session it holds; one that holds none goes.
  static async discover(opts: WorkerHostOptions): Promise<WorkerHost> {
    const host = new WorkerHost(opts);
    host.adoptLegacyTasks();
    const socks = fs.readdirSync(opts.dir).filter((f) => f.endsWith(".sock"));
    await Promise.all(
      socks.map(async (f) => {
        const link = new Link(path.join(opts.dir, f));
        let hello: HelloReply;
        try {
          hello = await link.open(0);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          // Nothing listens there any more; one that answers late or speaks
          // another protocol still runs: its socket stays, and it is said.
          if (code === "ENOENT" || code === "ECONNREFUSED") {
            fs.rmSync(link.socketPath, { force: true });
          } else {
            console.error(
              `[workers] ${f}: ${e instanceof Error ? e.message : String(e)}; left as it is`,
            );
          }
          link.close();
          return;
        }
        const s = hello.sessions[0];
        if (!s) {
          void link.request({ method: "retire" });
          return;
        }
        // Two processes for one agent (a start that came late): the one
        // running a turn stays, the other goes.
        const had = host.live.get(s.agentId);
        if (had) {
          const keepNew = s.snap.isRunning && !had.snap.isRunning;
          const drop = keepNew ? had.link : link;
          drop.retiring = true;
          void drop.request({ method: "destroy", agentId: s.agentId });
          if (!keepNew) return;
        }
        host.wire(s.agentId, link);
        host.live.set(s.agentId, { seq: s.seq, snap: s.snap, link });
      }),
    );
    return host;
  }

  // Commands left running by the panel before it ran sessions apart (one
  // list for all): each agent's go to its worker's own list, and the agent
  // gets a process as it is restored, which tells what became of them.
  private reviveOnRestore = new Set<string>();

  private adoptLegacyTasks(): void {
    const legacyDir = path.join(this.opts.dir, "..", "tasks");
    const legacy = path.join(legacyDir, "tasks.json");
    let records: Array<{ id: string; agentId: string }>;
    try {
      records = JSON.parse(fs.readFileSync(legacy, "utf-8")) as typeof records;
    } catch {
      return;
    }
    for (const r of records) {
      const dir = tasksDirOf(this.opts.dir, r.agentId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const index = path.join(dir, "tasks.json");
      let mine: unknown[] = [];
      try {
        mine = JSON.parse(fs.readFileSync(index, "utf-8")) as unknown[];
      } catch {
        // none yet
      }
      fs.writeFileSync(index, JSON.stringify([...mine, r]), { mode: 0o600 });
      const exit = path.join(legacyDir, `${r.id}.exit`);
      if (fs.existsSync(exit)) fs.renameSync(exit, path.join(dir, `${r.id}.exit`));
      this.reviveOnRestore.add(r.agentId);
    }
    fs.rmSync(legacy, { force: true });
  }

  getInfo(): HostInfo {
    return { id: this.id, label: this.label, type: this.type, connected: this.connected };
  }

  get liveAgents(): ReadonlySet<string> {
    return new Set(this.live.keys());
  }

  instanceOf(agentId: string): string {
    return this.links.get(agentId)?.instance ?? "";
  }

  // One of its own for each process: one going away removes no other's.
  // A socket path is short (108 bytes): the agent's id goes by its hash;
  // which agent a socket is for, its hello says.
  private socketOf(agentId: string): string {
    return path.join(this.opts.dir, `${hashOf(agentId)}-${randomBytes(3).toString("hex")}.sock`);
  }

  private wire(agentId: string, link: Link): void {
    this.links.set(agentId, link);
    // Only the agent's process of now speaks for it.
    link.onFrame = (f) => {
      if (this.links.get(agentId) === link) this.frame(agentId, f);
    };
    link.onClose = () => {
      if (this.links.get(agentId) !== link) return;
      this.links.delete(agentId);
      if (link.retiring) return;
      const s = this.sessions.get(agentId);
      if (!s) return;
      console.error(`[workers] ${agentId}: its process ended unasked`);
      // Commands it left running end in a new process, which tells of them.
      const tasks = s.tasksRunning;
      s.lost();
      if (tasks > 0) this.revive(agentId);
    };
    if (this.isReady) void link.request({ method: "ready" });
    if (this.executables) {
      void link.request({ method: "setExecutables", choices: this.executables });
    }
  }

  // The agent's process, started when it has none: a session it held comes
  // back first (a crash, a newer build), then what was asked.
  private linkFor(agentId: string, r: AgentRequest): Promise<Link> | Link | null {
    // One being started takes what comes meanwhile once it has its session
    // and tools, a destroy too.
    let starting = this.starting.get(agentId);
    if (starting) return starting;
    const link = this.links.get(agentId);
    if (link && !link.closed && !link.retiring) return link;
    if (r.method === "destroy" || r.method === "ack") return null;
    starting = this.start(agentId, r.method === "create" || r.method === "restore");
    this.starting.set(agentId, starting);
    // A start that fails fails its requests, and nothing else.
    starting.then(
      () => this.starting.delete(agentId),
      () => this.starting.delete(agentId),
    );
    return starting;
  }

  // A process for the session now, nothing asked of it: it tells what
  // became of the commands the last one left.
  private revive(agentId: string): void {
    void Promise.resolve(this.linkFor(agentId, { method: "attach", agentId, after: 0 })).catch(
      (e: unknown) => console.error(`[workers] ${agentId}: not started again: ${String(e)}`),
    );
  }

  private async start(agentId: string, fresh: boolean): Promise<Link> {
    const sock = this.socketOf(agentId);
    console.log(`[workers] ${agentId}: starting a process (${fresh ? "new session" : "restored"})`);
    (this.opts.spawn ?? defaultSpawner(this.opts.dir))(agentId, sock);
    const link = new Link(sock);
    await link.open(this.opts.startMs ?? 20_000);
    this.wire(agentId, link);
    const s = this.sessions.get(agentId);
    // A new process counts its events from the start.
    s?.rebase();
    if (s && !fresh) {
      const res = await link.request({ method: "restore", agentId, state: s.getState() });
      if (!res.ok) {
        link.retiring = true;
        void link.request({ method: "retire" });
        throw new Error(`the session could not be restored: ${res.error}`);
      }
      s.track(Promise.resolve(res));
    }
    const tools = this.tools.get(agentId);
    if (tools && !fresh) await link.request(tools);
    this.retireWhenIdle(agentId);
    return link;
  }

  async request(r: AgentRequest): Promise<Res> {
    if (r.method === "tools") this.tools.set(r.agentId, r);
    // Numbered by the process before: nothing for the one being started.
    if (r.method === "ack" && this.starting.has(r.agentId))
      return { type: "res", id: -1, ok: true };
    // No process, and none needed for it: the state a new one starts with
    // holds it.
    const link = this.links.get(r.agentId);
    if ((!link || link.closed || link.retiring) && !this.starting.has(r.agentId)) {
      if (
        r.method === "tools" ||
        r.method === "set" ||
        r.method === "ack" ||
        r.method === "restore"
      ) {
        return { type: "res", id: -1, ok: true };
      }
      if (r.method === "call" && KEPT_CALLS.has(r.name)) return { type: "res", id: -1, ok: true };
      if (r.method === "call" && (r.name === "interrupt" || r.name === "steer")) {
        return { type: "res", id: -1, ok: true, value: false };
      }
    }
    let got: Link | null;
    try {
      got = await this.linkFor(r.agentId, r);
    } catch (e) {
      return { type: "res", id: -1, ok: false, error: `no process for the session: ${String(e)}` };
    }
    if (!got) return { type: "res", id: -1, ok: true };
    return got.request(r);
  }

  private frame(agentId: string, f: Frame): void {
    if (f.type === "event") {
      this.sessions.get(f.agentId)?.apply(f);
      this.retireIfStale(agentId);
      this.retireWhenIdle(agentId);
    } else if (f.type === "tool") {
      this.tool(f);
    } else if (f.type === "models") {
      setOfferedModels(f.backend as Backend, f.models as ModelOption[]);
    }
  }

  // A process on another build than the current one, its session idle and
  // nothing of it running: it goes, and the next request starts the session
  // again on the new build (resumed, as after a restart).
  private retireIfStale(agentId: string): void {
    const link = this.links.get(agentId);
    const s = this.sessions.get(agentId);
    const want = this.opts.version?.() ?? "";
    if (!link || !s || !want || link.retiring || link.version === want) return;
    if (!s.idle) return;
    console.log(`[workers] ${agentId}: idle on an older build; its process goes`);
    link.retiring = true;
    void link.request({ method: "retire" });
  }

  // Idle for IDLE_MS, its process goes: many agents, few processes.
  private retireWhenIdle(agentId: string): void {
    clearTimeout(this.idleTimers.get(agentId));
    this.idleTimers.delete(agentId);
    if (!this.sessions.get(agentId)?.idle) return;
    const timer = setTimeout(() => {
      this.idleTimers.delete(agentId);
      const link = this.links.get(agentId);
      if (!link || link.retiring || !this.sessions.get(agentId)?.idle) return;
      link.retiring = true;
      void link.request({ method: "retire" });
    }, IDLE_MS);
    timer.unref();
    this.idleTimers.set(agentId, timer);
  }

  private tool(f: Frame & { type: "tool" }): void {
    const s = this.sessions.get(f.agentId);
    if (!s?.tools) {
      this.toolQueue.push(f);
      return;
    }
    const link = this.links.get(f.agentId);
    void s.runTool(f.tool, f.args).then(
      (value) => link?.send({ type: "toolResult", callId: f.callId, ok: true, value }),
      (e: unknown) =>
        link?.send({
          type: "toolResult",
          callId: f.callId,
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        }),
    );
  }

  toolsSet(agentId: string): void {
    const now = this.toolQueue.filter((f) => f.agentId === agentId);
    this.toolQueue = this.toolQueue.filter((f) => f.agentId !== agentId);
    for (const f of now) this.tool(f);
  }

  // No process yet: one starts with the first request that needs it, the
  // session restored there from this state (no session id: a new one). A
  // project's lead, idle until it is written to, holds none.
  createSession(agentId: string, config: SessionConfig): HostSessionHandle {
    const s = new RemoteSession(this, agentId, initialSnap(config), false, 0);
    this.sessions.set(agentId, s);
    return s;
  }

  restoreSession(agentId: string, state: SessionState): HostSessionHandle {
    const live = this.live.get(agentId);
    this.live.delete(agentId);
    // Numbers saved under another process say nothing of this one's: all
    // it said since it took the session up comes.
    const after = live && state.hostInstance === live.link.instance ? (state.hostSeq ?? 0) : 0;
    const snap: FullSnapshot = live
      ? { ...live.snap, state: { ...(live.snap.state ?? state), config: { ...state.config } } }
      : initialSnap(state.config, state);
    const s = new RemoteSession(this, agentId, snap, !!live, after);
    this.sessions.set(agentId, s);
    if (live) {
      // What it said since the state was saved comes again, then the rest;
      // the env as this server has it, for its next query.
      void this.request({ method: "attach", agentId, after }).then((res) => {
        if (!res.ok) return console.error(`[workers] ${agentId}: ${res.error}`);
        s.track(Promise.resolve(res));
        if ((res.value as { gap?: boolean } | undefined)?.gap) {
          s.emit("event", {
            kind: "notice",
            content:
              "Part of what the agent said while the panel was down is lost (too long a wait).",
          });
        }
        this.retireIfStale(agentId);
        this.retireWhenIdle(agentId);
      });
      if (state.config.providerEnv) s.setProviderEnv(state.config.providerEnv);
    }
    // Not live: its process starts with its first request that needs one,
    // or now when it has commands to tell of.
    if (!live && this.reviveOnRestore.delete(agentId)) setImmediate(() => this.revive(agentId));
    return s;
  }

  // The agent is gone: its process, its commands, their files and its log.
  destroySession(agentId: string): void {
    this.sessions.delete(agentId);
    this.tools.delete(agentId);
    clearTimeout(this.idleTimers.get(agentId));
    // Straight to its process (one being started: once it is up), before
    // the link is let go: a retiring link takes no requests.
    const destroy: Request = { method: "destroy", agentId };
    const link = this.links.get(agentId);
    const starting = this.starting.get(agentId);
    console.log(
      `[workers] ${agentId}: removed; its process ${link ? (link.retiring ? "is going already" : "is told to end") : starting ? "ends once started" : "was not running"}`,
    );
    const done =
      link && !link.closed && !link.retiring
        ? link.request(destroy)
        : starting
          ? starting.then(
              (l) => l.request(destroy),
              () => undefined,
            )
          : Promise.resolve();
    if (link) link.retiring = true;
    void done.then(() => {
      this.links.get(agentId)?.close();
      const log = logOf(this.opts.dir, agentId);
      for (const f of [log, `${log}.1`]) fs.rmSync(f, { force: true });
      fs.rmSync(tasksDirOf(this.opts.dir, agentId), { recursive: true, force: true });
    });
  }

  // Processes still holding a session no workspace took up (deleted while
  // no server was there, unreadable): they go.
  // One still running a turn is let be (its workspace may only have failed
  // to load this time): this server lets it go, and with no server for a
  // day and nothing running, it ends by itself.
  reapUnclaimed(): void {
    for (const [agentId, { link, snap }] of this.live) {
      link.retiring = true;
      this.links.delete(agentId);
      if (snap.isRunning || snap.tasksRunning) {
        console.log(`[workers] ${agentId}: no workspace has it; left to finish, not watched`);
        link.close();
        continue;
      }
      console.log(`[workers] ${agentId}: no workspace has it; its process goes`);
      void link.request({ method: "destroy", agentId });
    }
    this.live.clear();
  }

  // The server is set up: tool calls that waited for one come.
  ready(): void {
    this.isReady = true;
    for (const link of this.links.values()) void link.request({ method: "ready" });
  }

  setExecutables(choices: Record<string, string>): void {
    this.executables = choices;
    for (const link of this.links.values())
      void link.request({ method: "setExecutables", choices });
  }

  stopTasks(workspaceId: string): void {
    for (const link of this.links.values()) void link.request({ method: "stopTasks", workspaceId });
  }

  // The server goes; the processes stay for the next one.
  close(): void {
    for (const t of this.idleTimers.values()) clearTimeout(t);
    for (const link of this.links.values()) {
      link.retiring = true;
      link.close();
    }
  }
}

// dist/worker.js beside this bundle, in a session of its own (setsid): a
// restart of the server's service leaves it be (KillMode=process).
function defaultSpawner(dir: string): Spawner {
  return (agentId, socketPath) => {
    const file = logOf(dir, agentId);
    // One older log kept: a session that runs for months writes no more.
    try {
      if (fs.statSync(file).size > LOG_ROTATE_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      // none yet
    }
    const log = fs.openSync(file, "a", 0o600);
    const child = spawn(process.execPath, [path.join(__dirname, "worker.js")], {
      detached: true,
      stdio: ["ignore", log, log],
      env: {
        ...process.env,
        AGENT_TEAM_WORKER_AGENT: agentId,
        AGENT_TEAM_WORKER_SOCKET: socketPath,
      },
    });
    fs.closeSync(log);
    child.unref();
  };
}

const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

function hashOf(agentId: string): string {
  return createHash("sha1").update(agentId).digest("hex").slice(0, 12);
}

function logOf(dir: string, agentId: string): string {
  return path.join(dir, `${hashOf(agentId)}.log`);
}

// Where the worker of an agent keeps its commands (host/worker.ts).
export function tasksDirOf(workersDir: string, agentId: string): string {
  return path.join(workersDir, "..", "tasks", agentId.replace(/[^\w.-]/g, "_"));
}

// The build of dist/worker.js as it is now, by its content.
export function workerVersion(file: string): () => string {
  let seen = { mtime: 0, hash: "" };
  return () => {
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (mtime !== seen.mtime) {
        seen = { mtime, hash: createHash("sha1").update(fs.readFileSync(file)).digest("hex") };
      }
      return seen.hash;
    } catch {
      return "";
    }
  };
}

// A snapshot as the server keeps it: always with the session's state.
type FullSnapshot = Snapshot & { state: SessionState };

function initialSnap(config: SessionConfig, state?: SessionState): FullSnapshot {
  const usage: UsageStats = state?.usage ?? {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    turns: 0,
    duration_ms: 0,
  };
  return {
    sessionId: state?.sessionId ?? null,
    usage,
    state: { sessionId: state?.sessionId ?? null, config, usage },
    isRunning: false,
  };
}

export class RemoteSession extends EventEmitter implements HostSessionHandle {
  private snap: FullSnapshot;
  // The last of its events applied here; saved with its state.
  private seq = 0;
  private wakeTaken: string | null = null;
  // Sends the host has not yet said are under way.
  private sending = 0;
  // The env its CLI runs with: the core's, never in a snapshot.
  private providerEnv: Record<string, string> | undefined;
  tools: PanelToolset | null = null;

  constructor(
    private host: SessionPort,
    readonly agentId: string,
    snap: FullSnapshot,
    readonly live: boolean,
    seq: number,
  ) {
    super();
    this.snap = snap;
    this.providerEnv = snap.state.config.providerEnv;
    this.seq = seq;
  }

  // An answer's snapshot is newer than what came before it.
  track(p: Promise<Frame & { type: "res" }>): void {
    void p.then((res) => {
      if (res.ok && res.snap) this.take(res.snap);
      else if (!res.ok) console.error(`[host] ${this.agentId}: ${res.error}`);
    });
  }

  // An event said before a send was under way still says "not running".
  // One that leaves the state out keeps the one before.
  private take(given: Snapshot): void {
    const snap: FullSnapshot = { ...given, state: given.state ?? this.snap.state };
    if (this.sending > 0) snap.isRunning = true;
    this.snap = snap;
  }

  apply(f: Frame & { type: "event" }): void {
    if (f.seq <= this.seq) return;
    this.seq = f.seq;
    this.take(f.snap);
    this.emit(f.name, ...f.args);
  }

  get sessionId(): string | null {
    return this.snap.sessionId;
  }
  set sessionId(v: string | null) {
    this.snap.sessionId = v;
    this.snap.state.sessionId = v;
    this.track(
      this.host.request({ method: "set", agentId: this.agentId, field: "sessionId", value: v }),
    );
  }
  get usage(): UsageStats {
    return this.snap.usage;
  }
  set usage(v: UsageStats) {
    this.snap.usage = v;
    this.track(
      this.host.request({ method: "set", agentId: this.agentId, field: "usage", value: v }),
    );
  }
  get isRunning(): boolean {
    return this.snap.isRunning;
  }

  get tasksRunning(): number {
    return this.snap.tasksRunning ?? 0;
  }

  // Nothing of it runs or waits in its process: it can move to another.
  get idle(): boolean {
    const sn = this.snap;
    return (
      !sn.isRunning &&
      this.sending === 0 &&
      (!sn.runState || sn.runState === "idle") &&
      !sn.backgroundTaskList?.length &&
      !sn.wake &&
      !sn.wakeDue &&
      !sn.tasksRunning
    );
  }
  get runState(): RunState | undefined {
    return this.snap.runState as RunState | undefined;
  }
  get effectiveEffort(): string | null | undefined {
    return this.snap.effectiveEffort;
  }
  get backgroundTaskList(): BackgroundTask[] | undefined {
    return this.snap.backgroundTaskList as BackgroundTask[] | undefined;
  }
  get nextTurnOptions() {
    return this.snap.nextTurnOptions;
  }
  get optionsPending(): boolean | undefined {
    return this.snap.optionsPending;
  }
  // Only for a backend that takes a message into a running turn (Codex).
  get canSteer(): boolean | undefined {
    return this.snap.steers === false ? false : this.snap.canSteer;
  }
  get interruptPending(): boolean | undefined {
    return this.snap.interruptPending;
  }
  get wake() {
    return this.snap.wake;
  }
  get wakeDue(): boolean | undefined {
    return this.snap.wakeDue && !!this.snap.wakeOffer;
  }

  getState(): SessionState {
    return {
      ...this.snap.state,
      sessionId: this.snap.sessionId,
      usage: this.snap.usage,
      config: { ...this.snap.state.config, providerEnv: this.providerEnv },
      hostSeq: this.seq,
      hostInstance: this.host.instanceOf(this.agentId),
    };
  }

  private call(name: string, ...args: unknown[]): Promise<unknown> {
    return this.host.request({ method: "call", agentId: this.agentId, name, args }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      if (res.snap) this.take(res.snap);
      return res.value;
    });
  }

  // Turns on at once, as the sessions here do: the workspace counts on it.
  send(message: string): Promise<void> {
    this.snap.isRunning = true;
    this.sending++;
    const wake = this.wakeTaken ?? undefined;
    this.wakeTaken = null;
    return this.host
      .request({ method: "send", agentId: this.agentId, text: message, wake })
      .then((res) => {
        this.sending = Math.max(0, this.sending - 1);
        if (!res.ok) {
          if (this.sending === 0) this.snap.isRunning = false;
          // Its process went: the turn is cut off, and carried on (lost()).
          if (res.error === GONE) return;
          throw new Error(res.error);
        }
        if (res.snap) this.take(res.snap);
      });
  }

  steer(message: string, inputId: string): Promise<boolean> {
    return this.call("steer", message, inputId).then(Boolean);
  }

  abort(): void {
    this.snap.isRunning = false;
    void this.call("abort").catch(() => {});
  }

  interrupt(): Promise<boolean> {
    return this.call("interrupt").then(Boolean);
  }

  setEffort(level: string): void {
    this.snap.state.config.effort = level;
    void this.call("setEffort", level).catch(() => {});
  }

  setFastMode(on: boolean): void {
    this.snap.state.config.fast = on || undefined;
    void this.call("setFastMode", on).catch(() => {});
  }

  setModel(model: string, effort: string | undefined, fast: boolean): void {
    Object.assign(this.snap.state.config, { model, effort, fast: fast || undefined });
    void this.call("setModel", model, effort, fast).catch(() => {});
  }

  setGoal(goal: string | null): void {
    this.snap.state.config.goal = goal ?? undefined;
    void this.call("setGoal", goal).catch(() => {});
  }

  cancelWake(): string | null {
    if (!this.snap.wake) return "No wake-up to cancel";
    this.snap.wake = null;
    void this.call("cancelWake").catch(() => {});
    return null;
  }

  // What it was offered; the host sends the session's own with the next send.
  takeWake(): { prompt: string; reason: string; banner?: string } | null {
    const offer = this.snap.wakeOffer ?? null;
    if (!offer) return null;
    this.snap.wakeOffer = null;
    this.snap.wakeDue = false;
    this.wakeTaken = offer.prompt;
    return offer;
  }

  peekWake(): { prompt: string; reason: string; banner?: string } | null {
    return this.snap.wakeOffer ?? null;
  }

  setPanelTools(tools: PanelToolset | null, run?: RunScope | null): void {
    this.tools = tools;
    const spec = tools && {
      instructions: tools.instructions,
      tools: tools.tools.map((t) => {
        const { $schema: _, ...schema } = z.toJSONSchema(z.object(t.shape)) as Record<
          string,
          unknown
        >;
        return { name: t.name, description: t.description, schema };
      }),
    };
    this.track(
      this.host.request({ method: "tools", agentId: this.agentId, tools: spec, run: run ?? null }),
    );
    this.host.toolsSet(this.agentId);
  }

  async runTool(name: string, args: unknown): Promise<string> {
    const tool = this.tools?.tools.find((t) => t.name === name);
    if (!tool) throw new Error(`No panel tool ${name}`);
    const parsed = z.object(tool.shape).safeParse(args ?? {});
    if (!parsed.success) throw new Error(parsed.error.message);
    return tool.handler(parsed.data);
  }

  stopTask(taskId: string): Promise<void> {
    return this.call("stopTask", taskId).then(() => undefined);
  }

  simulateRateLimit(info: { rateLimitType?: string; resetsAt?: number }): void {
    void this.call("simulateRateLimit", info).catch(() => {});
  }

  setProviderEnv(env: Record<string, string> | undefined): void {
    this.providerEnv = env;
    void this.call("setProviderEnv", env).catch(() => {});
  }

  getContextUsage(): Promise<Record<string, unknown> | null> {
    return this.call("getContextUsage") as Promise<Record<string, unknown> | null>;
  }

  getUsageInfo(): Promise<Record<string, unknown> | null> {
    return this.call("getUsageInfo") as Promise<Record<string, unknown> | null>;
  }

  // Another process holds it now: its events are numbered anew.
  rebase(): void {
    this.seq = 0;
  }

  // Its process ended unasked: what it was doing is cut off, and a new one
  // takes the session up at its next request.
  lost(): void {
    this.snap.isRunning = false;
    this.snap.runState = "idle";
    this.snap.backgroundTaskList = [];
    this.snap.wake = null;
    this.snap.wakeDue = false;
    this.snap.wakeOffer = null;
    this.seq = 0;
    this.emit("lost");
  }

  // The state just saved holds every event so far: the host lets them go.
  acked(): void {
    void this.host.request({ method: "ack", agentId: this.agentId, seq: this.seq });
  }
}
