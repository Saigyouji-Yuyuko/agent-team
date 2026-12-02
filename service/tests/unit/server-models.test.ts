// The real Server in-process and the models its backends offer: the list a
// client gets, what is saved of it, what a restart starts from. No session
// runs here.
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
import {
  MODEL_OPTIONS,
  acpOffer,
  setOfferedModels,
  type Backend,
  type ModelOption,
} from "../../src/config/presets";
import { loadSettings, saveSettings } from "../../src/workspace/state";

const BACKENDS: Backend[] = ["claude", "codex", "cursor", "agy", "dsh", "codebuddy"];
const home = process.env.HOME;
const stops: Array<() => void> = [];
const bases: string[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const b of BACKENDS) setOfferedModels(b, []);
  process.env.HOME = home;
  for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true });
});

const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

function scratch(): { base: string; web: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-server-models-"));
  bases.push(base);
  const web = path.join(base, "web");
  fs.mkdirSync(web);
  fs.mkdirSync(path.join(base, "home"));
  fs.writeFileSync(path.join(web, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(base, "config.toml"), "");
  process.env.HOME = path.join(base, "home");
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
  const init = frames.find((f) => f.type === "init")!;
  const models = (init.config as { models: ModelOption[] }).models;
  return { frames, models, stop };
}

const sol: ModelOption = {
  id: "gpt-6.2-sol",
  label: "GPT-6.2-Sol",
  backend: "codex",
  effortLevels: ["low", "ultra"],
  defaultEffort: "low",
};
const of = (models: ModelOption[], backend: Backend) =>
  models.filter((m) => m.backend === backend).map((m) => m.id);

describe("the models the backends offer", () => {
  it("gives a client the hand-kept list when no backend was ever heard from", async () => {
    const { base, web } = scratch();
    const { models } = await start(base, web);
    expect(models.map((m) => m.id)).toEqual(MODEL_OPTIONS.map((m) => m.id));
    expect(loadSettings(base).models).toBeUndefined();
  });

  it("starts from what each backend said last, and tells and saves what one says now", async () => {
    const { base, web } = scratch();
    saveSettings(base, { defaultAccount: "work", models: { codex: [sol] } });
    const { frames, models, stop } = await start(base, web);
    // Codex as it last said; the others as the hand-kept list has them.
    expect(of(models, "codex")).toEqual(["gpt-6.2-sol"]);
    expect(models.find((m) => m.id === "gpt-6.2-sol")).toEqual(sol);
    expect(of(models, "agy")).toEqual(of(MODEL_OPTIONS, "agy"));

    const xenon = acpOffer("agy", [{ value: "gemini-5-xenon", name: "Gemini 5 Xenon" }]);
    setOfferedModels("agy", xenon);
    await until(() => frames.some((f) => f.type === "models"), "models");
    const told = frames.find((f) => f.type === "models")!.models as ModelOption[];
    expect(of(told, "agy")).toEqual(["agy/gemini-5-xenon"]);
    // Each with the levels /effort takes for it: none are known for this one.
    expect(told.find((m) => m.id === "agy/gemini-5-xenon")).toEqual({
      ...xenon[0],
      effortLevels: [],
    });
    expect(of(told, "codex")).toEqual(["gpt-6.2-sol"]);
    // Saved next to what settings.json already held.
    expect(loadSettings(base)).toEqual({
      defaultAccount: "work",
      models: { codex: [sol], agy: xenon },
    });

    // A server that closed hears no more of it.
    stop();
    setOfferedModels("agy", []);
    expect(loadSettings(base).models).toEqual({ codex: [sol], agy: xenon });
  });
});
