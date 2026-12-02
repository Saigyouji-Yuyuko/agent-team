import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  MODEL_OPTIONS,
  acpOffer,
  backendForModel,
  claudeOffer,
  codexContextWindow,
  codexFastTier,
  codexOffer,
  defaultEffortForModel,
  effortLevelsForModel,
  findModelOption,
  modelOptions,
  offeredModels,
  onModelsChanged,
  setOfferedModels,
  supportsFastMode,
  type Backend,
} from "../../src/config/presets";

// What the user's own CLIs answered (claude 2.1.334's supportedModels, codex
// 0.173.0's model/list), cut to the fields read.
const said = JSON.parse(fs.readFileSync(path.join(__dirname, "offered-models.json"), "utf-8")) as {
  claude: { supportedModels: Parameters<typeof claudeOffer>[0] };
  codex: { modelList: Parameters<typeof codexOffer>[0] };
};

const BACKENDS: Backend[] = ["claude", "codex", "cursor", "agy", "dsh", "codebuddy"];
afterEach(() => {
  for (const b of BACKENDS) setOfferedModels(b, []);
});

const ids = (backend: Backend) =>
  modelOptions()
    .filter((m) => m.backend === backend)
    .map((m) => m.id);

describe("the models a backend offers", () => {
  it("is the hand-kept list until a backend says what it offers", () => {
    expect(modelOptions()).toEqual(MODEL_OPTIONS);
    setOfferedModels("codex", codexOffer(said.codex.modelList));
    // The others stay as they were.
    for (const b of BACKENDS.filter((x) => x !== "codex")) {
      expect(ids(b)).toEqual(MODEL_OPTIONS.filter((m) => m.backend === b).map((m) => m.id));
    }
    setOfferedModels("codex", []);
    expect(modelOptions()).toEqual(MODEL_OPTIONS);
  });

  it("lists Claude's models by the ids its aliases resolve to, once each, with what the CLI says of them", () => {
    const offer = claudeOffer(said.claude.supportedModels);
    expect(offer.map((m) => m.id)).toEqual([
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-1",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-5",
      "claude-opus-5",
      "claude-fable-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
    ]);
    // "Default (recommended)" is the choice's name, not the model's.
    expect(offer[0]).toEqual({
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      backend: "claude",
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
      fast: true,
    });
    expect(offer.find((m) => m.id === "claude-haiku-4-5-20251001")).toMatchObject({
      effortLevels: [],
      fast: false,
    });

    setOfferedModels("claude", offer);
    // The models the hand-kept list lacked are there; the panel's 1M ids
    // follow the model they are a variant of, told apart by their label;
    // the models a configured provider serves stay.
    expect(ids("claude")).toEqual([
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-1",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-5",
      "claude-opus-5",
      "claude-opus-5[1m]",
      "claude-fable-5",
      "claude-opus-4-8",
      "claude-opus-4-8[1m]",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "deepseek-v4-pro",
      "deepseek-v4-flash",
    ]);
    const labels = Object.fromEntries(modelOptions().map((m) => [m.id, m.label]));
    expect(labels["claude-sonnet-5-5"]).toBe("Claude Sonnet 5.5");
    expect(labels["claude-opus-5"]).toBe("Claude Opus 5");
    expect(labels["claude-opus-5[1m]"]).toBe("Claude Opus 5 (1M)");
    // The effort a new agent starts at is the panel's own choice, kept.
    expect(defaultEffortForModel("claude-opus-5-5")).toBe("xhigh");
    expect(defaultEffortForModel("claude-sonnet-5-5")).toBeNull();
    expect(effortLevelsForModel("claude-opus-4-6")).toEqual(["low", "medium", "high", "max"]);
    // Fast mode where the CLI lists it, not for every Claude model.
    expect(supportsFastMode("claude-opus-5-5")).toBe(true);
    expect(supportsFastMode("claude-sonnet-5-5")).toBe(false);
  });

  it("lists Codex's models as the app-server does, without the hidden ones or those it no longer has", () => {
    setOfferedModels("codex", codexOffer(said.codex.modelList));
    expect(ids("codex")).toEqual([
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-astra[1m]",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-luna",
      "gpt-5.6-luna[1m]",
    ]);
    expect(findModelOption("gpt-6.2-sol")).toEqual({
      id: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      backend: "codex",
      effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultEffort: "low",
      fastTier: "priority",
    });
    expect(backendForModel("gpt-6.2-sol")).toBe("codex");
    expect(codexFastTier("gpt-6-luna")).toBe("priority");
    // A model the hand-kept list knows keeps its label and windows.
    expect(findModelOption("gpt-6-astra")).toMatchObject({
      label: "GPT-6 Astra",
      contextWindow: 272_000,
      defaultEffort: "medium",
    });
    expect(codexContextWindow("gpt-6-astra[1m]")).toBe(872_000);
    // One an agent still runs on, gone from the picker, is still known.
    expect(ids("codex")).not.toContain("gpt-5.6-sol");
    expect(findModelOption("gpt-5.6-sol")?.label).toBe("GPT-5.6 Sol");
    expect(effortLevelsForModel("gpt-5.6-sol")).toContain("ultra");
  });

  it("lists an ACP agent's models from its model option, the hand-kept levels with those it knows", () => {
    setOfferedModels(
      "agy",
      acpOffer("agy", [
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
        { value: "gemini-5-xenon", name: "Gemini 5 Xenon" },
      ]),
    );
    expect(ids("agy")).toEqual(["agy/gemini-3.8-flash", "agy/gemini-5-xenon"]);
    const kept = MODEL_OPTIONS.find((m) => m.id === "agy/gemini-3.8-flash")!;
    expect(findModelOption("agy/gemini-3.8-flash")).toEqual(kept);
    // One only agy names: no levels are known for it.
    expect(findModelOption("agy/gemini-5-xenon")).toEqual({
      id: "agy/gemini-5-xenon",
      label: "Gemini 5 Xenon",
      backend: "agy",
    });
    expect(effortLevelsForModel("agy/gemini-5-xenon")).toEqual([]);

    // dsh names a model by a provider and an id; CodeBuddy's own default stays.
    const id = (v: string) => (JSON.parse(v) as string[])[1];
    setOfferedModels(
      "dsh",
      acpOffer("dsh", [{ value: '["deepseek-official","deepseek-v4-flash"]' }], id),
    );
    expect(ids("dsh")).toEqual(["dsh/deepseek-v4-flash"]);
    expect(findModelOption("dsh/deepseek-v4-flash")?.label).toBe("deepseek-v4-flash");
    setOfferedModels("codebuddy", acpOffer("codebuddy", [{ value: "hunyuan-x", name: "Hunyuan" }]));
    expect(ids("codebuddy")).toEqual(["codebuddy/hunyuan-x", "codebuddy/default"]);
  });

  it("takes an ACP agent's effort levels for the model its option stands at, keeping those heard before", () => {
    const choices = [{ value: "gemini-4-carbon" }, { value: "gemini-5-xenon" }];
    const at = (value: string, levels: string[]) =>
      setOfferedModels("agy", acpOffer("agy", choices, undefined, { value, levels }));
    // What agy says of a model outweighs the hand-kept levels; the level
    // the panel starts Carbon at stays while it is among them.
    at("gemini-4-carbon", ["low", "high"]);
    expect(effortLevelsForModel("agy/gemini-4-carbon")).toEqual(["low", "high"]);
    expect(findModelOption("agy/gemini-4-carbon")).toEqual({
      id: "agy/gemini-4-carbon",
      label: "Gemini 4 Carbon",
      backend: "agy",
      effort: "high",
      effortLevels: ["low", "high"],
    });
    expect(effortLevelsForModel("agy/gemini-5-xenon")).toEqual([]);
    expect(findModelOption("agy/gemini-5-xenon")).not.toHaveProperty("effortLevels");

    at("gemini-5-xenon", ["low", "medium", "max"]);
    expect(effortLevelsForModel("agy/gemini-5-xenon")).toEqual(["low", "medium", "max"]);
    expect(effortLevelsForModel("agy/gemini-4-carbon")).toEqual(["low", "high"]);
    // Neither hand-kept level is one agy lists for Carbon any more.
    at("gemini-4-carbon", ["low", "xhigh"]);
    expect(defaultEffortForModel("agy/gemini-4-carbon")).toBeNull();
    expect(effortLevelsForModel("agy/gemini-5-xenon")).toEqual(["low", "medium", "max"]);
    // An agent with no effort option: its model takes none.
    setOfferedModels(
      "codebuddy",
      acpOffer("codebuddy", [{ value: "glm-5" }], undefined, { value: "glm-5", levels: [] }),
    );
    expect(findModelOption("codebuddy/glm-5")?.effortLevels).toEqual([]);
  });

  it("tells its listeners when a backend's list changed, and only then", () => {
    let told = 0;
    const off = onModelsChanged(() => told++);
    const offer = codexOffer(said.codex.modelList);
    setOfferedModels("codex", offer);
    setOfferedModels("codex", codexOffer(said.codex.modelList));
    expect(told).toBe(1);
    expect(offeredModels()).toEqual({ codex: offer });
    setOfferedModels("codex", offer.slice(1));
    expect(told).toBe(2);
    off();
    setOfferedModels("codex", []);
    expect(told).toBe(2);
    expect(offeredModels()).toEqual({});
  });
});
