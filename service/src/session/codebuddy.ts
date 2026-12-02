import type { SessionConfig, SessionState } from "./claude";
import type { ToolCall } from "./acp";
import { AcpAgentSession, type AcpAgent } from "./acp-agent";
import { findBinary } from "./executables";
import { codebuddyModelId } from "../config/presets";

// CodeBuddy Code (Tencent): the user's own `codebuddy` (alias `cbc`) on
// their CodeBuddy login; `codebuddy --acp` serves ACP v1 on stdio. Checked
// against the CLI (2.188.1) without a login: `initialize` (loadSession, no
// session/resume; image prompts; HTTP and SSE MCP servers) and the
// "Authentication required" a session/new answers until the user signs in.
// No turn is recorded yet: calls render by ACP's own fields, and by the tool
// name the CLI's bundle puts in `_meta` where it does.
export const CODEBUDDY: AcpAgent = {
  name: "codebuddy",
  command: () => ({
    command: findBinary("codebuddy", ["codebuddy", "cbc"]),
    args: ["--acp", "--permission-mode", "bypassPermissions"],
  }),
  // "default": the model CodeBuddy itself is set to.
  modelValue: (model) => {
    const id = codebuddyModelId(model);
    return id === "default" ? undefined : id;
  },
  explain: (message) =>
    /authentication required/i.test(message)
      ? "CodeBuddy is not signed in on this machine: run `codebuddy` in a terminal, sign in with /login, then send the message again."
      : undefined,
  tool: (call: ToolCall) => {
    const name = call._meta?.["codebuddy.ai/toolName"];
    if (typeof name !== "string" || !name) return undefined;
    return { name, input: (call.rawInput ?? {}) as Record<string, unknown> };
  },
};

export class CodebuddySession extends AcpAgentSession {
  constructor(config: SessionConfig) {
    super(CODEBUDDY, config);
  }

  static fromState(state: SessionState): CodebuddySession {
    return new CodebuddySession(state.config).restore(state);
  }
}
