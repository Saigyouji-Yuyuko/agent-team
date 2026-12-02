import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { findBinary, onPath, ownExecutable, setExecutables } from "../../src/session/executables";
import { codexBinary, shippedCodex } from "../../src/session/codex-rpc";
import { ClaudeSession } from "../../src/session/claude";

const VARS = [
  "PATH",
  "HOME",
  "AGENT_TEAM_CLAUDE_EXECUTABLE",
  "AGENT_TEAM_CODEX_EXECUTABLE",
  "AGENT_TEAM_DSH_EXECUTABLE",
];
let saved: Record<string, string | undefined>;
let root: string;
let bin: string;
let home: string;

// An executable file of that name: all a lookup asks of one.
const install = (dir: string, name: string): string => {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  return file;
};

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-exe-"));
  bin = path.join(root, "bin");
  home = path.join(root, "home");
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  process.env.PATH = bin;
  process.env.HOME = home;
  for (const v of VARS.slice(2)) delete process.env[v];
  setExecutables({});
});

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
  setExecutables({});
  fs.rmSync(root, { recursive: true, force: true });
});

const claudeOption = () =>
  (
    new ClaudeSession({ cwd: "/tmp" }) as unknown as {
      buildOptions(): { pathToClaudeCodeExecutable?: string };
    }
  ).buildOptions().pathToClaudeCodeExecutable;

describe("the executable a backend runs", () => {
  it("is the user's own install where there is one, on PATH or in ~/.local/bin", () => {
    expect(ownExecutable("claude")).toBeNull();
    const local = install(path.join(home, ".local", "bin"), "claude");
    expect(ownExecutable("claude")).toBe(local);
    // PATH comes first.
    const first = install(bin, "claude");
    expect(ownExecutable("claude")).toBe(first);
    expect(onPath(["nothing", "claude"])).toBe(first);
    expect(ownExecutable("codex")).toBeNull();
    // `npm run` puts the packages' own launchers first: the shipped copy again.
    const launchers = path.join(root, "node_modules", ".bin");
    install(launchers, "codex");
    process.env.PATH = [launchers, bin].join(path.delimiter);
    expect(ownExecutable("codex")).toBeNull();
    const own = install(bin, "codex");
    expect(ownExecutable("codex")).toBe(own);
  });

  it("is the shipped copy when asked for, and a path when one is named: config.toml, the environment over it", () => {
    install(bin, "claude");
    const codex = install(bin, "codex");
    setExecutables({ claude: "bundled", codex: " /opt/codex/bin/codex " });
    expect(ownExecutable("claude")).toBeNull();
    expect(ownExecutable("codex")).toBe("/opt/codex/bin/codex");
    process.env.AGENT_TEAM_CODEX_EXECUTABLE = "local";
    expect(ownExecutable("codex")).toBe(codex);
    process.env.AGENT_TEAM_CLAUDE_EXECUTABLE = "/tmp/claude-locked";
    expect(ownExecutable("claude")).toBe("/tmp/claude-locked");
  });

  it("runs Claude sessions on the user's claude, else on the SDK's own", () => {
    expect(claudeOption()).toBeUndefined();
    const own = install(bin, "claude");
    expect(claudeOption()).toBe(own);
    setExecutables({ claude: "bundled" });
    expect(claudeOption()).toBeUndefined();
    process.env.AGENT_TEAM_CLAUDE_EXECUTABLE = "/tmp/claude-locked";
    expect(claudeOption()).toBe("/tmp/claude-locked");
  });

  it("runs Codex sessions on the user's codex, else on the package's binary", () => {
    expect(codexBinary()).toBe(shippedCodex());
    expect(shippedCodex()).toContain(path.join("@openai", "codex-"));
    const own = install(bin, "codex");
    expect(codexBinary()).toBe(own);
    setExecutables({ codex: "bundled" });
    expect(codexBinary()).toBe(shippedCodex());
  });

  it("finds a CLI the panel ships no copy of, or says it is missing", () => {
    expect(() => findBinary("dsh", ["dsh"])).toThrow("dsh not found on PATH or in ~/.local/bin");
    const cbc = install(bin, "cbc");
    expect(findBinary("codebuddy", ["codebuddy", "cbc"])).toBe(cbc);
    setExecutables({ dsh: "/opt/dsh/dsh" });
    expect(findBinary("dsh", ["dsh"])).toBe("/opt/dsh/dsh");
    process.env.AGENT_TEAM_DSH_EXECUTABLE = "/srv/dsh";
    expect(findBinary("dsh", ["dsh"])).toBe("/srv/dsh");
  });
});
