import { randomUUID } from "crypto";
import * as fs from "fs";
import * as net from "net";
import { z } from "zod";
import type { Host, HostSessionHandle } from "../session/host";
import type { PanelTool } from "../project/tools";
import { offeredModels, onModelsChanged, type Backend } from "../config/presets";
import { setExecutables } from "../session/executables";
import {
  PROTOCOL,
  readFrames,
  writeFrame,
  type Frame,
  type HelloReply,
  type Request,
  type Snapshot,
  type ToolSpec,
} from "./protocol";

// The host's side: the sessions, what each said that the core has not yet
// saved, and the panel tool calls waiting for a core to run them. One core
// at a time; a new connection takes over from the last.

interface Entry {
  agentId: string;
  session: HostSessionHandle;
  seq: number;
  // Said since the core last saved.
  log: Array<{ seq: number; name: string; args: unknown[]; snap: Snapshot }>;
  // What the tools were last set to, to set them again only on a change.
  tools: string;
  // Its state as last sent with an event: sent again only on a change.
  sentState: string;
}

interface PendingTool {
  callId: string;
  agentId: string;
  tool: string;
  args: unknown;
  // Handed to a server that went before answering: it may have run.
  sent: boolean;
  resolve: (v: string) => void;
  reject: (e: Error) => void;
}

// Events whose arguments are not worth keeping past the moment.
const TRANSIENT = new Set(["activity"]);
// A turn that runs for hours says a lot; past this, the oldest not saved go.
const LOG_MAX = 50_000;
const TOOL_WAIT_MS = 30 * 60_000;

export class HostServer {
  private entries = new Map<string, Entry>();
  private conn: net.Socket | null = null;
  // Agents this connection took up: their events go to it.
  private attached = new Set<string>();
  private ready = false;
  private pending = new Map<string, PendingTool>();
  private nextCall = 0;
  private server: net.Server | null = null;
  readonly instance = randomUUID();

  constructor(
    private host: Host,
    private opts: { version?: string; onEmpty?: () => void; toolWaitMs?: number } = {},
  ) {
    onModelsChanged((backend) => this.models(backend));
  }

  // The backends whose sessions say what they offer; Claude's and Codex's
  // lists the core asks for itself.
  private static readonly SAID = ["agy", "dsh", "codebuddy"] as const;

  private models(backend: Backend): void {
    if (!this.conn || !(HostServer.SAID as readonly string[]).includes(backend)) return;
    writeFrame(this.conn, { type: "models", backend, models: offeredModels()[backend] ?? [] });
  }

  listen(socketPath: string): Promise<void> {
    fs.rmSync(socketPath, { force: true });
    this.server = net.createServer((sock) => this.accept(sock));
    return new Promise((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(socketPath, () => {
        fs.chmodSync(socketPath, 0o600);
        resolve();
      });
    });
  }

  close(): void {
    this.server?.close();
    this.conn?.destroy();
    for (const e of this.entries.values()) e.session.abort();
    this.host.close?.();
  }

  // A connection is a look from outside until it says hello: then it is
  // the server's, and the one before goes.
  private accept(sock: net.Socket): void {
    sock.on("close", () => {
      if (this.conn !== sock) return;
      this.conn = null;
      this.ready = false;
      console.log("[host] core gone; sessions go on, their events wait");
      this.giveUpLater();
    });
    sock.on("error", () => {});
    readFrames(sock, (f) => {
      if (f.type === "req" && f.method === "hello" && this.conn !== sock) this.takeOver(sock);
      if (f.type === "req" && (this.conn === sock || f.method === "status")) {
        void this.request(sock, f);
      } else if (f.type === "toolResult" && this.conn === sock) this.toolResult(f);
    });
  }

  // A panel tool call waits for a server, not for ever: with none for this
  // long, it fails, and the session can come to rest (and its process end).
  private giveUpTimer: ReturnType<typeof setTimeout> | null = null;
  private gaveUp = false;

  private giveUpLater(): void {
    if (this.giveUpTimer) clearTimeout(this.giveUpTimer);
    this.giveUpTimer = setTimeout(() => {
      this.giveUpTimer = null;
      if (this.conn) return;
      this.gaveUp = true;
      for (const p of [...this.pending.values()]) {
        this.pending.delete(p.callId);
        p.reject(
          new Error(`The panel has been away for too long to run ${p.tool}; try again later.`),
        );
      }
    }, this.opts.toolWaitMs ?? TOOL_WAIT_MS);
    this.giveUpTimer.unref?.();
  }

  private takeOver(sock: net.Socket): void {
    if (this.giveUpTimer) clearTimeout(this.giveUpTimer);
    this.giveUpTimer = null;
    this.gaveUp = false;
    if (this.conn) {
      console.log("[host] a new core connected; the last one is let go");
      this.conn.destroy();
    }
    this.conn = sock;
    this.attached = new Set();
    this.ready = false;
  }

  // Answered at once when done at once: an answer never comes after events
  // said later.
  private async request(sock: net.Socket, f: Frame & { type: "req" }): Promise<void> {
    const id = f.id;
    try {
      const out = this.handle(f);
      const { value, snap } = out instanceof Promise ? await out : out;
      writeFrame(sock, { type: "res", id, ok: true, value, snap });
    } catch (e) {
      writeFrame(sock, {
        type: "res",
        id,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private entry(agentId: string): Entry {
    const e = this.entries.get(agentId);
    if (!e) throw new Error(`no session for ${agentId}`);
    return e;
  }

  // Done in the order they come: a send right after a create finds it.
  private handle(r: Request):
    | Promise<{ value?: unknown; snap?: Snapshot }>
    | {
        value?: unknown;
        snap?: Snapshot;
      } {
    switch (r.method) {
      case "hello":
      case "status": {
        const reply: HelloReply = {
          protocol: PROTOCOL,
          instance: this.instance,
          version: this.opts.version ?? "",
          sessions: [...this.entries.values()].map((e) => ({
            agentId: e.agentId,
            seq: e.seq,
            snap: this.snap(e),
          })),
        };
        return { value: reply };
      }
      case "create": {
        this.drop(r.agentId);
        const session = this.host.createSession(r.agentId, r.config);
        return { snap: this.adopt(r.agentId, session) };
      }
      case "restore": {
        const live = this.entries.get(r.agentId);
        if (live) {
          this.attached.add(r.agentId);
          return { snap: this.snap(live) };
        }
        const session = this.host.restoreSession(r.agentId, r.state);
        return { snap: this.adopt(r.agentId, session) };
      }
      case "attach": {
        const e = this.entry(r.agentId);
        this.attached.add(r.agentId);
        // What it said since the core's saved state, then whatever comes.
        // The first one replayed carries the whole state.
        let full = true;
        for (const ev of e.log) {
          if (ev.seq <= r.after) continue;
          this.push(e, full ? { ...ev, snap: this.snap(e) } : ev);
          full = false;
        }
        // Past LOG_MAX the oldest unsaved went: some of what it said is lost.
        const first = e.log[0]?.seq ?? e.seq + 1;
        return {
          value: { seq: e.seq, gap: first > r.after + 1 && e.seq > r.after },
          snap: this.snap(e),
        };
      }
      case "destroy":
        this.drop(r.agentId);
        this.emptyNow();
        return {};
      case "call":
        return this.call(this.entry(r.agentId), r.name, r.args);
      case "send": {
        const e = this.entry(r.agentId);
        let text = r.text;
        // The core sent the wake-up it was offered: the session's own, as
        // it stands now, goes in its place.
        if (r.wake !== undefined) {
          const wake = e.session.takeWake?.();
          const at = text.lastIndexOf(r.wake);
          // Gone meanwhile (cancelled), the offer as the core sent it stands.
          if (wake && at >= 0) {
            text = text.slice(0, at) + wake.prompt + text.slice(at + r.wake.length);
          }
        }
        // Answered once it is under way, not when the turn ends: the core
        // waits for this answer before it believes a "not running" again.
        e.session.send(text).catch((err: unknown) => {
          e.session.emit("event", {
            kind: "error",
            content: `[send failed] ${err instanceof Error ? err.message : String(err)}`,
          });
        });
        return { snap: this.snap(e) };
      }
      case "set": {
        const e = this.entry(r.agentId);
        if (r.field === "sessionId") e.session.sessionId = r.value as string | null;
        else e.session.usage = r.value as HostSessionHandle["usage"];
        return { snap: this.snap(e) };
      }
      case "tools": {
        const e = this.entry(r.agentId);
        const key = JSON.stringify([r.tools, r.run]);
        // Setting them again restarts a Claude query: not for the same ones.
        if (key !== e.tools) {
          e.tools = key;
          e.session.setPanelTools?.(r.tools && this.toolset(r.agentId, r.tools), r.run);
        }
        return { snap: this.snap(e) };
      }
      case "ack": {
        const e = this.entries.get(r.agentId);
        if (e) e.log = e.log.filter((ev) => ev.seq > r.seq);
        return {};
      }
      case "ready":
        this.ready = true;
        for (const b of HostServer.SAID) if (offeredModels()[b]) this.models(b);
        for (const p of [...this.pending.values()]) {
          if (!p.sent) {
            this.askCore(p);
            continue;
          }
          // Run again, it could start a second worker or send a message
          // twice: the agent looks first.
          this.pending.delete(p.callId);
          p.reject(
            new Error(
              `The panel restarted while ${p.tool} ran: it may or may not have taken effect. Check (for example its board or the session list) before calling it again.`,
            ),
          );
        }
        return {};
      case "restoreTasks":
        this.host.restoreTasks?.();
        return {};
      case "stopTasks":
        this.host.stopTasks?.(r.workspaceId);
        return {};
      case "retire":
        for (const agentId of [...this.entries.keys()]) this.drop(agentId);
        this.emptyNow();
        return {};
      case "setExecutables":
        setExecutables(r.choices);
        return {};
    }
  }

  // Holding no session (none came, or the last went): a process of one
  // ends, once its answer is out.
  private emptyNow(): void {
    if (!this.entries.size && this.opts.onEmpty) setTimeout(this.opts.onEmpty, 100);
  }

  // For its process: whether a server is there, and whether anything of
  // its sessions runs.
  get hasCore(): boolean {
    return !!this.conn;
  }

  get sessionCount(): number {
    return this.entries.size;
  }

  get busy(): boolean {
    for (const e of this.entries.values()) {
      const s = this.snap(e);
      if (s.isRunning || (s.runState && s.runState !== "idle") || s.tasksRunning) return true;
    }
    return false;
  }

  private async call(
    e: Entry,
    name: string,
    args: unknown[],
  ): Promise<{ value?: unknown; snap: Snapshot }> {
    const fn = (e.session as unknown as Record<string, unknown>)[name];
    if (typeof fn !== "function") throw new Error(`no ${name} on ${e.agentId}`);
    // The same env again (a server's restart) restarts no idle query.
    if (
      name === "setProviderEnv" &&
      JSON.stringify(args[0] ?? null) ===
        JSON.stringify(e.session.getState().config.providerEnv ?? null)
    ) {
      return { snap: this.snap(e) };
    }
    const value: unknown = await (fn as (...a: unknown[]) => unknown).apply(e.session, args);
    return { value, snap: this.snap(e) };
  }

  private snap(e: Entry): Snapshot {
    return this.snapWithState(e).snap;
  }

  private snapWithState(e: Entry): { snap: Snapshot; state: string } {
    const { snap, state } = snapAndState(e.session);
    snap.tasksRunning = this.host.runningTasks?.(e.agentId) ?? 0;
    snap.steers = typeof e.session.steer === "function";
    return { snap, state };
  }

  private adopt(agentId: string, session: HostSessionHandle): Snapshot {
    const e: Entry = { agentId, session, seq: 0, log: [], tools: "", sentState: "" };
    this.entries.set(agentId, e);
    this.attached.add(agentId);
    const emit = session.emit.bind(session);
    session.emit = (name: string | symbol, ...args: unknown[]): boolean => {
      const had = emit(name, ...args);
      // Never a throw into the session's own loop.
      try {
        if (typeof name === "string" && this.entries.get(agentId) === e) this.record(e, name, args);
      } catch (err) {
        console.error(`[host] ${agentId}: ${String(name)} not passed on:`, err);
      }
      return had;
    };
    return this.snap(e);
  }

  private record(e: Entry, name: string, args: unknown[]): void {
    // The session's whole state (its config, a system prompt) goes along
    // only when it changed: the server keeps the one it has.
    const { snap, state } = this.snapWithState(e);
    const ev = {
      seq: ++e.seq,
      name,
      args: clone(args),
      snap: state === e.sentState ? { ...snap, state: undefined } : snap,
    };
    e.sentState = state;
    if (!TRANSIENT.has(name)) {
      e.log.push(ev);
      if (e.log.length > LOG_MAX) e.log.splice(0, e.log.length - LOG_MAX);
    }
    this.push(e, ev);
  }

  private push(e: Entry, ev: { seq: number; name: string; args: unknown[]; snap: Snapshot }): void {
    if (!this.conn || !this.attached.has(e.agentId)) return;
    writeFrame(this.conn, { type: "event", agentId: e.agentId, ...ev });
  }

  private drop(agentId: string): void {
    const e = this.entries.get(agentId);
    if (!e) return;
    this.entries.delete(agentId);
    this.attached.delete(agentId);
    this.host.destroySession(agentId);
    for (const p of this.pending.values()) {
      if (p.agentId !== agentId) continue;
      this.pending.delete(p.callId);
      p.reject(new Error("The session is gone"));
    }
  }

  // The panel's tools as the session sees them: each call goes to the core,
  // and waits for one when there is none.
  private toolset(
    agentId: string,
    spec: { instructions: string; tools: ToolSpec[] },
  ): { instructions: string; tools: PanelTool[] } {
    return {
      instructions: spec.instructions,
      tools: spec.tools.map((t) => {
        const schema = z.fromJSONSchema(t.schema) as unknown as z.ZodObject;
        return {
          name: t.name,
          description: t.description,
          shape: schema.shape,
          handler: (args: Record<string, unknown>) =>
            new Promise<string>((resolve, reject) => {
              const p: PendingTool = {
                callId: `c${++this.nextCall}-${Date.now().toString(36)}`,
                agentId,
                tool: t.name,
                args,
                sent: false,
                resolve,
                reject,
              };
              // Given up on a server already: no new wait either.
              if (this.gaveUp && !this.conn) {
                reject(new Error(`The panel is away; ${t.name} cannot run now. Try again later.`));
                return;
              }
              this.pending.set(p.callId, p);
              if (this.ready) this.askCore(p);
            }),
        };
      }),
    };
  }

  private askCore(p: PendingTool): void {
    if (!this.conn) return;
    p.sent = true;
    writeFrame(this.conn, {
      type: "tool",
      callId: p.callId,
      agentId: p.agentId,
      tool: p.tool,
      args: p.args,
    });
  }

  private toolResult(f: Frame & { type: "toolResult" }): void {
    const p = this.pending.get(f.callId);
    if (!p) return;
    this.pending.delete(f.callId);
    if (f.ok) p.resolve(f.value);
    else p.reject(new Error(f.error));
  }
}

export function snapOf(s: HostSessionHandle): Snapshot {
  return snapAndState(s).snap;
}

// The snapshot, and its state as JSON (for telling a change): the state
// read and written out once.
function snapAndState(s: HostSessionHandle): { snap: Snapshot; state: string } {
  const st = s.getState();
  const state = JSON.stringify({ ...st, config: { ...st.config, providerEnv: undefined } });
  const snap: Snapshot = {
    sessionId: s.sessionId,
    usage: clone(s.usage),
    state: JSON.parse(state) as Snapshot["state"],
    isRunning: s.isRunning,
    runState: s.runState,
    effectiveEffort: s.effectiveEffort,
    backgroundTaskList: clone(s.backgroundTaskList),
    nextTurnOptions: clone(s.nextTurnOptions),
    optionsPending: s.optionsPending,
    canSteer: s.canSteer,
    interruptPending: s.interruptPending,
    wake: clone(s.wake),
    wakeDue: s.wakeDue,
    wakeOffer: s.wakeDue ? clone(s.peekWake?.() ?? null) : null,
  };
  return { snap, state };
}

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}
