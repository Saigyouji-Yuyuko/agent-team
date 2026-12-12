import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Workspace, type WorkspaceState } from "../../src/workspace/workspace";
import { HostRegistry } from "../../src/session/host";
import { replay, schedOf, type JournalEvent } from "../../src/workspace/journal";
import {
  appendJournal,
  closeHistory,
  historyOf,
  loadAll,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import { FakeHost, FakeSession } from "./fakes";

const tick = () => new Promise((r) => setTimeout(r, 5));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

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
  return { ws, agent, session: host.lastSession! };
}

// The server's part: what changed goes to the log, numbered.
function journalTo(ws: Workspace, log: JournalEvent[]): JournalEvent[] {
  const { events, commit } = ws.takeJournal();
  if (events.length) {
    log.push(...events);
    commit(log.length - 1);
  }
  return events;
}

// What the events must bring a saved state back to: the agents'
// scheduling and the user's messages; replies are the history's.
function scheduling(state: WorkspaceState) {
  return {
    agents: state.agents.map((a) => schedOf(clone(a))),
    users: clone(state.messages ?? []).filter((m) => m.kind === "user"),
  };
}

const end = async (s: FakeSession) => {
  s.isRunning = false;
  s.emit("event", { kind: "result", content: "" });
  await tick();
};

describe("the journal", () => {
  it("brings a state saved before a run of changes up to where they left it", async () => {
    const { ws, agent, session } = makeWorkspace();
    const log: JournalEvent[] = [];
    journalTo(ws, log);
    const saved = clone(ws.getState());

    await ws.sendMessage("go");
    journalTo(ws, log);
    await ws.sendMessage("then this");
    await ws.sendMessage("and this");
    journalTo(ws, log);
    ws.pauseAgent(agent.id, Date.now() + 60_000, true);
    journalTo(ws, log);
    const dropped = ws.messages.find((m) => m.content === "and this")!;
    expect(ws.cancelQueued(dropped.id)).toBe(true);
    journalTo(ws, log);
    await end(session);
    journalTo(ws, log);

    const now = ws.getState();
    const back = clone(saved);
    replay(back, log.slice((saved.seq ?? -1) + 1));
    expect(scheduling(back)).toEqual(scheduling(now));
    expect(log.some((e) => e.type === "agent" && e.sched.pausedUntil !== undefined)).toBe(true);
    expect(back.messages!.map((m) => m.content)).not.toContain("and this");
    // A reply's text is not the journal's.
    expect(log.some((e) => e.type === "message" && e.message.kind === "agent")).toBe(false);
    ws.dispose();
  });

  it("keeps a turn under way as one a crash cut off", async () => {
    const { ws } = makeWorkspace();
    const log: JournalEvent[] = [];
    journalTo(ws, log);
    const saved = clone(ws.getState());
    await ws.sendMessage("please do X");
    journalTo(ws, log);
    const back = clone(saved);
    replay(back, log.slice((saved.seq ?? -1) + 1));
    expect(back.agents[0].cut).toBe(true);
    ws.dispose();
  });

  it("says nothing when nothing that schedules changed", async () => {
    const { ws, session } = makeWorkspace();
    const log: JournalEvent[] = [];
    await ws.sendMessage("go");
    journalTo(ws, log);
    session.emit("event", { kind: "text_delta", content: "working on it" });
    expect(journalTo(ws, log)).toEqual([]);
    ws.dispose();
  });

  it("keeps a restored workspace's state as the start of its next events", async () => {
    const { ws } = makeWorkspace();
    await ws.sendMessage("go");
    await ws.sendMessage("queued");
    const log: JournalEvent[] = [];
    journalTo(ws, log);
    const state = clone(ws.getState());
    ws.dispose();
    const registry = new HostRegistry();
    registry.register(new FakeHost());
    const back = Workspace.fromState(state, registry);
    expect(back.journalSeq).toBe(log.length - 1);
    expect(back.takeJournal().events).toEqual([]);
    back.dispose();
  });

  it("takes an unloaded history's agents and leaves its messages", () => {
    const state = {
      agents: [{ id: "a1", cut: true }],
    } as unknown as WorkspaceState;
    replay(state, [
      { type: "agent", agent: "a1", sched: { carried: { at: 1 } } },
      { type: "agent", agent: "gone", sched: { cut: true } },
      { type: "message_removed", id: "m1" },
    ]);
    expect(state.agents[0]).toEqual({ id: "a1", carried: { at: 1 } });
    expect(state.messages).toBeUndefined();
  });
});

describe("the journal on disk", () => {
  const bases: string[] = [];
  const tmpBase = () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-journal-"));
    bases.push(base);
    return base;
  };
  afterEach(() => {
    for (const base of bases.splice(0)) {
      closeHistory(base);
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("replays what came after a state saved with no position, not what came before", async () => {
    const base = tmpBase();
    const { ws } = makeWorkspace();
    saveWorkspace(base, { ...ws.getState(), seq: undefined });
    saveIndex(base, [ws.id]);
    const meta = path.join(base, ".agent-team", "cache", "workspaces", `${ws.id}.json`);
    // Its file written a while ago; then a queued message, journaled only.
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(meta, past, past);
    await ws.sendMessage("go");
    await ws.sendMessage("queued");
    const { events, commit } = ws.takeJournal();
    commit(appendJournal(base, ws.id, events));
    const [loaded] = loadAll(base);
    expect(loaded.messages!.map((m) => m.content)).toContain("queued");
    ws.dispose();
  });

  it("keeps how far the host's events are with the messages they wrote, not apart", () => {
    const base = tmpBase();
    const { ws } = makeWorkspace();
    const state = ws.getState();
    Object.assign(state.agents[0].session, { hostSeq: 42, hostInstance: "h1" });
    saveWorkspace(base, state);
    saveIndex(base, [ws.id]);
    // The state file from before, as a stop between the two writes leaves it.
    const meta = path.join(base, ".agent-team", "cache", "workspaces", `${ws.id}.json`);
    const older = JSON.parse(fs.readFileSync(meta, "utf-8")) as WorkspaceState;
    Object.assign(older.agents[0].session, { hostSeq: 7, hostInstance: "h1" });
    fs.writeFileSync(meta, JSON.stringify(older));
    const [loaded] = loadAll(base);
    expect(loaded.agents[0].session).toMatchObject({ hostSeq: 42, hostInstance: "h1" });
    ws.dispose();
  });

  it("loads the saved state with the events after it, and a save drops the ones it holds", async () => {
    const base = tmpBase();
    const { ws } = makeWorkspace();
    const journal = () => {
      const { events, commit } = ws.takeJournal();
      if (events.length) commit(appendJournal(base, ws.id, events));
    };
    journal();
    saveWorkspace(base, ws.getState());
    saveIndex(base, [ws.id]);

    // A stop before the next save: only the events have it.
    await ws.sendMessage("go");
    await ws.sendMessage("queued");
    journal();
    const [loaded] = loadAll(base);
    expect(loaded.seq).toBe(ws.journalSeq);
    expect(scheduling(loaded)).toEqual(scheduling(ws.getState()));

    saveWorkspace(base, ws.getState());
    const left = historyOf(base).eventsAfter(ws.id, -1);
    // The last one stays: positions go on from it.
    expect(left.map((r) => r.seq)).toEqual([ws.journalSeq]);
    journal();
    await ws.sendMessage("more");
    journal();
    expect(historyOf(base).eventsAfter(ws.id, -1).at(-1)!.seq).toBeGreaterThan(left[0].seq);
    ws.dispose();
  });
});
