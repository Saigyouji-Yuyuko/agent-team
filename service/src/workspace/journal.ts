import type { AgentState, Message, WorkspaceState } from "./workspace";

// What decides an agent's next turn, as <id>.json keeps it.
export const SCHED_KEYS = [
  "delivered",
  "pausedUntil",
  "lastPrompt",
  "hold",
  "input",
  "cut",
  "carried",
] as const satisfies ReadonlyArray<keyof AgentState>;

export type AgentSched = Pick<AgentState, (typeof SCHED_KEYS)[number]>;

// Appended as they happen, between two saves of <id>.json: a stop in
// between loses none of them. A reply's streamed text is not among them:
// the history holds it, as before.
export type JournalEvent =
  | { type: "agent"; agent: string; sched: AgentSched }
  | { type: "message"; message: Message }
  | { type: "message_removed"; id: string };

export function schedOf(a: AgentState | AgentSched): AgentSched {
  const out: Record<string, unknown> = {};
  for (const k of SCHED_KEYS) if (a[k] !== undefined) out[k] = a[k];
  return out;
}

// The saved state brought up to the last event. Message events need the
// history: an unloaded one (archived) takes the agents' alone.
export function replay(state: WorkspaceState, events: JournalEvent[]): void {
  for (const e of events) {
    if (e.type === "agent") {
      const a = state.agents.find((x) => x.id === e.agent) as Record<string, unknown> | undefined;
      if (!a) continue;
      for (const k of SCHED_KEYS) delete a[k];
      Object.assign(a, e.sched);
    } else if (!state.messages) {
      continue;
    } else if (e.type === "message") {
      const i = state.messages.findIndex((m) => m.id === e.message.id);
      if (i >= 0) state.messages[i] = e.message;
      else state.messages.push(e.message);
    } else {
      state.messages = state.messages.filter((m) => m.id !== e.id);
    }
  }
}
