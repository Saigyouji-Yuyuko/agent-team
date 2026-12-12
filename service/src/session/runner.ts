import * as fs from "fs";
import * as path from "path";
import {
  ShellTask,
  WAIT_DEFAULT_S,
  WAIT_MAX_S,
  endedText,
  finishedText,
  logTail,
  type TaskEnd,
  type TaskHandlers,
} from "../session/agy-tasks";
import { readJson, writeJson } from "../workspace/state";

// Long commands the panel runs for any agent (agy keeps its own, in its
// session): its `run` tool. One that outlives its wait goes on here, and
// its end reaches the agent as a message of its own (Workspace.notifyTask).
// Every task is written down when it starts and when it ends, so a start
// after a stop tells the agent what became of the ones it left running:
// their end when it came meanwhile (the exit file), else that they were
// cut off.

export interface TaskRecord {
  id: string;
  workspaceId: string;
  agentId: string;
  command: string;
  log: string;
  pid?: number;
  // The machine's boot it ran in: a pid from another is someone else's.
  boot?: string;
  startedAt: number;
  // Left to run in the background, its end to be told.
  background: boolean;
  end?: TaskEnd;
}

export type TaskNotice = (task: TaskRecord, text: string) => void;

const POLL_MS = 2_000;
const LOG_KEEP_MS = 7 * 86400_000;

export class CommandRunner {
  private records = new Map<string, TaskRecord>();
  private shells = new Map<string, ShellTask>();
  private watches = new Set<ReturnType<typeof setInterval>>();
  private next = 0;

  constructor(
    private dir: string,
    private notify: TaskNotice,
  ) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private get indexFile(): string {
    return path.join(this.dir, "tasks.json");
  }

  private exitFile(id: string): string {
    return path.join(this.dir, `${id}.exit`);
  }

  private save(): void {
    writeJson(
      this.indexFile,
      [...this.records.values()].filter((r) => !r.end),
    );
  }

  handlers(workspaceId: string, agentId: string, cwd: string): TaskHandlers {
    return {
      run: (args) => this.run(workspaceId, agentId, cwd, args),
      output: (id) => this.output(workspaceId, id),
      stop: (id) => this.stop(workspaceId, id),
    };
  }

  private async run(
    workspaceId: string,
    agentId: string,
    cwd: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const command = typeof args.command === "string" ? args.command.trim() : "";
    if (!command) return "No command given.";
    const wait = Math.min(
      Math.max(Number(args.wait_seconds ?? WAIT_DEFAULT_S) || 0, 0),
      WAIT_MAX_S,
    );
    // Never one an old message already has (ids restart after a restart).
    const id = `r${++this.next}-${Date.now().toString(36)}${Math.random().toString(16).slice(2, 6)}`;
    const log = path.join(this.dir, `${id}.log`);
    const exit = this.exitFile(id);
    // The exit status reaches the file even when this process is gone; the
    // command runs in a shell of its own, so its own traps, exits and execs
    // leave the outer one to write it.
    const shell = new ShellTask(
      id,
      `bash -c ${shellQuote(command)}\nrc=$?\necho $rc > ${shellQuote(exit)}\nexit $rc`,
      cwd,
      log,
    );
    const record: TaskRecord = {
      id,
      workspaceId,
      agentId,
      command,
      log,
      pid: shell.pid,
      boot: bootId(),
      startedAt: shell.startedAt,
      background: false,
    };
    this.records.set(id, record);
    this.shells.set(id, shell);
    // Written down from its start: a stop within its wait leaves it known.
    this.save();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = await Promise.race([
      shell.ended,
      new Promise<null>((r) => (timer = setTimeout(() => r(null), wait * 1000))),
    ]);
    clearTimeout(timer);
    if (end) {
      this.finish(record, end);
      return finishedText(end);
    }
    record.background = true;
    this.save();
    // Told before its record goes: a stop in between tells it again, not never.
    void shell.ended.then((e) => {
      if (!e.stopped) this.notify(record, endedText(id, command, e));
      this.finish(record, e);
    });
    return [
      `Still running after ${wait} s: it goes on in the background as task ${id}.`,
      `The panel sends you its exit code and output in a message of its own when it ends: do not poll it, sleep or wait for it; go on with other work or end your turn.`,
      `Its output so far is in ${log}.`,
    ].join("\n");
  }

  private finish(record: TaskRecord, end: TaskEnd): void {
    record.end = end;
    this.shells.delete(record.id);
    fs.rmSync(this.exitFile(record.id), { force: true });
    this.records.delete(record.id);
    this.save();
  }

  private output(workspaceId: string, id: string): string {
    const r = this.records.get(id);
    if (!r || r.workspaceId !== workspaceId) return `No running task ${id}.`;
    const secs = Math.round((Date.now() - r.startedAt) / 1000);
    return `Task ${id} (\`${r.command}\`) still runs (${secs} s). Its last lines (all of it in ${r.log}):\n${logTail(r.log) || "(no output yet)"}`;
  }

  private stop(workspaceId: string, id: string): string {
    const r = this.records.get(id);
    if (!r || r.workspaceId !== workspaceId) return `No running task ${id}.`;
    this.kill(r);
    return `Task ${id} is being stopped, with what it started.`;
  }

  // Commands of the agent still running: its process stays up for them.
  running(agentId?: string): number {
    let n = 0;
    for (const r of this.records.values()) if (!agentId || r.agentId === agentId) n++;
    return n;
  }

  // The agent is gone: so are its commands, told no more.
  stopAgent(agentId: string): void {
    for (const r of this.records.values()) if (r.agentId === agentId) this.kill(r);
  }

  // The workspace is gone: so are its tasks.
  stopFor(workspaceId: string): void {
    for (const r of this.records.values()) if (r.workspaceId === workspaceId) this.kill(r);
  }

  // One run here, through its shell; one a start found still running, by
  // its group, told no more.
  private kill(r: TaskRecord): void {
    const shell = this.shells.get(r.id);
    if (shell) return shell.stop();
    r.background = false;
    try {
      if (r.pid) process.kill(-r.pid, "SIGTERM");
    } catch {
      // gone
    }
  }

  // What the last run left: each task that ran in the background and was
  // not seen to end. Its end, when the exit file has it; still running
  // (this process was not its parent: a start outside the service), its
  // end when it comes; else cut off with the server.
  restore(): void {
    this.sweepLogs();
    const left = readJson<TaskRecord[]>(this.indexFile) ?? [];
    for (const r of left) {
      this.next = Math.max(this.next, Number(/^r(\d+)-/.exec(r.id)?.[1] ?? 0));
      // Within its wait or past it, nobody waits for it any more: its end
      // is told.
      r.background = true;
      if (this.endedOnDisk(r)) continue;
      if (r.pid && r.boot === bootId() && groupAlive(r.pid)) {
        this.records.set(r.id, r);
        this.watch(r);
        continue;
      }
      this.notify(
        r,
        `[agent-team panel] Background task ${r.id} (\`${r.command}\`) was cut off when the panel's server restarted; it did not finish. Its output up to then is in ${r.log}. Run it again if it is still needed.`,
      );
    }
    this.save();
  }

  private endedOnDisk(r: TaskRecord): boolean {
    let code: string;
    try {
      code = fs.readFileSync(this.exitFile(r.id), "utf-8").trim();
    } catch {
      return false;
    }
    const end: TaskEnd = {
      exitCode: Number(code),
      signal: null,
      output: logTail(r.log),
      log: r.log,
      durationMs: fs.statSync(this.exitFile(r.id)).mtimeMs - r.startedAt,
      stopped: false,
    };
    if (r.background) this.notify(r, endedText(r.id, r.command, end));
    fs.rmSync(this.exitFile(r.id), { force: true });
    return true;
  }

  private watch(r: TaskRecord): void {
    const timer = setInterval(() => {
      const ended = this.endedOnDisk(r);
      if (!ended && groupAlive(r.pid!)) return;
      if (!ended && r.background) {
        this.notify(
          r,
          `[agent-team panel] Background task ${r.id} (\`${r.command}\`) ended without an exit status. Its output is in ${r.log}.`,
        );
      }
      clearInterval(timer);
      this.watches.delete(timer);
      this.records.delete(r.id);
      this.save();
    }, POLL_MS);
    timer.unref();
    this.watches.add(timer);
  }

  // Logs of tasks long over.
  private sweepLogs(): void {
    const old = Date.now() - LOG_KEEP_MS;
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith(".log")) continue;
      const file = path.join(this.dir, f);
      try {
        if (fs.statSync(file).mtimeMs < old) fs.rmSync(file, { force: true });
      } catch {
        // gone
      }
    }
  }

  close(): void {
    for (const t of this.watches) clearInterval(t);
    this.watches.clear();
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

let boot: string | undefined;
function bootId(): string {
  try {
    boot ??= fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
  } catch {
    boot = "";
  }
  return boot;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const RUN_INSTRUCTIONS = `Run a shell command that may take more than a few seconds or is meant to keep running (builds, tests, installs, downloads, servers, watchers, waits) with the panel's \`run\` tool, not your own shell or its background mode. \`run\` waits up to \`wait_seconds\` (${WAIT_DEFAULT_S} by default, at most ${WAIT_MAX_S}; 0 leaves it in the background at once) and returns its exit code and output. One still running by then goes on in the background, and the panel sends you its exit code and output in a message of its own when it ends, also across a restart of the panel: never poll it, sleep or wait for it, and end your turn when nothing else is left to do. \`task_output\` shows a task's output so far, \`task_stop\` ends it. Quick commands stay with your own shell.`;
