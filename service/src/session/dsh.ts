import type { SessionConfig, SessionState } from "./claude";
import type { ToolCall } from "./acp";
import { AcpAgentSession, type AcpAgent } from "./acp-agent";
import { findBinary } from "./executables";
import { dshModelId } from "../config/presets";

// dsh's tools that are Claude's by another case, their arguments the same.
const CLAUDE_TOOLS: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  glob: "Glob",
  grep: "Grep",
};

// A model option's value: provider and model id as a JSON list.
function modelOf(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && typeof parsed[1] === "string" ? parsed[1] : value;
  } catch {
    return value;
  }
}

// dsh (DeepSeek Harness): the user's own install, on the DeepSeek key its
// home holds; `dsh --profile acp` serves ACP v1 on stdio (session/new,
// resume, close, set_config_option, prompt, cancel; no load, commands,
// plans or modes). It sends a message and a thought whole, once the model
// step that made them is over, and a call under its tool's name as `title`
// with the tool's arguments as `rawInput`; an MCP tool is
// `mcp__<server>__<tool>`. A command that exits non-zero is a completed
// call whose output ends in "[exit code: N]". Conversations live in dsh's
// own store, where its other front ends list them too, and one is held by
// a single process. Every case has a recording in tests/snap/dsh.
export const DSH: AcpAgent = {
  name: "dsh",
  command: () => ({
    command: findBinary("dsh", ["dsh"]),
    args: ["--profile", "acp"],
  }),
  // One dsh does not offer is asked for as it is: dsh says what is wrong
  // with it.
  modelValue: (model, offered) => {
    const id = dshModelId(model);
    return offered.find((v) => modelOf(v) === id) ?? id;
  },
  modelId: modelOf,
  // The model a new session starts at (deepseek-v4-flash) is in the list
  // only until the session is moved off it.
  listsStanding: true,
  lost: /session is not resumable/,
  held: /already owned by an active write handle/,
  tool: (call: ToolCall) => {
    const title = call.title ?? "";
    const input = (call.rawInput ?? {}) as Record<string, unknown>;
    if (CLAUDE_TOOLS[title]) return { name: CLAUDE_TOOLS[title], input };
    if (title.startsWith("mcp__panel__")) return { name: title, input };
    return undefined;
  },
  failed: (call, result) => call.title === "bash" && /\[exit code: [1-9]\d*\]\s*$/.test(result),
};

export class DshSession extends AcpAgentSession {
  constructor(config: SessionConfig) {
    super(DSH, config);
  }

  static fromState(state: SessionState): DshSession {
    return new DshSession(state.config).restore(state);
  }
}
