import type * as net from "net";
import type { SessionConfig, SessionState } from "../session/claude";
import type { RunScope } from "../session/host";

// The panel's server (core) and the process that holds the agents' CLI
// sessions (host) talk over a Unix socket, one JSON object a line. The core
// asks (`req`, answered by `res`); the host tells what its sessions say
// (`event`, numbered per agent) and asks the core to run a panel tool
// (`tool`, answered by `toolResult`). The host outlives the core: a new one
// says hello, takes up the sessions still there and the events it has not
// seen, and answers the tool calls that waited for it.

export const PROTOCOL = 1;

// What the core reads of a session without asking: every event and every
// answer carries it.
export interface Snapshot {
  sessionId: string | null;
  usage: SessionState["usage"];
  // Left out of an event's when it did not change.
  state?: SessionState;
  isRunning: boolean;
  runState?: string;
  effectiveEffort?: string | null;
  backgroundTaskList?: unknown[];
  nextTurnOptions?: { model?: string; effort?: string; fast?: boolean };
  optionsPending?: boolean;
  canSteer?: boolean;
  interruptPending?: boolean;
  wake?: { at: number; reason: string } | null;
  wakeDue?: boolean;
  wakeOffer?: { prompt: string; reason: string; banner?: string } | null;
  // Commands its `run` left running in the session's process.
  tasksRunning?: number;
  // Whether its backend takes a message into a running turn at all.
  steers?: boolean;
}

// A panel tool as sent across: its schema as JSON Schema; the core runs it.
export interface ToolSpec {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

export type Request =
  // The server that sends it takes the process over (the one before goes).
  | { method: "hello"; protocol: number }
  // The same answer, taking nothing over: for a look from outside.
  | { method: "status" }
  | { method: "create"; agentId: string; config: SessionConfig }
  | { method: "restore"; agentId: string; state: SessionState }
  | { method: "attach"; agentId: string; after: number }
  | { method: "destroy"; agentId: string }
  | { method: "call"; agentId: string; name: string; args: unknown[] }
  | { method: "send"; agentId: string; text: string; wake?: string }
  | { method: "set"; agentId: string; field: "sessionId" | "usage"; value: unknown }
  | {
      method: "tools";
      agentId: string;
      tools: { instructions: string; tools: ToolSpec[] } | null;
      run: RunScope | null;
    }
  | { method: "ack"; agentId: string; seq: number }
  | { method: "ready" }
  | { method: "restoreTasks" }
  // The session goes, idle, and its process with it: a newer build takes
  // it up at its next request.
  | { method: "retire" }
  | { method: "setExecutables"; choices: Record<string, string> }
  | { method: "stopTasks"; workspaceId: string };

export interface HelloReply {
  protocol: number;
  // This host process: event numbers are its own.
  instance: string;
  // The build it runs (a newer one takes idle sessions over).
  version: string;
  sessions: Array<{ agentId: string; seq: number; snap: Snapshot }>;
}

export type Frame =
  | ({ type: "req"; id: number } & Request)
  | { type: "res"; id: number; ok: true; value?: unknown; snap?: Snapshot }
  | { type: "res"; id: number; ok: false; error: string }
  | { type: "event"; agentId: string; seq: number; name: string; args: unknown[]; snap: Snapshot }
  | { type: "tool"; callId: string; agentId: string; tool: string; args: unknown }
  // What a session found its backend offers (agy, dsh, CodeBuddy say it as
  // a session starts): the panel's model list is the core's.
  | { type: "models"; backend: string; models: unknown[] }
  | { type: "toolResult"; callId: string; ok: true; value: string }
  | { type: "toolResult"; callId: string; ok: false; error: string };

// Frames in, a line each.
export function readFrames(sock: net.Socket, onFrame: (f: Frame) => void): void {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let frame: Frame;
      try {
        frame = JSON.parse(line) as Frame;
      } catch {
        console.error("[host] unreadable frame dropped");
        continue;
      }
      onFrame(frame);
    }
  });
}

export function writeFrame(sock: net.Socket, f: Frame): void {
  if (!sock.destroyed) sock.write(JSON.stringify(f) + "\n");
}

export function socketPath(baseDir: string): string {
  return `${baseDir}/.agent-team/host.sock`;
}
