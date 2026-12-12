// What an agent does next, from what waits for it. Pure: the workspace
// builds the view, acts on the answer and asks again until it waits.

export type ItemKind = "user" | "session" | "task";

// Why the queue holds: a rate limit's retry (only the retry ends it), the
// project manager spacing worker starts, a restart spacing the turns it
// cut. The user's own messages pass a spacing hold, nothing else.
export type HoldKind = "retry" | "spacing" | "start";

export interface SchedView {
  now: number;
  running: boolean;
  hold: { until: number; kind: HoldKind } | null;
  // A restart or a crash cut its turn off; it carries on.
  cut: boolean;
  // Queued for it and not handed to a running turn, oldest first.
  queue: Array<{ id: string; kind: ItemKind }>;
  wakeDue: boolean;
}

export type Decision =
  | { act: "wait"; until?: number }
  | { act: "release" }
  | { act: "retry" }
  | { act: "carry_on" }
  | { act: "dispatch"; ids: string[]; wake: boolean }
  | { act: "wake" };

export function decide(v: SchedView): Decision {
  if (v.running) return { act: "wait" };
  const user = v.queue.find((i) => i.kind === "user");
  if (v.hold) {
    if (v.now < v.hold.until) {
      if (v.hold.kind === "spacing" && user)
        return { act: "dispatch", ids: [user.id], wake: false };
      return { act: "wait", until: v.hold.until };
    }
    return v.hold.kind === "retry" ? { act: "retry" } : { act: "release" };
  }
  if (user) return { act: "dispatch", ids: [user.id], wake: false };
  if (v.cut) return { act: "carry_on" };
  const session = v.queue.find((i) => i.kind === "session");
  if (session) return { act: "dispatch", ids: [session.id], wake: false };
  // Ends of commands, and a wake-up due with them, reach it as one turn.
  const tasks = v.queue.filter((i) => i.kind === "task").map((i) => i.id);
  if (tasks.length) return { act: "dispatch", ids: tasks, wake: v.wakeDue };
  if (v.wakeDue) return { act: "wake" };
  return { act: "wait" };
}
