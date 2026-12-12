import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CommandRunner, type TaskRecord } from "../../src/session/runner";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-runner-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

function runner(dir: string) {
  const told: Array<{ id: string; agent: string; text: string }> = [];
  const r = new CommandRunner(dir, (task, text) =>
    told.push({ id: task.id, agent: task.agentId, text }),
  );
  return { r, told, h: r.handlers("ws-1", "a1", dir) };
}

describe("the command runner", () => {
  it("answers a command that ends within its wait, and leaves nothing to tell", async () => {
    const { r, told, h } = runner(tmp());
    const text = await h.run({ command: "echo hello; exit 2", wait_seconds: 5 });
    expect(text).toMatch(/exited with code 2/);
    expect(text).toContain("hello");
    expect(told).toEqual([]);
    r.close();
  });

  it("leaves a longer one in the background and tells its end to the agent that ran it", async () => {
    const dir = tmp();
    const { r, told, h } = runner(dir);
    const text = await h.run({ command: "sleep 0.3; echo done; exit 3", wait_seconds: 0 });
    expect(text).toMatch(/goes on in the background as task r1-/);
    const id = /task (r1-\w+)/.exec(text)![1];
    expect(h.output(id)).toMatch(/still runs/);
    const saved = JSON.parse(
      fs.readFileSync(path.join(dir, "tasks.json"), "utf-8"),
    ) as TaskRecord[];
    expect(saved.map((t) => t.id)).toEqual([id]);
    await until(() => told.length === 1, "its end");
    expect(told[0]).toMatchObject({ id, agent: "a1" });
    expect(told[0].text).toMatch(/exited with code 3/);
    expect(told[0].text).toContain("done");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "tasks.json"), "utf-8"))).toEqual([]);
    expect(h.output(id)).toMatch(/No running task/);
    r.close();
  });

  it("writes the exit status in a folder with a space and a quote, whatever the command traps or exits", async () => {
    const dir = path.join(tmp(), "a b'c");
    const { r, told, h } = runner(dir);
    const text = await h.run({
      command: "trap 'echo mine' EXIT; sleep 0.3; exit 7",
      wait_seconds: 0,
    });
    const id = /task (r1-\w+)/.exec(text)![1];
    const exit = path.join(dir, `${id}.exit`);
    await until(() => fs.existsSync(exit) || told.length > 0, "its exit status");
    await until(() => told.length === 1, "its end");
    expect(told[0].text).toMatch(/exited with code 7/);
    expect(told[0].text).toContain("mine");
    r.close();
  });

  it("stops an agent's commands with it, and no other agent's", async () => {
    const { r, told } = runner(tmp());
    const mine = r.handlers("ws-1", "a1", "/tmp");
    const other = r.handlers("ws-1", "a2", "/tmp");
    await mine.run({ command: "sleep 5", wait_seconds: 0 });
    await other.run({ command: "sleep 0.3; echo theirs", wait_seconds: 0 });
    expect(r.running("a1")).toBe(1);
    r.stopAgent("a1");
    await until(() => told.length === 1, "the other's end");
    expect(told[0].agent).toBe("a2");
    await until(() => r.running("a1") === 0, "a1's command gone");
    r.close();
  });

  it("writes a command down from its start, its wait not yet over", async () => {
    const dir = tmp();
    const { r, h } = runner(dir);
    const running = h.run({ command: "sleep 0.5", wait_seconds: 5 });
    await new Promise((res) => setTimeout(res, 100));
    const saved = JSON.parse(
      fs.readFileSync(path.join(dir, "tasks.json"), "utf-8"),
    ) as TaskRecord[];
    expect(saved).toHaveLength(1);
    await running;
    expect(JSON.parse(fs.readFileSync(path.join(dir, "tasks.json"), "utf-8"))).toEqual([]);
    r.close();
  });

  it("tells nothing of a task the agent stopped, and stops only its own workspace's", async () => {
    const { r, told, h } = runner(tmp());
    const text = await h.run({ command: "sleep 5", wait_seconds: 0 });
    const id = /task (r1-\w+)/.exec(text)![1];
    expect(r.handlers("ws-2", "a2", "/tmp").stop(id)).toMatch(/No running task/);
    expect(h.stop(id)).toMatch(/being stopped/);
    await new Promise((res) => setTimeout(res, 300));
    expect(told).toEqual([]);
    r.close();
  });

  it("after a restart, tells the end that came meanwhile, or that it was cut off, and watches one still running", async () => {
    const dir = tmp();
    const live = spawn(
      "bash",
      ["-c", `trap 'echo $? > ${path.join(dir, "r3-cccc.exit")}' EXIT; sleep 0.3; exit 4`],
      { detached: true, stdio: "ignore" },
    );
    const record = (id: string, pid?: number): TaskRecord => ({
      id,
      workspaceId: "ws-1",
      agentId: "a1",
      command: `cmd ${id}`,
      log: path.join(dir, `${id}.log`),
      pid,
      boot: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim(),
      startedAt: Date.now() - 1000,
      background: true,
    });
    fs.writeFileSync(path.join(dir, "r1-aaaa.exit"), "0\n");
    fs.writeFileSync(path.join(dir, "r1-aaaa.log"), "built\n");
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify([
        record("r1-aaaa", 999_999),
        record("r2-bbbb", 999_998),
        record("r3-cccc", live.pid),
      ]),
    );
    const { r, told, h } = runner(dir);
    r.restore();
    expect(told.map((t) => t.id)).toEqual(["r1-aaaa", "r2-bbbb"]);
    expect(told[0].text).toMatch(/exited with code 0/);
    expect(told[0].text).toContain("built");
    expect(told[1].text).toMatch(/cut off when the panel's server restarted/);
    await until(() => told.length === 3, "the one still running");
    expect(told[2]).toMatchObject({ id: "r3-cccc" });
    expect(told[2].text).toMatch(/exited with code 4/);
    // A new task's id does not take an old one's files.
    const text = await h.run({ command: "sleep 1", wait_seconds: 0 });
    expect(text).toMatch(/as task r4-/);
    r.close();
  });
});
