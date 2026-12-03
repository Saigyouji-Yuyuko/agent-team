import { createHash } from "crypto";
import { EventEmitter } from "events";
import {
  ContextUsage,
  RunState,
  SessionConfig,
  SessionState,
  StreamEvent,
  UsageStats,
  fenced,
  formatToolUse,
} from "./claude";
import { AppServerClient, RpcRequestError, type Transport } from "./codex-rpc";
import {
  spawnAcp,
  type ConfigOption,
  type PromptResponse,
  type PromptUsage,
  type SessionResponse,
  type SessionUpdate,
  type ToolCall,
} from "./acp";
import { PanelMcpSocket, type StdioServer } from "./panel-mcp";
import type { PanelToolset } from "../project/tools";
import { acpOffer, defaultEffortForModel, setOfferedModels, type Backend } from "../config/presets";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

// What tells one ACP agent's CLI from another's; the session is the same.
export interface AcpAgent {
  // As errors name it: "[dsh error] …".
  name: string;
  // The command serving ACP on its stdio.
  command(): { command: string; args: string[] };
  // The model as the agent's model option takes it, among the values it
  // offers; none leaves the agent's own choice.
  modelValue(model: string, offered: string[]): string | undefined;
  // The model id in a value of the model option, where it is not the value.
  modelId?: (value: string) => string;
  // The model option lists the model a session stands at whether or not
  // the agent offers it.
  listsStanding?: boolean;
  // A resume's error saying the agent no longer has the conversation.
  lost?: RegExp;
  // A resume's error saying another process still holds the conversation.
  held?: RegExp;
  // An error of the agent's as the user should read it.
  explain?(message: string): string | undefined;
  // A call as the Claude tool it matches, so it renders alike.
  tool?(call: ToolCall): { name: string; input: Obj } | undefined;
  // A call the agent reports completed whose result says it failed.
  failed?(call: ToolCall, result: string): boolean;
}

export const ACP_TIMINGS = { heldRetryMs: 500, heldTries: 10 };

interface Call {
  startedAt: number;
  // Its title as first shown: an update names only what changed.
  shown: ToolCall;
  done: boolean;
}

// A session of an agent that speaks plain ACP v1 (acp.ts): one long-lived
// process per session holding one conversation, started on the first
// message and resumed by id after a restart. A turn is one session/prompt;
// Stop is session/cancel. Model and effort are the session's `model` and
// `thought_level` config options. The agent runs with every tool permitted,
// as the other backends' do; the panel's tools reach it as an MCP server
// (panel-mcp.ts), their instructions with the prompt. The recorded cases are
// in tests/snap/dsh.
export class AcpAgentSession extends EventEmitter {
  sessionId: string | null = null;
  config: SessionConfig;
  usage: UsageStats = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    turns: 0,
    duration_ms: 0,
  };

  // Replaced by the tests and the recorder: the connection a session opens,
  // the panel's MCP server it names, and whether it waits before it asks
  // again for a conversation another process still holds.
  static hooks: {
    transport?: (session: AcpAgentSession, command: string, args: string[]) => Transport;
    mcpServer?: (session: AcpAgentSession) => StdioServer;
    timers?: boolean;
  } | null = null;

  private client: AppServerClient | null = null;
  private connecting: Promise<AppServerClient> | null = null;
  private mcp: PanelMcpSocket | null = null;
  private panelTools: PanelToolset | null = null;
  // The process started without the tools the session has now.
  private stale = false;
  private capabilities: Obj = {};
  private options: ConfigOption[] = [];

  private busy = false;
  private generation = 0;
  private turnStartedAt = 0;
  private interruptRequested = false;
  private prompting = false;
  private textEmitted = false;
  private afterText = false;
  private textMessage: string | undefined;
  private thinking = "";
  private thinkingChunks = 0;
  private thinkingSince = 0;
  private thinkingMs = 0;
  private thoughtMessage: string | undefined;
  private context: ContextUsage | undefined;
  // Every call of the process, by id: an update of one a turn closed may
  // still come during a later turn.
  private calls = new Map<string, Call>();
  private state: RunState = "idle";

  constructor(
    protected agent: AcpAgent,
    config: SessionConfig,
  ) {
    super();
    this.config = config;
  }

  get isRunning(): boolean {
    return this.busy;
  }

  get runState(): RunState {
    return this.state;
  }

  get effectiveEffort(): string | null {
    return (
      this.config.effort ?? (this.config.model ? defaultEffortForModel(this.config.model) : null)
    );
  }

  get interruptPending(): boolean {
    return this.interruptRequested;
  }

  setEffort(level: string): void {
    this.config.effort = level;
  }

  setModel(model: string, effort: string | undefined): void {
    this.config.model = model;
    this.config.effort = effort;
  }

  // The agent runs on its own login.
  setProviderEnv(env: Record<string, string> | undefined): void {
    this.config.providerEnv = env;
  }

  // MCP servers are named when a session starts or resumes: a process
  // started with other tools is replaced before the next turn.
  setPanelTools(tools: PanelToolset | null): void {
    this.panelTools = tools;
    if (!this.client) return;
    if (this.busy) this.stale = true;
    else this.closeProcess();
  }

  getState(): SessionState {
    return { sessionId: this.sessionId, config: { ...this.config }, usage: { ...this.usage } };
  }

  protected restore(state: SessionState): this {
    this.sessionId = state.sessionId;
    this.usage = { ...state.usage };
    return this;
  }

  getContextUsage(): Promise<Record<string, unknown> | null> {
    const c = this.context;
    if (!c) return Promise.resolve(null);
    return Promise.resolve({
      totalTokens: c.tokens,
      maxTokens: c.window,
      percentage: (c.tokens / c.window) * 100,
      model: this.config.model,
    });
  }

  // --- process ---------------------------------------------------------------

  private connect(): Promise<AppServerClient> {
    if (this.client && !this.client.closed && !this.connecting) {
      return Promise.resolve(this.client);
    }
    if (!this.connecting) {
      const opening = this.open();
      this.connecting = opening;
      void opening
        .finally(() => {
          if (this.connecting === opening) this.connecting = null;
        })
        .catch(() => {});
    }
    return this.connecting;
  }

  private async open(): Promise<AppServerClient> {
    const { command, args } = this.agent.command();
    const transport =
      AcpAgentSession.hooks?.transport?.(this, command, args) ??
      spawnAcp({
        command,
        args,
        cwd: this.config.cwd,
        label: this.agent.name,
        ...(this.config.providerEnv && { env: { ...process.env, ...this.config.providerEnv } }),
      });
    const client: AppServerClient = new AppServerClient(transport, {
      notification: (method, params) => {
        if (client === this.client) this.onNotification(method, params);
      },
      request: (method, params) =>
        client === this.client
          ? this.onRequest(method, params)
          : Promise.reject(new Error(`This session's ${this.agent.name} is shutting down.`)),
      close: (reason) => this.onClose(client, reason),
    });
    this.client = client;
    this.stale = false;
    const replaced = () => new Error(`${this.agent.name} was replaced while starting.`);
    try {
      const init = await client.request<Obj>("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "agent-team", version: "0" },
      });
      if (client !== this.client) throw replaced();
      this.capabilities = obj(init?.agentCapabilities);
      const params = { cwd: this.config.cwd, mcpServers: await this.mcpServers() };
      if (client !== this.client) throw replaced();
      let res: SessionResponse | null = null;
      if (this.sessionId) res = await this.resume(client, params);
      if (!this.sessionId) {
        res = await client.request<SessionResponse>("session/new", params);
        if (client !== this.client) throw replaced();
        if (!res?.sessionId) throw new Error(`${this.agent.name} started no session`);
        this.sessionId = res.sessionId;
      }
      if (client !== this.client) throw replaced();
      this.options = [];
      this.noteConfig(res?.configOptions);
    } catch (e) {
      if (this.client === client) this.closeProcess();
      else client.close();
      throw e;
    }
    return client;
  }

  // The conversation in a new process: resumed where the agent can, else
  // loaded, whose replay is no turn's and is not shown. One the agent no
  // longer has goes on as a fresh one; one another process still holds
  // (ours, on its way out) is asked for again.
  private async resume(client: AppServerClient, params: Obj): Promise<SessionResponse | null> {
    const resumable = !!obj(this.capabilities.sessionCapabilities).resume;
    const method = resumable || !this.capabilities.loadSession ? "session/resume" : "session/load";
    for (let tries = 1; ; tries++) {
      try {
        return await client.request<SessionResponse>(method, {
          sessionId: this.sessionId,
          ...params,
        });
      } catch (e) {
        const message = errorText(e);
        if (client !== this.client) throw e;
        if (this.agent.lost?.test(message)) {
          this.sessionId = null;
          this.config.panelInstructions = undefined;
          this.emit("event", {
            kind: "notice",
            level: "warning",
            content: `${this.agent.name} no longer has this conversation; it goes on as a fresh one without the earlier messages.`,
          });
          return null;
        }
        if (!this.agent.held?.test(message) || tries >= ACP_TIMINGS.heldTries) throw e;
        if (AcpAgentSession.hooks?.timers !== false) {
          await new Promise((r) => setTimeout(r, ACP_TIMINGS.heldRetryMs));
        }
        if (client !== this.client) throw e;
      }
    }
  }

  private async mcpServers(): Promise<StdioServer[]> {
    if (!this.panelTools) return [];
    const stand = AcpAgentSession.hooks?.mcpServer?.(this);
    if (stand) return [stand];
    if (!this.mcp) {
      const mcp = new PanelMcpSocket(() => this.panelTools);
      this.mcp = mcp;
      await mcp.listen();
    }
    return [this.mcp.command("panel")];
  }

  private closeProcess(): void {
    const client = this.client;
    this.client = null;
    this.connecting = null;
    this.stale = false;
    this.mcp?.close();
    this.mcp = null;
    this.calls.clear();
    client?.close();
  }

  private onClose(client: AppServerClient, reason: string): void {
    if (client !== this.client) return;
    const busy = this.busy;
    if (busy) {
      this.flushThought();
      this.closeOpen("(stopped)");
    }
    this.closeProcess();
    if (busy) this.endTurn({ kind: "error", content: this.error(reason) });
  }

  // Every tool runs unasked, as the other backends' do: a permission
  // request is allowed once. The client has no file system or terminal of
  // its own to lend.
  private onRequest(method: string, params: Obj): Promise<unknown> {
    if (method === "session/request_permission") {
      const options = Array.isArray(params.options) ? params.options.map(obj) : [];
      const allow = options.find((o) => o.kind === "allow_once") ?? options[0];
      return Promise.resolve(
        allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } },
      );
    }
    return Promise.reject(new Error(`agent-team does not answer ${method}`));
  }

  private noteConfig(options: ConfigOption[] | undefined): void {
    if (options?.length) this.options = options;
  }

  // The models the agent offers are the picker's list for it, told once the
  // session stands at its own model: dsh lists the model a new session
  // starts at only until the session is moved off it. With them the effort
  // levels of that model, where the options name any.
  private offerModels(): void {
    const model = this.option("model", "model");
    const choices = model ? optionChoices(model) : [];
    if (!model || !choices.length) return;
    const effort = this.option("thought_level", "thought_level", "reasoning_effort");
    const backend = this.agent.name as Backend;
    const offer = acpOffer(backend, choices, this.agent.modelId, {
      value: model.currentValue,
      levels: effort && optionValues(effort),
      listedAnyway: this.agent.listsStanding,
    });
    // An empty list would forget the backend.
    if (offer.length) setOfferedModels(backend, offer);
  }

  private option(category: string, ...ids: string[]): ConfigOption | undefined {
    return (
      this.options.find((o) => o.category === category) ??
      this.options.find((o) => ids.includes(o.id))
    );
  }

  // Model first: the levels the effort option offers are the model's.
  private async applyConfig(client: AppServerClient): Promise<void> {
    const set = async (option: ConfigOption, value: string) => {
      const res = await client.request<SessionResponse>("session/set_config_option", {
        sessionId: this.sessionId,
        configId: option.id,
        value,
      });
      this.noteConfig(res?.configOptions);
    };
    try {
      const model = this.option("model", "model");
      const wanted =
        model && this.config.model
          ? this.agent.modelValue(this.config.model, optionValues(model))
          : undefined;
      if (model && wanted && wanted !== model.currentValue) await set(model, wanted);
      const effort = this.option("thought_level", "thought_level", "reasoning_effort");
      const level = this.effectiveEffort;
      if (
        effort &&
        level &&
        level !== effort.currentValue &&
        optionValues(effort).includes(level)
      ) {
        await set(effort, level);
      }
    } finally {
      // Also where the agent refused the model: the picker then shows what
      // it takes. Not of a start that was cut off: the session stands
      // where the agent put it.
      if (client === this.client) this.offerModels();
    }
  }

  // --- turns -----------------------------------------------------------------

  async send(message: string): Promise<void> {
    if (this.busy) throw new Error("Session is busy");
    this.generation++;
    const generation = this.generation;
    this.busy = true;
    this.turnStartedAt = Date.now();
    this.interruptRequested = false;
    this.textEmitted = false;
    this.afterText = false;
    this.textMessage = undefined;
    this.thinking = "";
    this.setState("working");
    try {
      if (this.stale) this.closeProcess();
      const client = await this.connect();
      if (generation !== this.generation) return;
      await this.applyConfig(client);
      if (generation !== this.generation) return;
      if (this.interruptRequested) {
        this.endTurn({ kind: "result", content: "", interrupted: true });
        return;
      }
      // The agent takes no instructions beside its own system prompt: the
      // panel's go with the prompt, whenever they or the conversation
      // changed.
      const instructions = this.panelTools?.instructions;
      const given = instructions && `${this.sessionId} ${hash(instructions)}`;
      const fresh = given && given !== this.config.panelInstructions ? instructions : undefined;
      const text = fresh
        ? `<panel_instructions>\n${fresh}\n</panel_instructions>\n\n${message}`
        : message;
      this.prompting = true;
      const res = await client.request<PromptResponse>("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      });
      if (client === this.client) this.countUsage(res?.usage);
      if (generation !== this.generation) return;
      if (fresh) this.config.panelInstructions = given;
      this.completeTurn(res ?? { stopReason: "end_turn" });
    } catch (e) {
      if (generation !== this.generation) return;
      if (this.busy) this.failTurn(this.error(errorText(e)));
    }
  }

  // Stops the running turn; the process lives on. False when none runs.
  interrupt(): Promise<boolean> {
    if (!this.busy) return Promise.resolve(false);
    this.interruptRequested = true;
    if (this.prompting && this.client) {
      this.client.notify("session/cancel", { sessionId: this.sessionId });
    }
    return Promise.resolve(true);
  }

  // Ends the process and the turn, which gets no terminal event: the
  // workspace closes its message itself.
  abort(): void {
    this.generation++;
    this.closeProcess();
    if (this.busy) this.endTurn();
  }

  private setState(next: RunState): void {
    if (next === this.state) return;
    this.state = next;
    this.emit("runState", next);
  }

  private completeTurn(res: PromptResponse): void {
    this.prompting = false;
    this.flushThought();
    const u = res.usage ?? {};
    const stopped = res.stopReason === "cancelled";
    if (stopped) this.closeOpen(this.interruptRequested ? "Interrupted" : "(stopped)");
    // Nothing of the agent's runs once it answers: a call it left open will
    // not complete.
    else this.closeOpen("(no result)", false);
    const notes: Record<string, string> = {
      max_tokens: "The reply hit the model's output limit.",
      max_turn_requests: `The turn hit ${this.agent.name}'s limit of model requests.`,
    };
    if (stopped && !this.interruptRequested) {
      this.endTurn({ kind: "error", content: this.error("The turn was cancelled.") });
    } else if (res.stopReason === "refusal") {
      this.endTurn({ kind: "error", content: this.error("The model refused to go on.") });
    } else {
      if (notes[res.stopReason]) {
        this.emit("event", { kind: "notice", level: "warning", content: notes[res.stopReason] });
      }
      this.endTurn({
        kind: "result",
        content: "",
        ...(this.context && { context: this.context }),
        ...(this.effectiveEffort && { effort: this.effectiveEffort }),
        ...(u.thoughtTokens && {
          thinking: { tokens: u.thoughtTokens, durationMs: this.thinkingMs },
        }),
        ...(stopped && { interrupted: true }),
      });
    }
  }

  private countUsage(u: PromptUsage | undefined): void {
    this.usage.input_tokens += u?.inputTokens ?? 0;
    this.usage.output_tokens += u?.outputTokens ?? 0;
    this.usage.cache_read_tokens += u?.cachedReadTokens ?? 0;
    this.usage.cache_creation_tokens += u?.cachedWriteTokens ?? 0;
  }

  // busy clears before the terminal event: the workspace moves its queue on
  // it and checks isRunning.
  private endTurn(terminal?: StreamEvent): void {
    this.busy = false;
    this.prompting = false;
    this.interruptRequested = false;
    this.usage.turns++;
    this.usage.duration_ms += Date.now() - this.turnStartedAt;
    this.thinkingMs = 0;
    if (terminal) this.emit("event", terminal);
    this.setState("idle");
    if (this.stale && this.client) this.closeProcess();
  }

  private failTurn(content: string): void {
    this.flushThought();
    this.closeOpen("(stopped)");
    this.endTurn({ kind: "error", content });
  }

  private error(message: string): string {
    return `[${this.agent.name} error] ${this.agent.explain?.(message) ?? message}`;
  }

  // --- updates ---------------------------------------------------------------

  private onNotification(method: string, params: Obj): void {
    if (method !== "session/update") return;
    if (this.sessionId && params.sessionId !== this.sessionId) return;
    const u = params.update as SessionUpdate;
    if (u.sessionUpdate === "config_option_update") {
      this.noteConfig(u.configOptions);
      this.offerModels();
      return;
    }
    // The context after each model call; a prompt's usage, where the agent
    // gives one, sums the turn's calls and is no context figure.
    if (u.sessionUpdate === "usage_update") {
      if (u.used && u.size) this.context = { tokens: u.used, window: u.size };
      return;
    }
    if (!this.prompting) return;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        this.text(str(u.content?.text), u.messageId);
        break;
      case "agent_thought_chunk":
        this.thought(str(u.content?.text), u.messageId);
        break;
      case "tool_call":
      case "tool_call_update":
        this.toolCall(u);
        break;
      case "plan": {
        const lines = u.entries.map(
          (e) => `- [${e.status === "completed" ? "x" : " "}] ${e.content}`,
        );
        if (lines.length) {
          this.flushThought();
          this.emit("event", {
            kind: "notice",
            level: "info",
            content: `**Plan**\n${lines.join("\n")}`,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  // A message comes in pieces or whole: text after a tool call, a thought
  // or another message's is a new paragraph.
  private text(delta: string, messageId: string | undefined): void {
    if (!delta) return;
    this.flushThought();
    const other = messageId !== undefined && messageId !== this.textMessage;
    let content = delta;
    if (this.textEmitted && (!this.afterText || other)) content = "\n\n" + content.trimStart();
    this.textEmitted = true;
    this.afterText = true;
    this.textMessage = messageId;
    this.emit("event", { kind: "text_delta", content });
  }

  private thought(delta: string, messageId: string | undefined): void {
    if (!delta) return;
    if (this.thinking && messageId !== this.thoughtMessage) this.flushThought();
    if (!this.thinking) {
      this.thinkingSince = Date.now();
      this.thinkingChunks = 0;
    }
    this.thinking += delta;
    this.thinkingChunks++;
    this.thoughtMessage = messageId;
    this.afterText = false;
    this.emit("event", { kind: "thinking_delta", content: delta });
  }

  // A thought that came whole says nothing of how long it took.
  private flushThought(): void {
    const thought = this.thinking.trim();
    this.thinking = "";
    if (!thought) return;
    const durationMs = Date.now() - this.thinkingSince;
    this.thinkingMs += durationMs;
    this.emit("event", {
      kind: "thinking",
      content: thought,
      ...(this.thinkingChunks > 1 && { durationMs }),
    });
  }

  private toolCall(u: ToolCall): void {
    let call = this.calls.get(u.toolCallId);
    if (!call) {
      this.flushThought();
      this.afterText = false;
      call = {
        startedAt: Date.now(),
        shown: { toolCallId: u.toolCallId, title: u.title },
        done: false,
      };
      this.calls.set(u.toolCallId, call);
      this.emit("event", {
        ...this.toolUse(u),
        toolUseId: u.toolCallId,
        startedAt: call.startedAt,
      });
    }
    if (call.done || (u.status !== "completed" && u.status !== "failed")) return;
    call.done = true;
    // Stop fails the running call.
    const stopped = this.interruptRequested && u.status === "failed";
    const result: StreamEvent = stopped
      ? { kind: "tool_result", content: "Interrupted", isError: true }
      : toolResult(u);
    if (!result.isError && this.agent.failed?.({ ...call.shown, ...u }, result.content)) {
      result.isError = true;
    }
    this.emit("event", {
      ...result,
      toolUseId: u.toolCallId,
      durationMs: Date.now() - call.startedAt,
    });
  }

  private toolUse(u: ToolCall): StreamEvent {
    const known = this.agent.tool?.(u);
    if (known) {
      return {
        kind: "tool_use",
        toolName: known.name,
        content: formatToolUse({ name: known.name, input: known.input }),
      };
    }
    const title = u.title?.trim().split("\n")[0] ?? "";
    const name =
      title && title.length <= 60 ? title : u.kind && u.kind !== "other" ? u.kind : "tool";
    const input = obj(u.rawInput);
    const head = title && title !== name ? `**${name}** ${title}` : `**${name}**`;
    return {
      kind: "tool_use",
      toolName: name,
      content: Object.keys(input).length
        ? `${head}\n${fenced(JSON.stringify(input, null, 2), "json")}`
        : head,
    };
  }

  private closeOpen(content: string, isError = true): void {
    for (const [id, call] of this.calls) {
      if (call.done) continue;
      call.done = true;
      this.emit("event", {
        kind: "tool_result",
        content,
        ...(isError && { isError }),
        toolUseId: id,
        durationMs: Date.now() - call.startedAt,
      });
    }
  }
}

// A select option's choices; an agent may list them in named groups.
export function optionChoices(option: ConfigOption): Array<{ value: string; name?: string }> {
  const flat = (list: unknown): Array<{ value: string; name?: string }> =>
    (Array.isArray(list) ? list : []).flatMap((o) => {
      const entry = obj(o);
      if (Array.isArray(entry.options)) return flat(entry.options);
      return [{ value: str(entry.value), ...(str(entry.name) && { name: str(entry.name) }) }];
    });
  return flat(option.options).filter((c) => c.value);
}

function optionValues(option: ConfigOption): string[] {
  return optionChoices(option).map((c) => c.value);
}

function resultText(u: ToolCall): string {
  return (u.content ?? [])
    .map((c) =>
      c.type === "content" ? str(c.content?.text) : c.type === "diff" ? diffText(c) : "",
    )
    .filter(Boolean)
    .join("\n");
}

function toolResult(u: ToolCall): StreamEvent {
  const failed = u.status === "failed";
  const error = failed && { isError: true };
  const text = resultText(u);
  if ((u.content ?? []).some((c) => c.type === "diff")) {
    return { kind: "tool_result", content: fenced(text, "diff"), isMarkdown: true, ...error };
  }
  const raw = typeof u.rawOutput === "string" ? u.rawOutput : "";
  return {
    kind: "tool_result",
    content: text.replace(/\n$/, "") || raw || (failed ? "failed" : "done"),
    ...error,
  };
}

function diffText(c: { path?: string; oldText?: string | null; newText?: string }): string {
  const old = (c.oldText ?? "").split("\n").map((l) => `- ${l}`);
  const neu = (c.newText ?? "").split("\n").map((l) => `+ ${l}`);
  return [`--- ${c.path ?? ""}`, ...(c.oldText ? old : []), ...neu].join("\n");
}

// A JSON-RPC error's message, with the details an agent gives beside a
// bare "Internal error".
function errorText(e: unknown): string {
  if (e instanceof RpcRequestError) {
    const details = str(obj((e.error as { data?: unknown }).data).details);
    return details && !e.message.includes(details) ? `${e.message}: ${details}` : e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}
