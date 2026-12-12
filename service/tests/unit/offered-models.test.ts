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
  codexModelId,
  codexOffer,
  codexWindows,
  defaultEffortForModel,
  effortLevelsForModel,
  findModelOption,
  modelOptions,
  knownModel,
  offeredModels,
  onModelsChanged,
  pastModels,
  restoreModels,
  setBackendAbsent,
  setOfferedModels,
  supportsFastMode,
  type Backend,
  type ModelOption,
} from "../../src/config/presets";

// What the user's own CLIs answered (claude 2.1.334's supportedModels, codex
// 0.173.0's model/list), cut to the fields read.
const said = JSON.parse(fs.readFileSync(path.join(__dirname, "offered-models.json"), "utf-8")) as {
  claude: { supportedModels: Parameters<typeof claudeOffer>[0] };
  codex: { modelList: Parameters<typeof codexOffer>[0] };
};

const BACKENDS: Backend[] = ["claude", "codex", "cursor", "agy", "dsh", "codebuddy"];
afterEach(() => {
  for (const b of BACKENDS) {
    setOfferedModels(b, []);
    setBackendAbsent(b, false);
  }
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

  it("offers a 1M variant of each codex model whose cache entry takes a larger window", () => {
    const windows = codexWindows(
      JSON.parse(
        JSON.stringify({
          models: [
            { slug: "gpt-6.2-sol", context_window: 500_000, max_context_window: 872_000 },
            { slug: "gpt-6.2-astra", context_window: 272_000, max_context_window: 272_000 },
            { slug: "gpt-6-astra", context_window: 272_000, max_context_window: 872_000 },
          ],
        }),
      ),
    );
    setOfferedModels("codex", codexOffer(said.codex.modelList, windows));
    const codex = ids("codex");
    expect(codex).toContain("gpt-6.2-sol[1m]");
    expect(findModelOption("gpt-6.2-sol[1m]")).toMatchObject({
      label: "GPT-6.2-Sol (1M)",
      contextWindow: 872_000,
      fastTier: "priority",
    });
    expect(codexContextWindow("gpt-6.2-sol[1m]")).toBe(872_000);
    expect(codexModelId("gpt-6.2-sol[1m]")).toBe("gpt-6.2-sol");
    // A model that takes no more than its default, or one the cache does
    // not know, has none.
    expect(codex).not.toContain("gpt-6.2-astra[1m]");
    expect(codex).not.toContain("gpt-6.1-terra[1m]");
    // The hand-kept variant is not doubled.
    expect(codex.filter((id) => id === "gpt-6-astra[1m]")).toHaveLength(1);
    // A variant offered as such gets none of its own.
    setOfferedModels(
      "codex",
      codexOffer([{ id: "gpt-x[1m]", displayName: "X" }], {
        "gpt-x[1m]": { contextWindow: 272_000, maxContextWindow: 872_000 },
      }),
    );
    expect(ids("codex")).toEqual(["gpt-x[1m]"]);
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
    // An effort option that offers nothing: the model takes none.
    setOfferedModels(
      "codebuddy",
      acpOffer("codebuddy", [{ value: "glm-5" }], undefined, { value: "glm-5", levels: [] }),
    );
    expect(findModelOption("codebuddy/glm-5")?.effortLevels).toEqual([]);
    // Options that name no effort say nothing of the levels heard before.
    const [carbon] = acpOffer("agy", choices, undefined, { value: "gemini-4-carbon" });
    expect(carbon.effortLevels).toEqual(["low", "xhigh"]);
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

  it("tells them which backend it was", () => {
    const told: Backend[] = [];
    const off = onModelsChanged((backend) => told.push(backend));
    setOfferedModels("codex", codexOffer(said.codex.modelList));
    setOfferedModels("agy", acpOffer("agy", [{ value: "gemini-5-xenon" }]));
    off();
    expect(told).toEqual(["codex", "agy"]);
  });
});

describe("the models a backend offers: what the recorded answers do not show", () => {
  it("gives a model its CLI still offers what a retired entry says of it", () => {
    setOfferedModels(
      "claude",
      claudeOffer([
        {
          value: "claude-opus-4-6",
          displayName: "Opus 4.6",
          supportedEffortLevels: ["low", "medium", "high", "max"],
        },
      ]),
    );
    expect(defaultEffortForModel("claude-opus-4-6")).toBe("high");
  });

  const astra = (over: Record<string, unknown> = {}) => ({
    id: "gpt-6-astra",
    displayName: "GPT-6-Astra",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
    defaultReasoningEffort: "low",
    ...over,
  });

  it("takes the default effort the backend names over the hand-kept one", () => {
    setOfferedModels("codex", codexOffer([astra()]));
    expect(findModelOption("gpt-6-astra")?.defaultEffort).toBe("low");
  });

  it("has Fast for a Codex model only where the backend lists the priority tier", () => {
    const [slow] = codexOffer([
      { id: "gpt-x", displayName: "GPT-X", serviceTiers: [{ id: "ultrafast" }] },
    ]);
    expect(slow).not.toHaveProperty("fastTier");
    // The hand-kept entry's tier does not stand in for it.
    setOfferedModels("codex", codexOffer([astra({ serviceTiers: [] })]));
    expect(codexFastTier("gpt-6-astra")).toBeNull();
    expect(supportsFastMode("gpt-6-astra")).toBe(false);
    setOfferedModels("codex", codexOffer([astra({ serviceTiers: [{ id: "priority" }] })]));
    expect(codexFastTier("gpt-6-astra")).toBe("priority");
  });

  it("gives the 1M id of a model what the backend says of the model", () => {
    setOfferedModels("codex", codexOffer([astra({ serviceTiers: [] })]));
    expect(findModelOption("gpt-6-astra[1m]")).toEqual({
      id: "gpt-6-astra[1m]",
      label: "GPT-6 Astra (1M)",
      backend: "codex",
      effortLevels: ["low", "medium"],
      defaultEffort: "low",
      contextWindow: 872_000,
    });
    // Claude lists Opus 5 without xhigh and without Fast: so is its 1M id,
    // which would start a new agent at xhigh.
    setOfferedModels(
      "claude",
      claudeOffer([
        {
          value: "claude-opus-5",
          displayName: "Opus 5",
          supportedEffortLevels: ["low", "medium", "high"],
        },
      ]),
    );
    expect(findModelOption("claude-opus-5[1m]")).toEqual({
      id: "claude-opus-5[1m]",
      label: "Claude Opus 5 (1M)",
      backend: "claude",
      effortLevels: ["low", "medium", "high"],
      fast: false,
    });
    expect(supportsFastMode("claude-opus-5[1m]")).toBe(false);
  });

  it("lists a 1M id once when the backend offers it itself", () => {
    setOfferedModels(
      "claude",
      claudeOffer([
        { value: "claude-opus-5", displayName: "Opus 5" },
        { value: "claude-opus-5[1m]", displayName: "Opus 5 (1M context)" },
      ]),
    );
    expect(ids("claude")).toEqual([
      "claude-opus-5",
      "claude-opus-5[1m]",
      "deepseek-v4-pro",
      "deepseek-v4-flash",
    ]);
  });

  it("lists a CLI's own default once when its model option names it too", () => {
    setOfferedModels("codebuddy", acpOffer("codebuddy", [{ value: "default", name: "Default" }]));
    expect(ids("codebuddy")).toEqual(["codebuddy/default"]);
  });

  it("takes of Claude's list only Claude's models, an alias by the first entry naming its model", () => {
    const offer = claudeOffer([
      // The only entry of its model: the choice's name is all there is.
      { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5" },
      { value: "sonnetplan", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet Plan Mode" },
      // What a configured provider serves is not Claude's to list.
      { value: "glm-5", displayName: "GLM 5" },
    ]);
    expect(offer.map((m) => [m.id, m.label])).toEqual([
      ["claude-opus-5-5", "Claude Default (recommended)"],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ]);
  });

  it("takes Claude's default by the entry of its model that names no resolved id", () => {
    const offer = claudeOffer([
      { value: "default", resolvedModel: "claude-sonnet-6", displayName: "Default (recommended)" },
      { value: "claude-sonnet-6", displayName: "Sonnet 6", supportedEffortLevels: ["low", "high"] },
    ]);
    expect(offer).toEqual([
      {
        id: "claude-sonnet-6",
        label: "Claude Sonnet 6",
        backend: "claude",
        effortLevels: ["low", "high"],
        fast: false,
      },
    ]);
  });

  it("labels an ACP model by its trimmed name, by its id where the name is blank", () => {
    const offer = acpOffer("agy", [
      { value: "m1", name: "   " },
      { value: "m2", name: "  Two " },
    ]);
    expect(offer.map((m) => m.label)).toEqual(["m1", "Two"]);
  });

  it("lists a model two of dsh's providers serve once", () => {
    const id = (v: string) => (JSON.parse(v) as string[])[1];
    const pro = (provider: string) => ({ value: JSON.stringify([provider, "deepseek-v4-pro"]) });
    const both = [
      { ...pro("deepseek-official"), name: "Official" },
      { ...pro("siliconflow"), name: "SiliconFlow" },
    ];
    expect(acpOffer("dsh", both, id)).toEqual([
      { id: "dsh/deepseek-v4-pro", label: "Official", backend: "dsh" },
    ]);
    // The provider the session runs on, with the levels listed for it.
    for (const at of both) {
      const current = { value: at.value, levels: ["low", "max"] };
      expect(acpOffer("dsh", both, id, current)).toEqual([
        { id: "dsh/deepseek-v4-pro", label: at.name, backend: "dsh", effortLevels: ["low", "max"] },
      ]);
    }
  });

  it("does not take back from the session standing at it a model another session's list lacked", () => {
    const id = (v: string) => (JSON.parse(v) as string[])[1];
    const choice = (m: string) => ({ value: JSON.stringify(["deepseek-official", m]), name: m });
    // As dsh 0.2.2 lists them: the model a session starts at only while it stands there.
    const [start, flash, pro] = ["deepseek-v4-flash", "deepseek-flash", "deepseek-v4-pro"].map(
      choice,
    );
    const levels = ["off", "low", "high", "max"];
    const said = (at: { value: string }, ...more: Array<{ value: string }>) =>
      setOfferedModels(
        "dsh",
        acpOffer("dsh", [...more, flash, pro], id, {
          value: at.value,
          levels,
          listedAnyway: true,
        }),
      );
    const told: string[][] = [];
    const off = onModelsChanged(() => told.push(ids("dsh")));
    said(start, start);
    said(flash);
    // Each session's turn says its own list again.
    said(start, start);
    said(flash);
    said(start, start);
    off();
    expect(told).toEqual([
      ["dsh/deepseek-v4-flash", "dsh/deepseek-flash", "dsh/deepseek-v4-pro"],
      ["dsh/deepseek-flash", "dsh/deepseek-v4-pro"],
    ]);
    expect(effortLevelsForModel("dsh/deepseek-v4-flash")).toEqual(levels);
    // A session that stands elsewhere lists it: dsh offers it again.
    said(flash, start);
    expect(ids("dsh")).toContain("dsh/deepseek-v4-flash");
    expect(pastModels()).toEqual({});
  });

  it("takes a model back from the session standing at it where the agent lists only what it offers", () => {
    const [carbon, neon] = [{ value: "gemini-4-carbon" }, { value: "gemini-4-neon" }];
    const said = (at: { value: string }, ...choices: Array<{ value: string }>) =>
      setOfferedModels("agy", acpOffer("agy", choices, undefined, { value: at.value, levels: [] }));
    said(neon, carbon, neon);
    said(carbon, carbon);
    expect(ids("agy")).toEqual(["agy/gemini-4-carbon"]);
    // Every agy session starts at Neon: its list is agy's catalog.
    said(neon, carbon, neon);
    expect(ids("agy")).toEqual(["agy/gemini-4-carbon", "agy/gemini-4-neon"]);
  });

  it("says nothing of an ACP model's levels where the agent's options name no effort", () => {
    const [carbon] = acpOffer("agy", [{ value: "gemini-4-carbon" }]);
    expect(carbon).not.toHaveProperty("effortLevels");
    setOfferedModels("agy", [carbon]);
    // The hand-kept levels stay.
    expect(effortLevelsForModel("agy/gemini-4-carbon")).toEqual(["low", "medium", "high"]);
  });
});

describe("a model its backend no longer offers", () => {
  const list = codexOffer(said.codex.modelList);
  const without = (id: string) => list.filter((m) => m.id !== id);

  it("leaves the picker and keeps what the backend said of it", () => {
    setOfferedModels("codex", list);
    const sol = findModelOption("gpt-6.2-sol");
    expect(pastModels()).toEqual({});
    setOfferedModels("codex", without("gpt-6.2-sol"));
    expect(ids("codex")).not.toContain("gpt-6.2-sol");
    expect(pastModels()).toEqual({ codex: [sol] });
    // An agent on it keeps its levels, its default effort and its Fast tier.
    expect(findModelOption("gpt-6.2-sol")).toEqual(sol);
    expect(effortLevelsForModel("gpt-6.2-sol")).toContain("ultra");
    expect(codexFastTier("gpt-6.2-sol")).toBe("priority");
    expect(backendForModel("gpt-6.2-sol")).toBe("codex");
    expect(knownModel("gpt-6.2-sol")).toBe(true);
    // Another leaves after it: both are kept. One that comes back is offered again.
    setOfferedModels("codex", without("gpt-6.2-sol").slice(1));
    expect(pastModels().codex?.map((m) => m.id)).toEqual(["gpt-6.2-astra", "gpt-6.2-sol"]);
    setOfferedModels("codex", list);
    expect(pastModels()).toEqual({});
    expect(ids("codex")).toContain("gpt-6.2-sol");
  });

  it("keeps the backend of an id nothing else tells it by", () => {
    const next = { ...list[0], id: "codex-next" };
    setOfferedModels("codex", [next, ...list]);
    expect(backendForModel("codex-next")).toBe("codex");
    setOfferedModels("codex", list);
    expect(backendForModel("codex-next")).toBe("codex");
    // Forgotten with the backend.
    setOfferedModels("codex", []);
    expect(pastModels()).toEqual({});
    expect(backendForModel("codex-next")).toBe("claude");
  });

  it("stays as its backend said of it last, whatever the hand-kept entry says", () => {
    const claude = claudeOffer(said.claude.supportedModels);
    setOfferedModels("claude", claude);
    // Opus 4.6 has no Fast mode, says the CLI; the retired entry does not say.
    const opus = findModelOption("claude-opus-4-6");
    expect(supportsFastMode("claude-opus-4-6")).toBe(false);
    setOfferedModels(
      "claude",
      claude.filter((m) => m.id !== "claude-opus-4-6"),
    );
    expect(findModelOption("claude-opus-4-6")).toEqual(opus);
    expect(supportsFastMode("claude-opus-4-6")).toBe(false);
  });

  it("keeps the 1M id of it as the backend said of the model", () => {
    const opus: ModelOption = {
      id: "claude-opus-5",
      label: "Opus 5",
      backend: "claude",
      effortLevels: ["low", "high"],
      fast: false,
    };
    setOfferedModels("claude", [opus, { ...opus, id: "claude-opus-6" }]);
    const wide = findModelOption("claude-opus-5[1m]");
    expect(wide).toMatchObject({ id: "claude-opus-5[1m]", effortLevels: ["low", "high"] });
    setOfferedModels("claude", [{ ...opus, id: "claude-opus-6" }]);
    expect(ids("claude")).not.toContain("claude-opus-5[1m]");
    expect(findModelOption("claude-opus-5[1m]")).toEqual(wide);
    expect(supportsFastMode("claude-opus-5[1m]")).toBe(false);
    expect(knownModel("claude-opus-5[1m]")).toBe(true);
  });

  it("is forgotten with its backend though the backend offers nothing now", () => {
    restoreModels(null, { codex: [list[0]] });
    const told: Backend[] = [];
    const off = onModelsChanged((b) => told.push(b));
    setOfferedModels("codex", []);
    off();
    expect(pastModels()).toEqual({});
    expect(told).toEqual(["codex"]);
  });

  it("is known by a retired 1M id whether or not the backend lists the model", () => {
    for (const id of ["claude-fable-5-1[1m]", "claude-opus-5-5[1m]"]) {
      expect(knownModel(id)).toBe(true);
    }
    setOfferedModels("claude", claudeOffer(said.claude.supportedModels));
    for (const id of ["claude-fable-5-1[1m]", "claude-opus-5-5[1m]"]) {
      expect(knownModel(id)).toBe(true);
    }
  });

  it("is known by its own id only, as every model is", () => {
    expect(knownModel("gpt-5.6-sol")).toBe(true);
    expect(knownModel("claude-opus-4-6")).toBe(true);
    expect(knownModel("gpt-5")).toBe(false);
    // The 1M id of a model that has none resolves to the model, and is not one.
    expect(findModelOption("claude-fable-5-2[1m]")?.id).toBe("claude-fable-5-2");
    expect(knownModel("claude-fable-5-2[1m]")).toBe(false);
  });
});

describe("a backend there is nothing to run on", () => {
  it("is off the picker, its models known all the same to an agent on one", () => {
    const cursor = ids("cursor");
    expect(cursor).toContain("cursor/gemini-4-argon");
    let told: Backend[] = [];
    const off = onModelsChanged((b) => told.push(b));
    setBackendAbsent("cursor", true);
    expect(told).toEqual(["cursor"]);
    expect(ids("cursor")).toEqual([]);
    expect(modelOptions()).toEqual(MODEL_OPTIONS.filter((m) => m.backend !== "cursor"));
    expect(knownModel("cursor/gemini-4-argon")).toBe(true);
    expect(backendForModel("cursor/gemini-4-argon")).toBe("cursor");
    expect(effortLevelsForModel("cursor/gemini-4-argon")).toEqual(["low", "medium", "high"]);

    // Said again, nobody is told; back, the picker has it as before.
    told = [];
    setBackendAbsent("cursor", true);
    expect(told).toEqual([]);
    setBackendAbsent("cursor", false);
    expect(told).toEqual(["cursor"]);
    expect(ids("cursor")).toEqual(cursor);
    off();
  });

  it("keeps what the backend offered for when there is something to run on again", () => {
    const sol: ModelOption = { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", backend: "codex" };
    setOfferedModels("codex", [sol]);
    setBackendAbsent("codex", true);
    expect(ids("codex")).toEqual([]);
    expect(findModelOption("gpt-6.2-sol")).toEqual(sol);
    setBackendAbsent("codex", false);
    expect(ids("codex")).toEqual(["gpt-6.2-sol"]);
  });
});

describe("the lists as settings.json kept them", () => {
  const sol: ModelOption = { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", backend: "codex" };
  const luna: ModelOption = { id: "gpt-6-luna", label: "GPT-6-Luna", backend: "codex" };

  it("are taken back as they were, in place of what was there", () => {
    setOfferedModels("agy", acpOffer("agy", [{ value: "gemini-5-xenon" }]));
    let told = 0;
    const off = onModelsChanged(() => told++);
    restoreModels({ codex: [sol] }, { codex: [luna] });
    off();
    expect(offeredModels()).toEqual({ codex: [sol] });
    expect(pastModels()).toEqual({ codex: [luna] });
    expect(ids("codex")).toEqual(["gpt-6.2-sol"]);
    expect(findModelOption("gpt-6-luna")).toEqual(luna);
    // A start tells nobody: nothing changed for those who come after it.
    expect(told).toBe(0);
  });

  it("are taken as far as they have the shape of a list", () => {
    for (const broken of [null, "codex", 3, { codex: null }, { codex: "gpt" }, { codex: {} }]) {
      restoreModels(broken, broken);
      expect(modelOptions()).toEqual(MODEL_OPTIONS);
      expect(pastModels()).toEqual({});
    }
    restoreModels(
      {
        codex: [
          null,
          "gpt",
          { label: "No id", backend: "codex" },
          { id: "gpt-x", backend: "codex" },
          { id: "gpt-y", label: "Not a list of levels", backend: "codex", effortLevels: "low" },
          { id: "agy/z", label: "Another backend's", backend: "agy" },
          sol,
        ],
        nothing: [sol],
      },
      undefined,
    );
    expect(offeredModels()).toEqual({ codex: [sol] });
    expect(modelOptions().filter((m) => m.backend === "codex")).toEqual([sol]);
  });
});
