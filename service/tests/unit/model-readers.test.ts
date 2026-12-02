// The two readers of a CLI's own model list, where what they would start by
// themselves is counted instead of started: the real SDK, a real app-server.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const real = vi.hoisted(() => ({ queries: 0, spawned: 0 }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    real.queries++;
    throw new Error("the real Claude SDK was reached from a unit test");
  },
}));
vi.mock("../../src/session/codex-rpc", async (original) => ({
  ...(await original<typeof import("../../src/session/codex-rpc")>()),
  spawnAppServer: () => {
    real.spawned++;
    throw new Error("a test reached the real codex app-server");
  },
}));

import { ClaudeSession, readClaudeModels } from "../../src/session/claude";
import { CodexSession, readCodexModels } from "../../src/session/codex";

type Load = Parameters<typeof readClaudeModels>[1];

describe("the models claude offers, from an SDK that is counted", () => {
  let home: string;
  const sdk = ClaudeSession.sdk;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-claude-home-"));
    fs.mkdirSync(path.join(home, ".claude"));
    process.env.AGENT_TEAM_CLAUDE_EXECUTABLE = "/opt/claude";
    real.queries = 0;
  });
  afterEach(() => {
    delete process.env.AGENT_TEAM_CLAUDE_EXECUTABLE;
    ClaudeSession.sdk = sdk;
    vi.unstubAllEnvs();
    vi.useRealTimers();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("loads no SDK of its own in a test, nor where a test gave the sessions theirs", async () => {
    ClaudeSession.sdk = null;
    expect(await readClaudeModels({ HOME: home })).toBeNull();
    expect(real.queries).toBe(0);

    let asked = 0;
    ClaudeSession.sdk = {
      query: () => {
        asked++;
        throw new Error("a session's SDK was asked for the model list");
      },
    };
    vi.stubEnv("VITEST", "");
    expect(await readClaudeModels({ HOME: home })).toBeNull();
    expect([real.queries, asked]).toEqual([0, 0]);
  });

  it("has no list when the SDK does not load or its query does not start", async () => {
    const missing = (() => Promise.reject(new Error("Cannot find package"))) as Load;
    await expect(readClaudeModels({ HOME: home }, missing)).resolves.toBeNull();
    const broken = (() =>
      Promise.resolve({
        query: () => {
          throw new Error("spawn /opt/claude ENOENT");
        },
      })) as unknown as Load;
    await expect(readClaudeModels({ HOME: home }, broken)).resolves.toBeNull();
  });

  it("gives up on a claude that never answers: its prompt stream open till then, ended after", async () => {
    vi.useFakeTimers();
    const seen = { ended: false, closed: 0 };
    const load = (() =>
      Promise.resolve({
        query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
          void (async () => {
            for await (const _ of prompt) void _;
            seen.ended = true;
          })();
          return { supportedModels: () => new Promise(() => {}), close: () => seen.closed++ };
        },
      })) as unknown as Load;
    const reading = readClaudeModels({ HOME: home }, load);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(seen).toEqual({ ended: false, closed: 0 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await reading).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual({ ended: true, closed: 1 });
  });
});

describe("the models codex offers, from an app-server that is counted", () => {
  it("starts no app-server of its own where a test gave the sessions their connection", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-codex-home-"));
    CodexSession.hooks = {
      transport: () => {
        throw new Error("a session's connection was asked for the model list");
      },
    };
    try {
      expect(await readCodexModels({ CODEX_HOME: home })).toBeNull();
      expect(real.spawned).toBe(0);
    } finally {
      CodexSession.hooks = null;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
