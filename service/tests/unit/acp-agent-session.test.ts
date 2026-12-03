import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AcpAgentSession } from "../../src/session/acp-agent";
import { CodebuddySession } from "../../src/session/codebuddy";
import { DshSession } from "../../src/session/dsh";
import { LocalHost } from "../../src/session/host";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import type { StreamEvent } from "../../src/session/claude";
import {
  effortLevelsForModel,
  findModelOption,
  modelOptions,
  onModelsChanged,
  setOfferedModels,
} from "../../src/config/presets";

type Params = Record<string, unknown>;
type Update = Record<string, unknown>;

const DSH_MODELS = ["deepseek-flash", "deepseek-v4-pro"].map((m) =>
  JSON.stringify(["deepseek-official", m]),
);

// dsh's options as session/new lists them: the models in a named group.
function dshOptions(model: string, effort: string) {
  return [
    {
      id: "model",
      category: "model",
      currentValue: model,
      options: [{ group: "deepseek-official", options: DSH_MODELS.map((value) => ({ value })) }],
    },
    {
      id: "reasoning_effort",
      category: "thought_level",
      currentValue: effort,
      options: ["off", "low", "high", "max"].map((value) => ({ value })),
    },
  ];
}

// An in-memory ACP agent: answers the session's requests from per-method
// handlers (a throw is a JSON-RPC error, its `data` kept), and lets a test
// stream updates into a running prompt. The recorded behaviour lives in
// tests/snap/dsh; these are the cases no recording shows.
class FakeAcp {
  written: RpcMessage[] = [];
  spawned: Array<{ command: string; args: string[] }> = [];
  private listeners: Array<(m: RpcMessage) => void> = [];
  private closers: Array<(r: string) => void> = [];
  private prompt: ((r: unknown) => void) | null = null;
  capabilities: Params = { sessionCapabilities: { resume: {}, close: {} } };
  model = JSON.stringify(["deepseek-official", "deepseek-v4-flash"]);
  effort = "high";
  handlers: Record<string, (p: Params) => unknown> = {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: this.capabilities }),
    "session/new": () => ({
      sessionId: "s1",
      configOptions: dshOptions(this.model, this.effort),
    }),
    "session/resume": () => ({ configOptions: dshOptions(this.model, this.effort) }),
    "session/set_config_option": (p) => {
      if (p.configId === "model") this.model = p.value as string;
      else this.effort = p.value as string;
      return { configOptions: dshOptions(this.model, this.effort) };
    },
    "session/prompt": () => new Promise((r) => (this.prompt = r)),
  };

  transport(command: string, args: string[]): Transport {
    this.spawned.push({ command, args });
    const listeners: Array<(m: RpcMessage) => void> = [];
    const closers: Array<(r: string) => void> = [];
    this.listeners = listeners;
    this.closers = closers;
    return {
      write: (m) => {
        this.written.push(m);
        if (m.method && m.id != null) void this.answer(m, listeners);
      },
      onMessage: (cb) => listeners.push(cb),
      onClose: (cb) => closers.push(cb),
      close: () => setTimeout(() => closers.splice(0).forEach((cb) => cb("exited")), 1),
    };
  }

  private async answer(m: RpcMessage, listeners: Array<(m: RpcMessage) => void>): Promise<void> {
    const handler = this.handlers[m.method!];
    let reply: RpcMessage;
    try {
      reply = { id: m.id, result: handler ? await handler((m.params ?? {}) as Params) : {} };
    } catch (e) {
      const { message, data } = e as Error & { data?: unknown };
      reply = { id: m.id, error: { code: -32603, message, ...(data ? { data } : {}) } };
    }
    for (const cb of listeners) cb(reply);
  }

  update(update: Update, sessionId = "s1"): void {
    for (const cb of this.listeners)
      cb({ method: "session/update", params: { sessionId, update } });
  }

  // The agent asks the client something; its answer is what the session wrote.
  ask(id: number, method: string, params: Params): void {
    for (const cb of this.listeners) cb({ id, method, params });
  }

  turn(updates: Update[], stopReason = "end_turn", usage?: Record<string, number>): void {
    for (const u of updates) this.update(u);
    this.end(stopReason, usage);
  }

  end(stopReason = "end_turn", usage?: Record<string, number>): void {
    this.prompt?.({ stopReason, ...(usage && { usage }) });
    this.prompt = null;
  }

  exit(): void {
    this.closers.splice(0).forEach((cb) => cb("dsh exited (1)"));
  }

  sent(method: string): Params[] {
    return this.written.filter((m) => m.method === method).map((m) => (m.params ?? {}) as Params);
  }

  prompts(): string[] {
    return this.sent("session/prompt").map((p) =>
      (p.prompt as Array<{ text: string }>).map((b) => b.text).join(""),
    );
  }
}

const message = (text: string, messageId?: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
  ...(messageId && { messageId }),
});
const thought = (text: string, messageId?: string) => ({
  sessionUpdate: "agent_thought_chunk",
  content: { type: "text", text },
  ...(messageId && { messageId }),
});
const call = (id: string, title: string, rawInput: Params, extra: Params = {}) => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  title,
  kind: "other",
  status: "in_progress",
  rawInput,
  ...extra,
});
const done = (id: string, text: string, status = "completed") => ({
  sessionUpdate: "tool_call_update",
  toolCallId: id,
  status,
  content: [{ type: "content", content: { type: "text", text } }],
});
const used = (n: number) => ({ sessionUpdate: "usage_update", used: n, size: 1000 });

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
}
const settle = async () => {
  await new Promise((r) => setTimeout(r, 5));
  await flush();
};

const TOOLS = {
  instructions: "Be brief.",
  tools: [{ name: "report", description: "", shape: {}, handler: () => Promise.resolve("") }],
};

let fake: FakeAcp;
beforeEach(() => {
  fake = new FakeAcp();
  AcpAgentSession.hooks = {
    transport: (_s, command, args) => fake.transport(command, args),
    mcpServer: () => ({ name: "panel", command: "node", args: [], env: [] }),
    timers: false,
  };
  process.env.AGENT_TEAM_DSH_EXECUTABLE = "/opt/dsh";
  process.env.AGENT_TEAM_CODEBUDDY_EXECUTABLE = "/opt/codebuddy";
});
afterEach(() => {
  AcpAgentSession.hooks = null;
  delete process.env.AGENT_TEAM_DSH_EXECUTABLE;
  delete process.env.AGENT_TEAM_CODEBUDDY_EXECUTABLE;
  setOfferedModels("dsh", []);
  setOfferedModels("codebuddy", []);
});

function watch<S extends AcpAgentSession>(s: S) {
  const events: StreamEvent[] = [];
  const states: string[] = [];
  s.on("event", (e: StreamEvent) => events.push(e));
  s.on("runState", (st: string) => states.push(st));
  return { s, events, states };
}
const dsh = (model = "dsh/deepseek-flash", effort: string | undefined = "low") =>
  watch(new DshSession({ cwd: "/tmp", backend: "dsh", model, effort }));
const codebuddy = (model = "codebuddy/default") =>
  watch(new CodebuddySession({ cwd: "/tmp", backend: "codebuddy", model }));
const kinds = (events: StreamEvent[]) => events.map((e) => e.kind);

describe("DshSession", () => {
  it("serves ACP from dsh's acp profile, sets model and effort as dsh names them, and maps a turn", async () => {
    const { s, events, states } = dsh();
    void s.send("hi");
    await flush();
    expect(fake.spawned).toEqual([{ command: "/opt/dsh", args: ["--profile", "acp"] }]);
    expect(fake.sent("session/new")[0]).toEqual({ cwd: "/tmp", mcpServers: [] });
    expect(fake.sent("session/set_config_option").map((p) => [p.configId, p.value])).toEqual([
      ["model", '["deepseek-official","deepseek-flash"]'],
      ["reasoning_effort", "low"],
    ]);
    fake.turn([
      call("c1", "bash", { command: "cat a.txt", description: "Show it" }),
      done("c1", "hello\n"),
      used(120),
      message("done", "m1"),
    ]);
    await flush();
    expect(kinds(events)).toEqual(["tool_use", "tool_result", "text_delta", "result"]);
    expect(events[0]).toMatchObject({ toolName: "Bash", toolUseId: "c1" });
    expect(events[0].content).toContain("cat a.txt");
    expect(events[1]).toMatchObject({ content: "hello", toolUseId: "c1" });
    expect(events.at(-1)).toMatchObject({ effort: "low", context: { tokens: 120, window: 1000 } });
    expect(states).toEqual(["working", "idle"]);
    expect(s.sessionId).toBe("s1");
    expect(s.usage.turns).toBe(1);
    expect(await s.getContextUsage()).toMatchObject({ totalTokens: 120, maxTokens: 1000 });
  });

  it("leaves a model and an effort the session already has, and an effort dsh does not offer", async () => {
    fake.model = DSH_MODELS[0];
    fake.effort = "low";
    const { s } = dsh();
    void s.send("hi");
    await flush();
    expect(fake.sent("session/set_config_option")).toEqual([]);
    fake.end();
    await flush();
    s.setEffort("xhigh");
    void s.send("again");
    await flush();
    expect(fake.sent("session/set_config_option")).toEqual([]);
  });

  it("asks dsh for a model it does not list as it is, and fails the turn on dsh's answer", async () => {
    fake.handlers["session/set_config_option"] = () => {
      throw new Error("Invalid params: unknown model");
    };
    const { s, events } = dsh("dsh/deepseek-v9");
    await s.send("hi");
    expect(fake.sent("session/set_config_option")[0]).toMatchObject({ value: "deepseek-v9" });
    expect(events).toEqual([
      { kind: "error", content: "[dsh error] Invalid params: unknown model" },
    ]);
    expect(s.isRunning).toBe(false);
  });

  it("gives the panel's tools as an MCP server and their instructions with the prompt, once a conversation", async () => {
    const { s } = dsh();
    s.setPanelTools(TOOLS);
    void s.send("go");
    await flush();
    expect(fake.sent("session/new")[0]).toMatchObject({ mcpServers: [{ name: "panel" }] });
    expect(fake.prompts()).toEqual([
      "<panel_instructions>\nBe brief.\n</panel_instructions>\n\ngo",
    ]);
    fake.turn([call("c1", "mcp__panel__report", { text: "x" }), done("c1", "ok")]);
    await flush();
    void s.send("more");
    await flush();
    expect(fake.prompts()[1]).toBe("more");
    fake.end();
    await flush();
    // A restarted server's session: the same conversation has them already.
    const restored = DshSession.fromState(s.getState());
    restored.setPanelTools(TOOLS);
    void restored.send("after");
    await flush();
    expect(fake.sent("session/resume")[0]).toMatchObject({
      sessionId: "s1",
      mcpServers: [{ name: "panel" }],
    });
    expect(fake.prompts()[2]).toBe("after");
    fake.end();
    await flush();
    // Changed ones are given again.
    restored.setPanelTools({ ...TOOLS, instructions: "Be thorough." });
    await settle();
    void restored.send("last");
    await flush();
    expect(fake.prompts()[3]).toContain("Be thorough.");
  });

  it("starts a new process for tools set while one runs: its MCP servers were named at its start", async () => {
    const { s } = dsh();
    void s.send("one");
    await flush();
    s.setPanelTools(TOOLS);
    expect(fake.spawned).toHaveLength(1);
    fake.end();
    await settle();
    void s.send("two");
    await flush();
    expect(fake.spawned).toHaveLength(2);
    expect(fake.sent("session/resume")[0]).toMatchObject({ mcpServers: [{ name: "panel" }] });
  });

  it("starts a message's text as a new paragraph after another message, a call or a thought", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.turn([
      message("one", "m1"),
      message("two", "m2"),
      call("c1", "glob", { pattern: "*.ts" }),
      done("c1", "a.ts"),
      message("thr", "m3"),
      message("ee", "m3"),
    ]);
    await flush();
    const text = events.filter((e) => e.kind === "text_delta").map((e) => e.content);
    expect(text.join("")).toBe("one\n\ntwo\n\nthree");
  });

  it("shows a thought that came whole without a time, each message's its own", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.turn([thought("first", "m1"), thought("second", "m2"), message("ok", "m2")]);
    await flush();
    const thoughts = events.filter((e) => e.kind === "thinking");
    expect(thoughts.map((e) => e.content)).toEqual(["first", "second"]);
    expect(thoughts.every((e) => e.durationMs === undefined)).toBe(true);
  });

  it("marks a command that exited non-zero as failed, though dsh completes its call", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.turn([
      call("c1", "bash", { command: "false" }),
      done("c1", "[exit code: 1]"),
      call("c2", "read", { file_path: "a.txt" }),
      done("c2", "see [exit code: 1]"),
    ]);
    await flush();
    const results = events.filter((e) => e.kind === "tool_result");
    expect(results.map((e) => e.isError ?? false)).toEqual([true, false]);
  });

  it("shows a tool that is none of Claude's by its name and arguments", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.turn([
      call("c1", "web_search", { query: "acp" }),
      done("c1", "found"),
      call("c2", "session_trace", {}),
      done("c2", ""),
    ]);
    await flush();
    const uses = events.filter((e) => e.kind === "tool_use");
    expect(uses[0]).toMatchObject({ toolName: "web_search" });
    expect(uses[0].content).toBe('**web_search**\n```json\n{\n  "query": "acp"\n}\n```');
    expect(uses[1].content).toBe("**session_trace**");
    expect(events.filter((e) => e.kind === "tool_result").map((e) => e.content)).toEqual([
      "found",
      "done",
    ]);
  });

  it("cancels the running prompt on Stop and closes its call as interrupted", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.update(call("c1", "bash", { command: "sleep 30" }));
    expect(await s.interrupt()).toBe(true);
    expect(s.interruptPending).toBe(true);
    expect(fake.sent("session/cancel")).toEqual([{ sessionId: "s1" }]);
    fake.turn([done("c1", "Error: tool call aborted", "failed")], "cancelled");
    await flush();
    expect(events.find((e) => e.kind === "tool_result")).toMatchObject({
      content: "Interrupted",
      isError: true,
    });
    expect(events.at(-1)).toMatchObject({ kind: "result", interrupted: true });
    expect(await s.interrupt()).toBe(false);
  });

  it("closes a call the agent left open when its turn ended", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.turn([call("c1", "bash", { command: "x" })]);
    await flush();
    expect(events.find((e) => e.kind === "tool_result")).toMatchObject({ content: "(no result)" });
  });

  it("takes a late update of a call an earlier turn closed for no new call", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.turn([call("c1", "bash", { command: "x" })]);
    await flush();
    void s.send("next");
    await flush();
    fake.turn([done("c1", "late output"), message("ok")]);
    await flush();
    expect(kinds(events)).toEqual(["tool_use", "tool_result", "result", "text_delta", "result"]);
  });

  it("goes on as a fresh conversation, told so, when dsh no longer has it", async () => {
    fake.handlers["session/resume"] = (p) => {
      throw new Error(`Invalid params: session is not resumable: ${p.sessionId as string}`);
    };
    const restored = DshSession.fromState({
      sessionId: "gone",
      config: { cwd: "/tmp", backend: "dsh", model: "dsh/deepseek-flash" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 3,
        duration_ms: 9,
      },
    });
    restored.config.panelInstructions = "gone 000000000000";
    restored.setPanelTools(TOOLS);
    const { events } = watch(restored);
    void restored.send("hi");
    await flush();
    expect(fake.sent("session/new")).toHaveLength(1);
    expect(restored.sessionId).toBe("s1");
    expect(restored.usage.turns).toBe(3);
    expect(events[0]).toMatchObject({ kind: "notice", level: "warning" });
    expect(events[0].content).toContain("dsh no longer has this conversation");
    expect(fake.prompts()[0]).toContain("<panel_instructions>");
  });

  it("asks again for a conversation another process still holds, and gives up in the end", async () => {
    let refusals = 2;
    const held = () =>
      Object.assign(new Error("Internal error"), {
        data: { details: 'session "s1" is already owned by an active write handle' },
      });
    fake.handlers["session/resume"] = () => {
      if (refusals-- > 0) throw held();
      return { configOptions: dshOptions(DSH_MODELS[0], "low") };
    };
    const state = {
      sessionId: "s1",
      config: { cwd: "/tmp", backend: "dsh" as const, model: "dsh/deepseek-flash", effort: "low" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    };
    const first = DshSession.fromState(state);
    void first.send("hi");
    await flush();
    expect(fake.sent("session/resume")).toHaveLength(3);
    expect(fake.prompts()).toEqual(["hi"]);
    fake.end();
    await flush();

    refusals = Infinity;
    const { s, events } = watch(DshSession.fromState(state));
    await s.send("hi");
    expect(fake.sent("session/resume")).toHaveLength(13);
    expect(events).toEqual([
      {
        kind: "error",
        content:
          '[dsh error] Internal error: session "s1" is already owned by an active write handle',
      },
    ]);
    expect(s.sessionId).toBe("s1");
  });

  it("fails the turn when dsh exits mid-turn and resumes on the next message", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.update(call("c1", "bash", { command: "x" }));
    fake.exit();
    await flush();
    expect(kinds(events)).toEqual(["tool_use", "tool_result", "error"]);
    expect(events.at(-1)).toMatchObject({ content: "[dsh error] dsh exited (1)" });
    expect(s.isRunning).toBe(false);
    void s.send("again");
    await flush();
    expect(fake.sent("session/resume")).toHaveLength(1);
  });

  it("ends the process on abort, the turn getting no terminal event", async () => {
    const { s, events, states } = dsh();
    void s.send("go");
    await flush();
    s.abort();
    await settle();
    expect(events).toEqual([]);
    expect(states).toEqual(["working", "idle"]);
    expect(s.isRunning).toBe(false);
  });

  it("allows a permission request once and refuses what a client would have to do itself", async () => {
    const { s } = dsh();
    void s.send("go");
    await flush();
    fake.ask(7, "session/request_permission", {
      options: [
        { optionId: "no", kind: "reject_once" },
        { optionId: "yes", kind: "allow_once" },
      ],
    });
    fake.ask(8, "fs/read_text_file", { path: "/etc/passwd" });
    await flush();
    const answers = fake.written.filter((m) => !m.method);
    expect(answers[0]).toEqual({
      id: 7,
      result: { outcome: { outcome: "selected", optionId: "yes" } },
    });
    expect(answers[1].id).toBe(8);
    expect(answers[1].error?.message).toContain("fs/read_text_file");
  });

  it("ignores updates of another session and those outside a prompt", async () => {
    const { s, events } = dsh();
    void s.send("go");
    await flush();
    fake.update(message("theirs"), "other");
    fake.turn([message("mine")]);
    await flush();
    fake.update(message("late"));
    await flush();
    expect(events.filter((e) => e.kind === "text_delta").map((e) => e.content)).toEqual(["mine"]);
  });
});

describe("CodebuddySession", () => {
  beforeEach(() => {
    fake.capabilities = { loadSession: true };
    fake.handlers["session/new"] = () => ({ sessionId: "s1" });
  });

  it("serves ACP from codebuddy with permissions bypassed and leaves its default model alone", async () => {
    const { s, events } = codebuddy();
    void s.send("hi");
    await flush();
    expect(fake.spawned).toEqual([
      { command: "/opt/codebuddy", args: ["--acp", "--permission-mode", "bypassPermissions"] },
    ]);
    expect(fake.sent("session/set_config_option")).toEqual([]);
    fake.turn([message("he"), message("llo")], "end_turn", { inputTokens: 9, outputTokens: 2 });
    await flush();
    expect(events.filter((e) => e.kind === "text_delta").map((e) => e.content)).toEqual([
      "he",
      "llo",
    ]);
    expect(s.usage).toMatchObject({ input_tokens: 9, output_tokens: 2 });
  });

  it("sets a named model through the session's model option", async () => {
    fake.handlers["session/new"] = () => ({
      sessionId: "s1",
      configOptions: [{ id: "model", currentValue: "auto", options: [{ value: "auto" }] }],
    });
    const { s } = codebuddy("codebuddy/glm-5");
    void s.send("hi");
    await flush();
    expect(fake.sent("session/set_config_option")[0]).toMatchObject({
      configId: "model",
      value: "glm-5",
    });
  });

  it("says how to sign in when CodeBuddy has no login", async () => {
    fake.handlers["session/new"] = () => {
      throw new Error("Authentication required");
    };
    const { s, events } = codebuddy();
    await s.send("hi");
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("error");
    expect(events[0].content).toContain("[codebuddy error] CodeBuddy is not signed in");
    expect(events[0].content).toContain("/login");
  });

  it("loads the conversation where the agent cannot resume it, showing none of the replay", async () => {
    fake.handlers["session/load"] = () => {
      fake.update(message("an old reply"));
      fake.update(call("old", "Bash", { command: "ls" }));
      return {};
    };
    const restored = CodebuddySession.fromState({
      sessionId: "s1",
      config: { cwd: "/tmp", backend: "codebuddy", model: "codebuddy/default" },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 1,
        duration_ms: 1,
      },
    });
    const { events } = watch(restored);
    void restored.send("again");
    await flush();
    expect(fake.sent("session/load")).toEqual([{ sessionId: "s1", cwd: "/tmp", mcpServers: [] }]);
    expect(fake.sent("session/resume")).toEqual([]);
    fake.turn([message("new")]);
    await flush();
    expect(kinds(events)).toEqual(["text_delta", "result"]);
  });

  it("renders a call by the tool name CodeBuddy adds to it, another by ACP's own fields", async () => {
    const { s, events } = codebuddy();
    void s.send("go");
    await flush();
    fake.turn([
      call("c1", "Run ls", { command: "ls" }, { _meta: { "codebuddy.ai/toolName": "Bash" } }),
      done("c1", "a.txt"),
      call("c2", "Fetch the page", {}, { kind: "fetch" }),
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "c2",
        status: "completed",
        content: [{ type: "diff", path: "a.txt", oldText: "x", newText: "y" }],
      },
      {
        sessionUpdate: "plan",
        entries: [
          { content: "look", status: "completed" },
          { content: "fix", status: "pending" },
        ],
      },
    ]);
    await flush();
    const uses = events.filter((e) => e.kind === "tool_use");
    expect(uses[0]).toMatchObject({ toolName: "Bash" });
    expect(uses[0].content).toContain("ls");
    expect(uses[1]).toMatchObject({ toolName: "Fetch the page", content: "**Fetch the page**" });
    const results = events.filter((e) => e.kind === "tool_result");
    expect(results[1]).toMatchObject({ isMarkdown: true });
    expect(results[1].content).toContain("--- a.txt\n- x\n+ y");
    expect(events.find((e) => e.kind === "notice")?.content).toBe(
      "**Plan**\n- [x] look\n- [ ] fix",
    );
  });
});

describe("LocalHost", () => {
  it("creates and restores dsh and CodeBuddy sessions by their backend", () => {
    const host = new LocalHost("local", "Local");
    const a = host.createSession("a", { cwd: "/tmp", backend: "dsh", model: "dsh/deepseek-flash" });
    const b = host.createSession("b", {
      cwd: "/tmp",
      backend: "codebuddy",
      model: "codebuddy/default",
    });
    expect(a).toBeInstanceOf(DshSession);
    expect(b).toBeInstanceOf(CodebuddySession);
    a.sessionId = "kept";
    const restored = host.restoreSession("a", a.getState());
    expect(restored).toBeInstanceOf(DshSession);
    expect(restored.sessionId).toBe("kept");
    expect(host.restoreSession("b", b.getState())).toBeInstanceOf(CodebuddySession);
  });
});

describe("the models an ACP agent offers", () => {
  const listed = (backend: string) =>
    modelOptions()
      .filter((m) => m.backend === backend)
      .map((m) => m.id);

  it("lists dsh's models as its session names them, with the levels of the one it runs on", async () => {
    // As dsh 0.2.2 lists them: named, in a named group.
    fake.handlers["session/new"] = () => ({
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: '["deepseek-official","deepseek-v5"]',
          options: [
            {
              group: "deepseek-official",
              name: "DeepSeek",
              options: [
                { value: '["deepseek-official","deepseek-v5"]', name: "DeepSeek-V5" },
                { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
              ],
            },
          ],
        },
        {
          id: "reasoning_effort",
          category: "thought_level",
          currentValue: "high",
          options: [{ value: "off" }, { value: "high" }],
        },
      ],
    });
    expect(listed("dsh")).toEqual(["dsh/deepseek-v4-pro", "dsh/deepseek-flash"]);
    const { s } = dsh("dsh/deepseek-v5", undefined);
    void s.send("hi");
    await flush();
    expect(listed("dsh")).toEqual(["dsh/deepseek-v5", "dsh/deepseek-flash"]);
    expect(findModelOption("dsh/deepseek-v5")).toEqual({
      id: "dsh/deepseek-v5",
      label: "DeepSeek-V5",
      backend: "dsh",
      effortLevels: ["off", "high"],
    });
    // The other keeps what the hand-kept list says of it.
    expect(findModelOption("dsh/deepseek-flash")?.label).toBe("DeepSeek V4.1 Flash");
    expect(effortLevelsForModel("dsh/deepseek-flash")).toEqual(["off", "low", "high", "max"]);
  });

  it("lists CodeBuddy's models next to the one it is itself set to", async () => {
    fake.handlers["session/new"] = () => ({
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          currentValue: "auto",
          options: [{ value: "auto", name: "Auto" }, { value: "glm-5" }],
        },
      ],
    });
    const { s } = codebuddy();
    void s.send("hi");
    await flush();
    expect(listed("codebuddy")).toEqual(["codebuddy/auto", "codebuddy/glm-5", "codebuddy/default"]);
    // Its options name no effort: nothing is said of the model's levels.
    expect(findModelOption("codebuddy/auto")).toEqual({
      id: "codebuddy/auto",
      label: "Auto",
      backend: "codebuddy",
    });
    expect(effortLevelsForModel("codebuddy/auto")).toEqual([]);
  });

  // dsh 0.2.2 lists the model a new session starts at (its shipped default,
  // gone from its catalog) only until the session is moved off it.
  const value = (id: string) => JSON.stringify(["deepseek-official", id]);
  const asDsh = () => {
    const options = (current: string) => [
      {
        id: "model",
        category: "model",
        currentValue: value(current),
        options: [
          {
            group: "deepseek-official",
            name: "DeepSeek",
            options: [
              ...(current === "deepseek-v4-flash"
                ? [{ value: value(current), name: current }]
                : []),
              { value: value("deepseek-flash"), name: "DeepSeek-V4.1-Flash" },
              { value: value("deepseek-v4-pro"), name: "DeepSeek-V4-Pro" },
            ],
          },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
        options: ["off", "low", "high", "max"].map((v) => ({ value: v })),
      },
    ];
    let current = "deepseek-v4-flash";
    fake.handlers["session/new"] = () => {
      current = "deepseek-v4-flash";
      return { sessionId: "s1", configOptions: options(current) };
    };
    fake.handlers["session/set_config_option"] = (p) => {
      if (p.configId === "model") current = (JSON.parse(p.value as string) as string[])[1];
      return { configOptions: options(current) };
    };
  };

  it("says what dsh offers once the session stands at its model, not what it started at", async () => {
    asDsh();
    const lists: string[][] = [];
    const off = onModelsChanged(() => lists.push(listed("dsh")));
    try {
      void dsh("dsh/deepseek-flash").s.send("hi");
      await flush();
      void dsh("dsh/deepseek-v4-pro").s.send("hi");
      await flush();
      // Once, at the first session; the second finds nothing new but its model's levels.
      expect(lists[0]).toEqual(["dsh/deepseek-flash", "dsh/deepseek-v4-pro"]);
      expect(lists.flat()).not.toContain("dsh/deepseek-v4-flash");
      expect(lists).toHaveLength(2);
      const again = lists.length;
      void dsh("dsh/deepseek-flash").s.send("hi");
      await flush();
      expect(lists).toHaveLength(again);
    } finally {
      off();
    }
  });

  it("lists the model dsh starts at while a session stays on it", async () => {
    asDsh();
    void dsh("dsh/deepseek-v4-flash", undefined).s.send("hi");
    await flush();
    expect(listed("dsh")).toEqual([
      "dsh/deepseek-v4-flash",
      "dsh/deepseek-flash",
      "dsh/deepseek-v4-pro",
    ]);
    void dsh("dsh/deepseek-flash").s.send("hi");
    await flush();
    // Off the picker again, and still known to the agent that runs on it.
    expect(listed("dsh")).toEqual(["dsh/deepseek-flash", "dsh/deepseek-v4-pro"]);
    expect(findModelOption("dsh/deepseek-v4-flash")).toMatchObject({
      label: "deepseek-v4-flash",
      effortLevels: ["off", "low", "high", "max"],
    });
    // Its own session's next turn lists it again: that says where the session
    // stands, not what dsh offers.
    let told = 0;
    const off = onModelsChanged(() => told++);
    void dsh("dsh/deepseek-v4-flash", undefined).s.send("hi");
    await flush();
    off();
    expect(listed("dsh")).toEqual(["dsh/deepseek-flash", "dsh/deepseek-v4-pro"]);
    expect(told).toBe(0);
  });

  it("says what dsh offers though it refuses the session's model", async () => {
    asDsh();
    fake.handlers["session/set_config_option"] = () => {
      throw new Error("Invalid params: unknown model");
    };
    const { s, events } = dsh("dsh/deepseek-v9");
    await s.send("hi");
    expect(kinds(events)).toEqual(["error"]);
    expect(listed("dsh")).toEqual([
      "dsh/deepseek-v4-flash",
      "dsh/deepseek-flash",
      "dsh/deepseek-v4-pro",
    ]);
  });

  it("takes what the agent says it offers in the middle of a turn", async () => {
    asDsh();
    const { s } = dsh("dsh/deepseek-flash");
    void s.send("hi");
    await flush();
    fake.update({
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: value("deepseek-v5"),
          options: [{ value: value("deepseek-v5"), name: "DeepSeek-V5" }],
        },
      ],
    });
    await flush();
    expect(listed("dsh")).toEqual(["dsh/deepseek-v5"]);
  });

  // A session whose every answer carries these options.
  const answering = (configOptions: unknown[]) => {
    fake.handlers["session/new"] = () => ({ sessionId: "s1", configOptions });
    fake.handlers["session/set_config_option"] = () => ({ configOptions });
  };

  it("knows where a session stands by its model option alone, where the agent names no effort", async () => {
    const at = (current: string, ...more: string[]) =>
      answering([
        {
          id: "model",
          category: "model",
          currentValue: value(current),
          options: [...more, "deepseek-flash"].map((m) => ({ value: value(m) })),
        },
      ]);
    const turn = async (model: string) => {
      void dsh(model, undefined).s.send("hi");
      await flush();
    };
    at("deepseek-v4-flash", "deepseek-v4-flash");
    await turn("dsh/deepseek-v4-flash");
    expect(listed("dsh")).toEqual(["dsh/deepseek-v4-flash", "dsh/deepseek-flash"]);
    at("deepseek-flash");
    await turn("dsh/deepseek-flash");
    at("deepseek-v4-flash", "deepseek-v4-flash");
    await turn("dsh/deepseek-v4-flash");
    expect(listed("dsh")).toEqual(["dsh/deepseek-flash"]);
  });

  it("says nothing of a start cut off before the session stood at its model", async () => {
    asDsh();
    fake.handlers["session/set_config_option"] = () => new Promise(() => {});
    let told = 0;
    const off = onModelsChanged(() => told++);
    const { s } = dsh("dsh/deepseek-flash");
    void s.send("hi");
    await flush();
    s.abort();
    await settle();
    off();
    expect(told).toBe(0);
    expect(listed("dsh")).not.toContain("dsh/deepseek-v4-flash");
  });

  it("keeps what dsh offered when a list names only the model the session stands at", async () => {
    asDsh();
    void dsh("dsh/deepseek-v4-flash", undefined).s.send("hi");
    await flush();
    void dsh("dsh/deepseek-flash").s.send("hi");
    await flush();
    fake.update({
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: value("deepseek-v4-flash"),
          options: [{ value: value("deepseek-v4-flash"), name: "deepseek-v4-flash" }],
        },
      ],
    });
    await flush();
    expect(listed("dsh")).toEqual(["dsh/deepseek-flash", "dsh/deepseek-v4-pro"]);
    expect(findModelOption("dsh/deepseek-v4-flash")?.label).toBe("deepseek-v4-flash");
  });

  it("takes a model back from a CodeBuddy session standing at it: CodeBuddy lists what it offers", async () => {
    const at = (current: string, ...models: string[]) =>
      answering([
        { id: "model", currentValue: current, options: models.map((m) => ({ value: m })) },
      ]);
    const turn = async (model: string) => {
      void codebuddy(model).s.send("hi");
      await flush();
    };
    at("glm-5", "auto", "glm-5");
    await turn("codebuddy/glm-5");
    at("auto", "auto");
    await turn("codebuddy/auto");
    expect(listed("codebuddy")).toEqual(["codebuddy/auto", "codebuddy/default"]);
    at("glm-5", "auto", "glm-5");
    await turn("codebuddy/glm-5");
    expect(listed("codebuddy")).toEqual(["codebuddy/auto", "codebuddy/glm-5", "codebuddy/default"]);
  });

  it("keeps the list a backend offered when a later session's options name no models", async () => {
    setOfferedModels("dsh", [{ id: "dsh/deepseek-v5", label: "DeepSeek-V5", backend: "dsh" }]);
    answering([{ id: "reasoning_effort", category: "thought_level", currentValue: "high" }]);
    void dsh().s.send("hi");
    await flush();
    expect(listed("dsh")).toEqual(["dsh/deepseek-v5"]);
    // A model option that lists nothing.
    answering([{ id: "model", category: "model", currentValue: "", options: [] }]);
    void dsh().s.send("hi");
    await flush();
    expect(listed("dsh")).toEqual(["dsh/deepseek-v5"]);
  });

  it("lists no model for a choice without a value", async () => {
    const v5 = value("deepseek-v5");
    answering([
      {
        id: "model",
        category: "model",
        currentValue: v5,
        options: [{ name: "DeepSeek" }, { value: v5, name: "DeepSeek-V5" }],
      },
    ]);
    void dsh("dsh/deepseek-v5", undefined).s.send("hi");
    await flush();
    expect(listed("dsh")).toEqual(["dsh/deepseek-v5"]);
  });
});
