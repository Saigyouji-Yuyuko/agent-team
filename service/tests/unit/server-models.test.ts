// The real Server in-process and the models its backends offer: the list a
// client gets, what is saved of it, what a restart starts from, when the two
// CLIs are asked. Their readers are stand-ins and no session runs.
import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import WebSocket from "ws";

vi.mock("../../src/server/quota", () => ({
  QuotaMonitor: class {
    entries = [];
    refreshIfStale() {}
    invalidate() {}
  },
}));

import { Server } from "../../src/server/server";
import { ClaudeSession } from "../../src/session/claude";
import {
  MODEL_OPTIONS,
  acpOffer,
  setBackendAbsent,
  setOfferedModels,
  type Backend,
  type ModelOption,
} from "../../src/config/presets";
import {
  closeHistory,
  loadSettings,
  saveIndex,
  saveSettings,
  saveWorkspace,
} from "../../src/workspace/state";
import type { Workspace } from "../../src/workspace/workspace";

const BACKENDS: Backend[] = ["claude", "codex", "cursor", "agy", "dsh", "codebuddy"];
const home = process.env.HOME;
const cursorKey = process.env.CURSOR_API_KEY;
const sdk = ClaudeSession.sdk;
const stops: Array<() => void> = [];
const bases: string[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const b of BACKENDS) {
    setOfferedModels(b, []);
    setBackendAbsent(b, false);
  }
  Server.modelReaders = null;
  ClaudeSession.sdk = sdk;
  process.env.HOME = home;
  if (cursorKey === undefined) delete process.env.CURSOR_API_KEY;
  else process.env.CURSOR_API_KEY = cursorKey;
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true });
});

const until = async (cond: () => boolean, what: string, tries = 300) => {
  for (let i = 0; i < tries && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

// An empty base dir, or one with the workspace "ws-h" and no agent.
function scratch(workspace = false): { base: string; web: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-server-models-"));
  bases.push(base);
  const web = path.join(base, "web");
  fs.mkdirSync(web);
  fs.mkdirSync(path.join(base, "home"));
  fs.writeFileSync(path.join(web, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(base, "config.toml"), "");
  process.env.HOME = path.join(base, "home");
  delete process.env.CURSOR_API_KEY;
  ClaudeSession.sdk = {
    query: () => {
      throw new Error("real Claude SDK reached from a unit test");
    },
  };
  if (workspace) {
    fs.mkdirSync(path.join(base, ".agent-team", "cache", "workspaces"), { recursive: true });
    saveWorkspace(base, {
      id: "ws-h",
      name: "h",
      project: "p",
      hostId: "local",
      cwd: base,
      agents: [],
      createdAt: Date.now(),
      messages: [],
    });
    saveIndex(base, ["ws-h"]);
    closeHistory(base);
  }
  return { base, web };
}

async function start(base: string, web: string) {
  const server = new Server(0, base, web);
  const port = await server.listening;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames: Array<Record<string, unknown>> = [];
  ws.on("message", (raw: Buffer) => frames.push(JSON.parse(raw.toString()) as never));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  await until(() => frames.some((f) => f.type === "init"), "init");
  const stop = () => {
    ws.close();
    server.close();
  };
  stops.push(stop);
  const send = (m: Record<string, unknown>) => ws.send(JSON.stringify(m));
  const init = frames.find((f) => f.type === "init")!;
  const models = (init.config as { models: ModelOption[] }).models;
  const told = () =>
    frames.filter((f) => f.type === "models").map((f) => f.models as ModelOption[]);
  const add = async (name: string, model: string) => {
    send({ type: "add_agent", workspaceId: "ws-h", name, model, avatar: "x", color: "#888" });
    const added = (f: Record<string, unknown>) =>
      f.type === "agent_added" && (f.agent as { name: string }).name === name;
    await until(() => frames.some(added), `agent ${name}`);
    return frames.find(added)!.agent as { id: string; effort?: string; effortLevels: string[] };
  };
  return { server, frames, models, told, send, add, stop };
}

const sol: ModelOption = {
  id: "gpt-6.2-sol",
  label: "GPT-6.2-Sol",
  backend: "codex",
  effortLevels: ["low", "ultra"],
  defaultEffort: "low",
};
const opus6: ModelOption = {
  id: "claude-opus-6",
  label: "Claude Opus 6",
  backend: "claude",
  effortLevels: ["low", "high"],
  fast: false,
};
const of = (models: ModelOption[], backend: Backend) =>
  models.filter((m) => m.backend === backend).map((m) => m.id);

// Readers that answer what a test puts in `says`, and count their calls.
function readers() {
  const says: { claude: ModelOption[] | null; codex: ModelOption[] | null } = {
    claude: null,
    codex: null,
  };
  const asked = { claude: [] as NodeJS.ProcessEnv[], codex: 0 };
  Server.modelReaders = {
    claude: (env) => {
      asked.claude.push(env ?? {});
      return Promise.resolve(says.claude);
    },
    codex: () => {
      asked.codex++;
      return Promise.resolve(says.codex);
    },
  };
  return { says, asked };
}

describe("the models the backends offer", () => {
  it("gives a client the hand-kept list when no backend was ever heard from", async () => {
    const { base, web } = scratch();
    fs.writeFileSync(path.join(base, "config.toml"), '[cursor]\napi_key = "key"\n');
    const { models } = await start(base, web);
    expect(models.map((m) => m.id)).toEqual(MODEL_OPTIONS.map((m) => m.id));
    expect(loadSettings(base).models).toBeUndefined();
  });

  it("leaves Cursor's models off the list where there is no key to run them on", async () => {
    const { base, web } = scratch(true);
    const { models, add, stop } = await start(base, web);
    expect(of(models, "cursor")).toEqual([]);
    expect(models.map((m) => m.id)).toEqual(
      MODEL_OPTIONS.filter((m) => m.backend !== "cursor").map((m) => m.id),
    );
    // An agent already on one keeps what the model takes.
    expect((await add("G", "cursor/gemini-4-argon")).effortLevels).toEqual([
      "low",
      "medium",
      "high",
    ]);
    stop();

    // The key a session falls back on, the server's own environment's.
    process.env.CURSOR_API_KEY = "key";
    const again = await start(base, web);
    expect(of(again.models, "cursor")).toEqual(of(MODEL_OPTIONS, "cursor"));
  });

  it("lists Cursor's models from when the config has a key till it has none", async () => {
    const { base, web } = scratch();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { models, told } = await start(base, web);
    expect(of(models, "cursor")).toEqual([]);
    const config = path.join(base, "config.toml");
    // fs.watchFile polls every two seconds and goes by the file's times.
    const write = async (text: string, n: number) => {
      const before = told().length;
      fs.writeFileSync(config, text);
      fs.utimesSync(config, new Date(), new Date(Date.now() + n * 5000));
      await until(() => told().length > before, "the models told anew", 1000);
    };
    await write('[cursor]\napi_key = "key"\n', 1);
    expect(of(told().at(-1)!, "cursor")).toEqual(of(MODEL_OPTIONS, "cursor"));
    expect(of(told().at(-1)!, "codex")).toEqual(of(MODEL_OPTIONS, "codex"));
    await write("", 2);
    expect(of(told().at(-1)!, "cursor")).toEqual([]);
    expect(told()).toHaveLength(2);
  }, 15_000);

  it("starts from what each backend said last, and tells and saves what one says now", async () => {
    const { base, web } = scratch();
    saveSettings(base, { defaultAccount: "work", models: { codex: [sol] } });
    const { models, told, stop } = await start(base, web);
    // Codex as it last said; the others as the hand-kept list has them.
    expect(of(models, "codex")).toEqual(["gpt-6.2-sol"]);
    expect(models.find((m) => m.id === "gpt-6.2-sol")).toEqual(sol);
    expect(of(models, "agy")).toEqual(of(MODEL_OPTIONS, "agy"));

    const xenon = acpOffer("agy", [{ value: "gemini-5-xenon", name: "Gemini 5 Xenon" }]);
    setOfferedModels("agy", xenon);
    await until(() => told().length === 1, "models");
    expect(of(told()[0], "agy")).toEqual(["agy/gemini-5-xenon"]);
    // Each with the levels /effort takes for it: none are known for this one.
    expect(told()[0].find((m) => m.id === "agy/gemini-5-xenon")).toEqual({
      ...xenon[0],
      effortLevels: [],
    });
    expect(of(told()[0], "codex")).toEqual(["gpt-6.2-sol"]);
    // Saved next to what settings.json already held.
    expect(loadSettings(base)).toEqual({
      defaultAccount: "work",
      models: { codex: [sol], agy: xenon },
      pastModels: {},
    });

    // A server that closed hears no more of it.
    stop();
    setOfferedModels("agy", []);
    expect(loadSettings(base).models).toEqual({ codex: [sol], agy: xenon });
  });

  it("gives a client each model with the effort levels it takes, from its first message on", async () => {
    const { base, web } = scratch();
    const xenon: ModelOption = { id: "agy/gemini-5-xenon", label: "Xenon", backend: "agy" };
    saveSettings(base, { models: { agy: [xenon] } });
    const { models } = await start(base, web);
    expect(models.find((m) => m.id === xenon.id)).toEqual({ ...xenon, effortLevels: [] });
  });

  it("keeps a model a backend no longer offers known across a restart", async () => {
    const { base, web } = scratch(true);
    const luna: ModelOption = { ...sol, id: "gpt-6-luna", label: "GPT-6-Luna" };
    saveSettings(base, { models: { codex: [sol, luna] } });
    const first = await start(base, web);
    setOfferedModels("codex", [sol]);
    await until(() => first.told().length === 1, "models");
    expect(loadSettings(base).pastModels).toEqual({ codex: [luna] });
    first.stop();
    // Everything forgotten, as in a new process.
    for (const b of BACKENDS) setOfferedModels(b, []);

    const { models, add } = await start(base, web);
    expect(of(models, "codex")).toEqual(["gpt-6.2-sol"]);
    // An agent on it still has the levels codex listed for it.
    expect((await add("L", "gpt-6-luna")).effortLevels).toEqual(["low", "ultra"]);
  });

  it("starts whatever settings.json holds in place of the lists", async () => {
    const { base, web } = scratch();
    for (const broken of [
      { codex: null },
      { codex: [null, { label: "no id", backend: "codex" }, sol] },
      { codex: "gpt-6.2-sol", claude: 3 },
      "models",
    ]) {
      saveSettings(base, { models: broken as never, pastModels: broken as never });
      const { models, stop } = await start(base, web);
      const kept = Array.isArray((broken as { codex?: unknown }).codex);
      expect(of(models, "codex")).toEqual(kept ? ["gpt-6.2-sol"] : of(MODEL_OPTIONS, "codex"));
      expect(of(models, "claude")).toEqual(of(MODEL_OPTIONS, "claude"));
      stop();
    }
  });

  it("goes on when the list cannot be saved: the clients are told all the same", async () => {
    const { base, web } = scratch(true);
    const { told } = await start(base, web);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // Nothing is renamed onto a directory, whoever runs the test.
    const settings = path.join(base, ".agent-team", "cache", "settings.json");
    fs.rmSync(settings, { force: true });
    fs.mkdirSync(settings);
    try {
      // From inside a session's start: nothing is thrown at it.
      setOfferedModels("codex", [sol]);
    } finally {
      fs.rmdirSync(settings);
    }
    await until(() => told().length === 1, "models");
    expect(of(told()[0], "codex")).toEqual(["gpt-6.2-sol"]);
    expect(error.mock.calls[0][0]).toContain("[models] not saved");
    expect(loadSettings(base).models).toBeUndefined();
  });

  it("starts a new agent at the hand-kept effort only while its backend lists that level", async () => {
    const { base, web } = scratch(true);
    // Opus 5.5 as a CLI that no longer has xhigh would list it; Opus 5, which
    // only the retired entries name, with it.
    saveSettings(base, {
      models: {
        claude: [
          { id: "claude-opus-5-5", label: "Opus 5.5", backend: "claude", effortLevels: ["low"] },
          { id: "claude-opus-5", label: "Opus 5", backend: "claude", effortLevels: ["xhigh"] },
        ],
      },
    });
    const { add } = await start(base, web);
    expect((await add("A", "claude-opus-5-5")).effort).toBeNull();
    expect((await add("B", "claude-opus-5")).effort).toBe("xhigh");
  });

  it("sends the agents of a backend anew when its models change: their rows carry the levels", async () => {
    const { base, web } = scratch(true);
    const { frames, add } = await start(base, web);
    const xenon = await add("X", "agy/gemini-5-xenon");
    const opus = await add("O", "claude-opus-5-5");
    expect(xenon.effortLevels).toEqual([]);
    const updated = () =>
      frames
        .filter((f) => f.type === "agent_updated")
        .map((f) => f.agent as { id: string; effortLevels: string[] });
    // A session elsewhere ran on the model: agy listed its levels.
    setOfferedModels(
      "agy",
      acpOffer("agy", [{ value: "gemini-5-xenon" }], undefined, {
        value: "gemini-5-xenon",
        levels: ["low", "high"],
      }),
    );
    await until(() => updated().length > 0, "agent_updated");
    await new Promise((r) => setTimeout(r, 30));
    expect(updated()).toEqual([
      expect.objectContaining({ id: xenon.id, effortLevels: ["low", "high"] }),
    ]);
    expect(updated().some((a) => a.id === opus.id)).toBe(false);
  });

  it("names a lead the models its backends list now", async () => {
    const { base, web } = scratch();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { server, frames, send } = await start(base, web);
    const root = path.join(base, "repo");
    fs.mkdirSync(root);
    send({ type: "create_project", name: "repo", path: root });
    const created = () =>
      frames.find(
        (f) => f.type === "workspace_created" && (f.workspace as { cwd: string }).cwd === root,
      );
    await until(() => created() !== undefined, "the new lead");
    const lead = (server as unknown as { workspaces: Map<string, Workspace> }).workspaces.get(
      (created()!.workspace as { id: string }).id,
    )!;
    const described = () =>
      (
        lead.agents.values().next().value!.session as unknown as {
          panelTools: { tools: Array<{ name: string; description: string }> };
        }
      ).panelTools.tools.find((t) => t.name === "start_session")!.description;
    expect(described()).not.toContain("gpt-6.2-sol");
    // No key in this config: a lead is named no model nothing would run.
    expect(described()).not.toContain("cursor/");
    setOfferedModels("codex", [sol]);
    expect(described()).toContain("gpt-6.2-sol");
    expect(described()).not.toContain("gpt-5.5");
  });
});

describe("the models claude and codex are asked for", () => {
  it("asks both at its start and takes each answer for its own backend", async () => {
    const { base, web } = scratch();
    const { says, asked } = readers();
    says.claude = [opus6];
    says.codex = [sol];
    // Answered before the client is there: its first message has them.
    const { models } = await start(base, web);
    expect([asked.claude.length, asked.codex]).toEqual([1, 1]);
    expect(of(models, "claude")).toEqual(["claude-opus-6", "deepseek-v4-pro", "deepseek-v4-flash"]);
    expect(of(models, "codex")).toEqual(["gpt-6.2-sol"]);
    expect(loadSettings(base).models).toEqual({ claude: [opus6], codex: [sol] });
  });

  it("asks again every six hours, till it closes, and keeps the last answer where there is none", async () => {
    const { base, web } = scratch();
    const { says, asked } = readers();
    const every = vi.spyOn(globalThis, "setInterval");
    const cleared = vi.spyOn(globalThis, "clearInterval");
    const { told, stop } = await start(base, web);
    expect(asked.codex).toBe(1);
    const at = every.mock.calls.findIndex(([, ms]) => ms === 6 * 3600_000);
    expect(at).not.toBe(-1);
    const tick = every.mock.calls[at][0] as () => void;

    says.claude = [opus6];
    says.codex = [sol];
    tick();
    await until(() => told().length === 2, "both lists");
    expect([asked.claude.length, asked.codex]).toEqual([2, 2]);

    // An empty answer, or none: what each said last stays, and nobody is told.
    says.claude = [];
    says.codex = null;
    tick();
    await until(() => asked.codex === 3, "the third asking");
    await new Promise((r) => setTimeout(r, 30));
    expect(told()).toHaveLength(2);
    expect(loadSettings(base).models).toEqual({ claude: [opus6], codex: [sol] });

    stop();
    expect(cleared.mock.calls.map(([timer]) => timer)).toContain(every.mock.results[at].value);
  });

  it("takes the last asking's answer only: an earlier one that comes late is another account's", async () => {
    const { base, web } = scratch();
    fs.writeFileSync(path.join(base, "config.toml"), '[accounts.work]\noauth_token = "tok-work"\n');
    const answers: Array<(models: ModelOption[]) => void> = [];
    Server.modelReaders = {
      claude: () => new Promise((resolve) => answers.push(resolve)),
      codex: () => Promise.resolve(null),
    };
    const { send, told } = await start(base, web);
    send({ type: "set_default_account", account: "work" });
    await until(() => answers.length === 2, "the second asking");
    answers[1]([opus6]);
    await until(() => told().length === 1, "the list");
    answers[0]([{ ...opus6, id: "claude-opus-7" }]);
    await new Promise((r) => setTimeout(r, 30));
    expect(told()).toHaveLength(1);
    expect(loadSettings(base).models).toEqual({ claude: [opus6] });
  });

  it("takes an earlier answer asked as the same account and binary, though a later asking got none", async () => {
    const { base, web } = scratch();
    const answers: Array<(models: ModelOption[] | null) => void> = [];
    Server.modelReaders = {
      claude: () => new Promise((resolve) => answers.push(resolve)),
      codex: () => Promise.resolve(null),
    };
    const every = vi.spyOn(globalThis, "setInterval");
    const { told } = await start(base, web);
    const tick = every.mock.calls.find(([, ms]) => ms === 6 * 3600_000)![0] as () => void;
    tick();
    expect(answers).toHaveLength(2);
    answers[1](null);
    answers[0]([opus6]);
    await until(() => told().length === 1, "the list");
    expect(loadSettings(base).models).toEqual({ claude: [opus6] });
  });

  it("takes one CLI's answer though the other cannot be asked", async () => {
    const { base, web } = scratch();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    Server.modelReaders = {
      claude: () => Promise.reject(new Error("no claude here")),
      codex: () => Promise.resolve([sol]),
    };
    const { models } = await start(base, web);
    expect(of(models, "codex")).toEqual(["gpt-6.2-sol"]);
    expect(of(models, "claude")).toEqual(of(MODEL_OPTIONS, "claude"));
    expect(said.mock.calls.map(([line]) => line as string)).toEqual([
      "[models] claude not asked: no claude here",
    ]);
  });

  it("asks anew as the account a weekly limit moved the default to", async () => {
    const { base, web } = scratch(true);
    fs.writeFileSync(path.join(base, "config.toml"), '[accounts.work]\noauth_token = "tok-work"\n');
    const { asked } = readers();
    const { server, add, frames } = await start(base, web);
    const agent = await add("A", "claude-opus-5-5");
    expect(asked.claude).toHaveLength(1);
    const entry = (server as unknown as { workspaces: Map<string, Workspace> }).workspaces
      .get("ws-h")!
      .agents.get(agent.id)!;
    entry.session.emit("rateLimit", { rateLimitType: "seven_day" });
    await until(() => frames.some((f) => f.type === "default_account"), "the switch");
    // The retry a second later is no part of this.
    entry.retryPending = false;
    expect(asked.claude).toHaveLength(2);
    expect(asked.claude[1].CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-work");
  });

  it("asks anew when the config names another binary or another default account, not for any other change", async () => {
    const { base, web } = scratch();
    const { asked } = readers();
    const { server, send, frames } = await start(base, web);
    expect(asked.codex).toBe(1);
    expect(asked.claude[0].CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    const config = path.join(base, "config.toml");
    const reloads = () => frames.filter((f) => f.type === "config_update").length;
    // fs.watchFile polls every two seconds; the server tells of each reload.
    const reload = async (text: string, n: number) => {
      const before = reloads();
      fs.writeFileSync(config, text);
      fs.utimesSync(config, new Date(), new Date(Date.now() + n * 5000));
      await until(() => reloads() > before, "the config's reload", 1000);
    };
    const accounts = '[accounts.work]\noauth_token = "tok-work"\n';
    await reload(accounts, 1);
    expect(asked.codex).toBe(1);

    await reload(`${accounts}[executables]\ncodex = "bundled"\n`, 2);
    expect(asked.codex).toBe(2);

    // Claude is asked as the default account's sessions run.
    send({ type: "set_default_account", account: "work" });
    await until(() => asked.codex === 3, "asked as the account");
    expect(asked.claude.at(-1)!.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-work");
    expect((server as unknown as { defaultAccount: string }).defaultAccount).toBe("work");
  }, 15_000);
});
