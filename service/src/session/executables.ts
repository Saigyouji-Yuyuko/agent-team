import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Which executable a backend's sessions run. Claude and Codex come with a
// copy of their own (the SDK's CLI, the @openai/codex package's binary), and
// the user usually has one installed too, kept current and signed in: that
// one runs ("local", the default), the shipped copy when there is none or
// when asked for ("bundled": a local upgrade whose stream the panel does not
// read right yet). agy, dsh and CodeBuddy are only ever the user's own.
export type Shipped = "claude" | "codex";

const OVERRIDE: Record<string, string> = {
  claude: "AGENT_TEAM_CLAUDE_EXECUTABLE",
  codex: "AGENT_TEAM_CODEX_EXECUTABLE",
  agy: "AGENT_TEAM_AGY_EXECUTABLE",
  dsh: "AGENT_TEAM_DSH_EXECUTABLE",
  codebuddy: "AGENT_TEAM_CODEBUDDY_EXECUTABLE",
};

let chosen: Record<string, string> = {};

// config.toml's [executables]: per backend "local", "bundled" or a path.
export function setExecutables(choices: Record<string, string>): void {
  chosen = { ...choices };
}

// What was asked for a backend: its environment variable, else config.toml.
function choice(backend: string): string {
  return process.env[OVERRIDE[backend]]?.trim() || chosen[backend]?.trim() || "local";
}

// On PATH, else where a user's own installs go (a service's PATH often lacks
// ~/.local/bin). Not a package's own launchers, which `npm run` puts first
// on PATH: node_modules/.bin/codex is the shipped copy again.
export function onPath(names: string[]): string | null {
  const shipped = path.join("node_modules", ".bin");
  const dirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((dir) => dir && !path.normalize(dir).endsWith(shipped));
  dirs.push(path.join(os.homedir(), ".local", "bin"));
  for (const dir of dirs) {
    for (const name of names) {
      const bin = path.join(dir, process.platform === "win32" ? `${name}.exe` : name);
      try {
        fs.accessSync(bin, fs.constants.X_OK);
        return bin;
      } catch {
        // not here
      }
    }
  }
  return null;
}

// The user's install of a CLI the panel ships no copy of.
export function findBinary(backend: string, names: string[]): string {
  const asked = choice(backend);
  if (asked !== "local" && asked !== "bundled") return asked;
  const bin = onPath(names);
  if (!bin) throw new Error(`${names[0]} not found on PATH or in ~/.local/bin`);
  return bin;
}

// The user's install of a CLI the panel also ships: null for the shipped
// copy, asked for or all there is.
export function ownExecutable(backend: Shipped): string | null {
  const asked = choice(backend);
  if (asked === "bundled") return null;
  return asked === "local" ? onPath([backend]) : asked;
}

export interface ExecutableInfo {
  backend: string;
  // Null: the shipped copy, or (a CLI the panel ships no copy of) none found.
  path: string | null;
  version: string | null;
}

function versionOf(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ["--version"], { timeout: 10_000 }, (err, stdout) => {
      const line = err ? "" : stdout.trim().split("\n")[0];
      resolve(line || null);
    });
  });
}

// What each backend runs on, for the log: a version that moved under the
// panel is the first thing to know when a stream stops reading right.
export function describeExecutables(shippedCodex: () => string): Promise<ExecutableInfo[]> {
  const tried = (find: () => string | null): string | null => {
    try {
      return find();
    } catch {
      return null;
    }
  };
  const own: Array<[string, string | null]> = [
    ["claude", ownExecutable("claude")],
    ["codex", ownExecutable("codex")],
    ["agy", tried(() => findBinary("agy", ["agy"]))],
    ["dsh", tried(() => findBinary("dsh", ["dsh"]))],
    ["codebuddy", tried(() => findBinary("codebuddy", ["codebuddy", "cbc"]))],
  ];
  return Promise.all(
    own.map(async ([backend, bin]) => {
      const probe = bin ?? (backend === "codex" ? tried(shippedCodex) : null);
      return { backend, path: bin, version: probe ? await versionOf(probe) : null };
    }),
  );
}
