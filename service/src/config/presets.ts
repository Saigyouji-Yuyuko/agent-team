export interface AgentPreset {
  name: string;
  avatar: string;
  color: string;
}

export const AGENT_PRESETS: AgentPreset[] = [
  { name: "Kisara", avatar: "avatars/Kisara.jpg", color: "#D8A0D8" },
  { name: "Isla", avatar: "avatars/Isla.jpg", color: "#C0C0C0" },
  { name: "Alice", avatar: "avatars/Alice.jpg", color: "#F0D264" },
];

export type Backend = "claude" | "codex" | "cursor" | "agy" | "dsh" | "codebuddy";

export interface ModelOption {
  id: string;
  label: string;
  backend: Backend;
  effort?: string;
  // Effort levels the model actually supports. Empty array = no effort support.
  // Omitted = unknown model, fall back to the full canonical set.
  effortLevels?: string[];
  // Input context window in tokens, when it differs from the backend default
  // (codex reads it from `model_context_window`; Claude encodes it in the id).
  contextWindow?: number;
  // Codex: the largest window the model takes (models_cache.json
  // `max_context_window`), offered as its `[1m]` variant.
  maxContextWindow?: number;
  // Codex: the `service_tier` that the model metadata lists as its Fast mode.
  fastTier?: string;
  // Effort the backend runs at when none is set explicitly (codex model
  // metadata `default_reasoning_level`); shown so the status row is never blank.
  defaultEffort?: string;
  // Cursor: the model parameter effort is sent as (its name varies by model)
  // and whether the model has a `fast` parameter. A parameter left out runs
  // at its first allowed value, not the catalog's default variant.
  cursorParams?: { effort?: string; fast?: boolean };
  // Claude: whether the CLI lists Fast mode for it. Omitted = not asked.
  fast?: boolean;
}

// xhigh was introduced with Opus 4.7; older models support the 4 base levels.
const EFFORT_FOUR = ["low", "medium", "high", "max"];
const EFFORT_FIVE = ["low", "medium", "high", "xhigh", "max"];
// Codex effort sets, from the server model metadata (~/.codex/models_cache.json).
// "ultra" (max reasoning + automatic task delegation) is Sol/Terra only.
const CODEX_EFFORT = ["low", "medium", "high", "xhigh"];
const CODEX_EFFORT_MAX = [...CODEX_EFFORT, "max"];
const CODEX_EFFORT_ULTRA = [...CODEX_EFFORT_MAX, "ultra"];
// Codex context windows (~/.codex/models_cache.json): the default 272K, and
// the 872K "max" window the 1M-class models accept (1M minus output reserve).
const CODEX_CONTEXT = 272_000;
const CODEX_CONTEXT_1M = 872_000;
// Every ChatGPT codex model lists Fast as service tier "priority".
const CODEX_FAST = "priority";
// Cursor models are `cursor/` + the SDK's id (Cursor.models.list()), which
// alone can collide with ours (it lists claude-opus-5-5 and gpt-5.5 too).
const CURSOR_PREFIX = "cursor/";
// agy (Antigravity CLI) models are `agy/` + its model config option's value;
// effort is its thought_level option, whose values each model lists.
const AGY_PREFIX = "agy/";
// dsh (DeepSeek Harness) models are `dsh/` + the model id in its model
// config option's value; effort is its reasoning_effort option.
const DSH_PREFIX = "dsh/";
const DSH_EFFORT = ["off", "low", "high", "max"];
// CodeBuddy models are `codebuddy/` + its model config option's value;
// `codebuddy/default` is the model CodeBuddy itself is set to.
const CODEBUDDY_PREFIX = "codebuddy/";

// The hand-kept list: the picker for a backend nothing has been heard from
// yet (modelOptions), and what no backend says of its models (a label, the
// effort a new agent starts at, context windows, Cursor's parameters).
// Models dropped from it move to LEGACY_MODELS, so agents still on one keep
// their settings until switched with /model. Opus 5.5 and the Fables come
// only with the 1M window: the plain id already has it (the CLI reports
// 1,000,000), so there is no "[1m]" entry.
export const MODEL_OPTIONS: ModelOption[] = [
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    backend: "claude",
    effort: "xhigh",
    effortLevels: EFFORT_FIVE,
  },
  {
    id: "claude-fable-5-2",
    label: "Claude Fable 5.2",
    backend: "claude",
    effortLevels: EFFORT_FIVE,
  },
  {
    id: "claude-fable-5",
    label: "Claude Fable 5",
    backend: "claude",
    effortLevels: EFFORT_FIVE,
  },
  {
    id: "claude-opus-5[1m]",
    label: "Claude Opus 5",
    backend: "claude",
    effort: "xhigh",
    effortLevels: EFFORT_FIVE,
  },
  {
    id: "claude-opus-4-8[1m]",
    label: "Claude Opus 4.8",
    backend: "claude",
    effort: "xhigh",
    effortLevels: EFFORT_FIVE,
  },
  { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", backend: "claude", effortLevels: [] },
  { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash", backend: "claude", effortLevels: [] },
  // Codex models available on ChatGPT accounts. Bare gpt-5.6 / gpt-5.6-pro are
  // API-key only and rejected with a ChatGPT login, so they are not listed.
  {
    id: "gpt-6-astra",
    label: "GPT-6 Astra",
    backend: "codex",
    defaultEffort: "medium",
    effortLevels: CODEX_EFFORT_ULTRA,
    contextWindow: CODEX_CONTEXT,
    fastTier: CODEX_FAST,
  },
  {
    id: "gpt-6-astra[1m]",
    label: "GPT-6 Astra (1M)",
    backend: "codex",
    defaultEffort: "medium",
    effortLevels: CODEX_EFFORT_ULTRA,
    contextWindow: CODEX_CONTEXT_1M,
    fastTier: CODEX_FAST,
  },
  {
    id: "gpt-5.6-sol",
    label: "GPT-5.6 Sol",
    backend: "codex",
    defaultEffort: "low",
    effortLevels: CODEX_EFFORT_ULTRA,
    contextWindow: CODEX_CONTEXT,
    fastTier: CODEX_FAST,
  },
  {
    id: "gpt-5.6-sol[1m]",
    label: "GPT-5.6 Sol (1M)",
    backend: "codex",
    defaultEffort: "low",
    effortLevels: CODEX_EFFORT_ULTRA,
    contextWindow: CODEX_CONTEXT_1M,
    fastTier: CODEX_FAST,
  },
  {
    id: "gpt-5.6-terra",
    label: "GPT-5.6 Terra",
    backend: "codex",
    defaultEffort: "medium",
    effortLevels: CODEX_EFFORT_ULTRA,
    contextWindow: CODEX_CONTEXT,
    fastTier: CODEX_FAST,
  },
  {
    id: "gpt-5.6-terra[1m]",
    label: "GPT-5.6 Terra (1M)",
    backend: "codex",
    defaultEffort: "medium",
    effortLevels: CODEX_EFFORT_ULTRA,
    contextWindow: CODEX_CONTEXT_1M,
    fastTier: CODEX_FAST,
  },
  {
    id: "gpt-5.6-luna",
    label: "GPT-5.6 Luna",
    backend: "codex",
    defaultEffort: "medium",
    effortLevels: CODEX_EFFORT_MAX,
    contextWindow: CODEX_CONTEXT,
    fastTier: CODEX_FAST,
  },
  {
    id: "gpt-5.6-luna[1m]",
    label: "GPT-5.6 Luna (1M)",
    backend: "codex",
    defaultEffort: "medium",
    effortLevels: CODEX_EFFORT_MAX,
    contextWindow: CODEX_CONTEXT_1M,
    fastTier: CODEX_FAST,
  },
  // gpt-5.5 tops out at the default window.
  {
    id: "gpt-5.5",
    label: "GPT-5.5",
    backend: "codex",
    defaultEffort: "medium",
    effortLevels: CODEX_EFFORT,
    contextWindow: CODEX_CONTEXT,
    fastTier: CODEX_FAST,
  },
  // Cursor's own models; efforts and defaults from its catalog
  // (Cursor.models.list(), the default variant's parameters).
  {
    id: "cursor/composer-2.5",
    label: "Composer 2.5",
    backend: "cursor",
    effortLevels: [],
    cursorParams: { fast: true },
  },
  {
    id: "cursor/grok-4.7",
    label: "Grok 4.7",
    backend: "cursor",
    defaultEffort: "high",
    effortLevels: ["low", "medium", "high", "xhigh"],
    cursorParams: { effort: "reasoning_effort", fast: true },
  },
  {
    id: "cursor/gemini-4-argon",
    label: "Gemini 4 Argon",
    backend: "cursor",
    defaultEffort: "medium",
    effortLevels: ["low", "medium", "high"],
    cursorParams: { effort: "reasoning_effort" },
  },
  {
    id: "cursor/gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    backend: "cursor",
    defaultEffort: "high",
    effortLevels: ["low", "medium", "high"],
    cursorParams: { effort: "reasoning_effort" },
  },
  {
    id: "cursor/kimi-k3",
    label: "Kimi K3",
    backend: "cursor",
    defaultEffort: "max",
    effortLevels: ["low", "high", "max"],
    cursorParams: { effort: "reasoning" },
  },
  {
    id: "cursor/glm-5p3",
    label: "GLM 5.3",
    backend: "cursor",
    defaultEffort: "max",
    effortLevels: ["low", "high", "max"],
    cursorParams: { effort: "reasoning" },
  },
  {
    id: "cursor/deepseek-v41-flash-1017",
    label: "DeepSeek V4.1 Flash",
    backend: "cursor",
    defaultEffort: "max",
    effortLevels: ["none", "low", "medium", "high", "max"],
    cursorParams: { effort: "reasoning_effort" },
  },
  // Gemini through agy on the user's Google AI Ultra plan (`agy acp`
  // session/new: model and thought_level options). The session sets the
  // level for every prompt, defaultEffort when the agent names none (agy
  // 1.5.13 starts a new session on Neon at high).
  {
    id: "agy/gemini-4-carbon",
    label: "Gemini 4 Carbon",
    backend: "agy",
    effort: "high",
    defaultEffort: "medium",
    effortLevels: ["low", "medium", "high"],
  },
  {
    id: "agy/gemini-4-neon",
    label: "Gemini 4 Neon",
    backend: "agy",
    defaultEffort: "high",
    effortLevels: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "agy/gemini-4-argon",
    label: "Gemini 4 Argon",
    backend: "agy",
    defaultEffort: "medium",
    effortLevels: ["low", "medium", "high"],
  },
  {
    id: "agy/gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    backend: "agy",
    defaultEffort: "medium",
    effortLevels: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "agy/gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    backend: "agy",
    defaultEffort: "medium",
    effortLevels: ["low", "medium", "high"],
  },
  // DeepSeek through dsh on the key its home holds (`dsh --profile acp`
  // session/new: the live catalog's models, each with reasoning_effort off
  // to max, high unless set).
  {
    id: "dsh/deepseek-v4-pro",
    label: "DeepSeek V4 Pro",
    backend: "dsh",
    defaultEffort: "high",
    effortLevels: DSH_EFFORT,
  },
  {
    id: "dsh/deepseek-flash",
    label: "DeepSeek V4.1 Flash",
    backend: "dsh",
    defaultEffort: "high",
    effortLevels: DSH_EFFORT,
  },
  // CodeBuddy on the user's own login, the model its settings name: which
  // ids an account offers, only a signed-in session/new lists.
  { id: "codebuddy/default", label: "CodeBuddy", backend: "codebuddy", effortLevels: [] },
];

export const LEGACY_MODELS: ModelOption[] = [
  // The same models as the plain ids; agents created with the suffix keep it.
  {
    id: "claude-opus-5-5[1m]",
    label: "Claude Opus 5.5",
    backend: "claude",
    effort: "xhigh",
    effortLevels: EFFORT_FIVE,
  },
  {
    id: "claude-fable-5-1[1m]",
    label: "Claude Fable 5.1",
    backend: "claude",
    effortLevels: EFFORT_FIVE,
  },
  {
    id: "claude-fable-5-1",
    label: "Claude Fable 5.1",
    backend: "claude",
    effortLevels: EFFORT_FIVE,
  },
  {
    id: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    backend: "claude",
    effort: "high",
    effortLevels: EFFORT_FOUR,
  },
  {
    id: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    backend: "claude",
    effortLevels: EFFORT_FOUR,
  },
  {
    id: "claude-haiku-4-5-20251001",
    label: "Claude Haiku 4.5",
    backend: "claude",
    effortLevels: [],
  },
  {
    id: "claude-opus-5",
    label: "Claude Opus 5",
    backend: "claude",
    effort: "xhigh",
    effortLevels: EFFORT_FIVE,
  },
];

// What each backend itself offers, as last heard from it: the CLI's own
// model list (Claude, Codex) or an ACP agent's model option (agy, dsh,
// CodeBuddy). The user's CLIs move on their own; a list kept by hand here
// offered models the account no longer has and missed the new ones.
const offered = new Map<Backend, ModelOption[]>();
// What a backend offered once and no longer does: off the picker, still
// known, so an agent on one keeps its levels and its Fast tier.
const past = new Map<Backend, ModelOption[]>();
// Backends there is nothing to run on here (Cursor without an API key): off
// the picker, their models known all the same to an agent already on one.
const absent = new Set<Backend>();
const listeners = new Set<(backend: Backend) => void>();
let merged: { listed: ModelOption[]; gone: ModelOption[] } | null = null;

const backends = (): Backend[] => [...new Set(MODEL_OPTIONS.map((m) => m.backend))];

// An empty list forgets the backend, what it offered before too.
export function setOfferedModels(backend: Backend, models: ModelOption[]): void {
  const before = offered.get(backend) ?? [];
  const same = JSON.stringify(models) === JSON.stringify(before);
  if (same && (models.length || !past.has(backend))) return;
  if (models.length) {
    const now = new Set(models.map((m) => m.id));
    const gone = [...before, ...(past.get(backend) ?? [])].filter((m) => !now.has(m.id));
    offered.set(backend, models);
    if (gone.length) past.set(backend, [...new Map(gone.map((m) => [m.id, m])).values()]);
    else past.delete(backend);
  } else {
    offered.delete(backend);
    past.delete(backend);
  }
  merged = null;
  for (const changed of [...listeners]) changed(backend);
}

export function setBackendAbsent(backend: Backend, gone: boolean): void {
  if (absent.has(backend) === gone) return;
  if (gone) absent.add(backend);
  else absent.delete(backend);
  merged = null;
  for (const changed of [...listeners]) changed(backend);
}

export function offeredModels(): Partial<Record<Backend, ModelOption[]>> {
  return Object.fromEntries(offered);
}

export function pastModels(): Partial<Record<Backend, ModelOption[]>> {
  return Object.fromEntries(past);
}

// Both as settings.json kept them, as far as they have the shape of a
// list: the file is the user's to edit, and another build's to have written.
export function restoreModels(models: unknown, gone: unknown): void {
  const saved = (lists: unknown, backend: Backend): ModelOption[] => {
    const list =
      lists && typeof lists === "object" ? (lists as Record<string, unknown>)[backend] : null;
    if (!Array.isArray(list)) return [];
    return list.filter((m: Partial<ModelOption> | null): m is ModelOption => {
      if (!m || typeof m.id !== "string" || typeof m.label !== "string") return false;
      const levels = m.effortLevels;
      return m.backend === backend && (levels === undefined || Array.isArray(levels));
    });
  };
  for (const backend of backends()) {
    for (const [kept, list] of [
      [offered, saved(models, backend)],
      [past, saved(gone, backend)],
    ] as const) {
      if (list.length) kept.set(backend, list);
      else kept.delete(backend);
    }
  }
  merged = null;
}

export function onModelsChanged(changed: (backend: Backend) => void): () => void {
  listeners.add(changed);
  return () => listeners.delete(changed);
}

const base = (id: string) => id.replace(/\[1m\]$/, "");

// An offered model with what the hand-kept entry adds: a label, the effort
// a new agent starts at and the usual one where the backend names none
// (each only while the backend lists that level), a context window,
// Cursor's parameters. Whether it has Fast is the backend's to say.
function withHand(o: ModelOption, known: ModelOption | undefined): ModelOption {
  const {
    effort: start,
    defaultEffort: usual,
    fastTier: _tier,
    fast: _fast,
    ...rest
  } = known ?? {};
  const levels = o.effortLevels ?? known?.effortLevels;
  const still = (level: string | undefined) => level !== undefined && levels?.includes(level);
  return {
    ...rest,
    ...(still(usual) && { defaultEffort: usual }),
    ...o,
    label: known?.label ?? o.label,
    ...(still(start) && { effort: start }),
  };
}

// What a backend said of its models, now or once: each followed by the
// panel's own variant of it (the 1M-window id, as the backend says of the
// model).
function asSaid(backend: Backend, own: ModelOption[]): ModelOption[] {
  const hand = MODEL_OPTIONS.filter((m) => m.backend === backend);
  const out: ModelOption[] = [];
  for (const o of own) {
    const model = withHand(
      o,
      [...MODEL_OPTIONS, ...LEGACY_MODELS].find((m) => m.id === o.id),
    );
    out.push(model);
    let varied = false;
    for (const h of hand) {
      if (base(h.id) !== o.id || own.some((x) => x.id === h.id)) continue;
      varied = true;
      const variant = withHand({ ...o, id: h.id }, h);
      out.push(variant.label === model.label ? { ...variant, label: `${h.label} (1M)` } : variant);
    }
    // A codex model the hand-kept list does not name gets its variant where
    // codex says it takes a larger window than its default.
    const kept = hand.some((h) => h.id === o.id);
    const max = model.maxContextWindow;
    if (
      backend === "codex" &&
      !varied &&
      !kept &&
      !o.id.includes("[") &&
      max &&
      max > (model.contextWindow ?? CODEX_CONTEXT)
    ) {
      out.push({ ...model, id: `${o.id}[1m]`, label: `${model.label} (1M)`, contextWindow: max });
    }
  }
  return out;
}

// Where a model is looked up, first to last: the picker's list (a backend's
// own, then what it would never list: a configured provider's models on
// the Claude CLI, the model a CLI is itself set to), the lists of the
// backends there is nothing to run on, what a backend offered once, the
// hand-kept entries.
function lookup(): ModelOption[][] {
  const of = (backend: Backend) => {
    const hand = MODEL_OPTIONS.filter((m) => m.backend === backend);
    const own = offered.get(backend);
    if (!own) return hand;
    const out = asSaid(backend, own);
    const foreign = (m: ModelOption) =>
      backend === "claude" ? !m.id.startsWith("claude-") : m.id.endsWith("/default");
    return [...out, ...hand.filter((h) => foreign(h) && !out.some((m) => m.id === h.id))];
  };
  merged ??= {
    listed: backends()
      .filter((b) => !absent.has(b))
      .flatMap(of),
    gone: [
      ...[...absent].flatMap(of),
      ...[...past].flatMap(([backend, list]) => asSaid(backend, list)),
    ],
  };
  return [merged.listed, merged.gone, MODEL_OPTIONS, LEGACY_MODELS];
}

// The picker's list.
export function modelOptions(): ModelOption[] {
  return lookup()[0];
}

export function findModelOption(modelId: string): ModelOption | undefined {
  for (const list of lookup()) {
    const hit = list.find((m) => m.id === modelId) ?? list.find((m) => m.id === base(modelId));
    if (hit) return hit;
  }
  return undefined;
}

// A model the panel knows by this very id, in the picker or out of it.
export function knownModel(modelId: string): boolean {
  return lookup().some((list) => list.some((m) => m.id === modelId));
}

// Claude's own list (the SDK's supportedModels): its aliases ("default",
// "opus") by the id they resolve to, once each.
export function claudeOffer(
  infos: Array<{
    value: string;
    resolvedModel?: string;
    displayName: string;
    supportedEffortLevels?: string[];
    supportsFastMode?: boolean;
  }>,
): ModelOption[] {
  const out = new Map<string, ModelOption>();
  for (const info of infos) {
    const id = info.resolvedModel ?? info.value;
    if (!id.startsWith("claude-") || out.has(id)) continue;
    // "Default (recommended)" names the choice, not the model.
    const same = (i: (typeof infos)[number]) => i !== info && (i.resolvedModel ?? i.value) === id;
    if (info.value === "default" && infos.some(same)) continue;
    out.set(id, {
      id,
      label: `Claude ${info.displayName}`,
      backend: "claude",
      effortLevels: info.supportedEffortLevels ?? [],
      fast: Boolean(info.supportsFastMode),
    });
  }
  return [...out.values()];
}

// Codex's own list (the app-server's model/list), without the models it
// marks hidden.
// `windows`: what codex's models_cache.json says of each model's context
// windows (model/list says nothing of them).
export function codexOffer(
  models: Array<{
    id: string;
    displayName: string;
    hidden?: boolean;
    supportedReasoningEfforts?: Array<{ reasoningEffort: string }>;
    defaultReasoningEffort?: string;
    serviceTiers?: Array<{ id: string }> | null;
  }>,
  windows: CodexWindows = {},
): ModelOption[] {
  return models
    .filter((m) => !m.hidden)
    .map((m) => {
      const w = windows[m.id];
      return {
        id: m.id,
        label: m.displayName,
        backend: "codex" as const,
        effortLevels: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort),
        ...(m.defaultReasoningEffort && { defaultEffort: m.defaultReasoningEffort }),
        ...(m.serviceTiers?.some((t) => t.id === CODEX_FAST) && { fastTier: CODEX_FAST }),
        ...(w?.contextWindow && { contextWindow: w.contextWindow }),
        ...(w?.maxContextWindow && { maxContextWindow: w.maxContextWindow }),
      };
    });
}

export type CodexWindows = Record<string, { contextWindow?: number; maxContextWindow?: number }>;

// The windows in codex's models_cache.json ({models: [{slug,
// context_window, max_context_window}]}); nothing where it cannot be read.
export function codexWindows(cache: unknown): CodexWindows {
  const out: CodexWindows = {};
  const models = (cache as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return out;
  for (const m of models as Array<Record<string, unknown>>) {
    if (typeof m?.slug !== "string") continue;
    const num = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);
    out[m.slug] = {
      contextWindow: num(m.context_window),
      maxContextWindow: num(m.max_context_window),
    };
  }
  return out;
}

// An ACP agent's model option: the ids it takes, under the panel's prefix,
// each once (dsh may have two providers serve one: the one the option
// stands at, else the first). The agent lists effort levels only for the
// model the option stands at (`current`); those heard for the others, at
// an earlier session, are kept. Where the agent lists the model a session
// stands at whether or not it offers it (`listedAnyway`: dsh), a model
// another session's list lacked is not taken back from the session
// standing at it: two sessions' turns would move it on and off the picker.
export function acpOffer(
  backend: Backend,
  values: Array<{ value: string; name?: string }>,
  idOf: (value: string) => string = (v) => v,
  current?: { value?: string; levels?: string[]; listedAnyway?: boolean },
): ModelOption[] {
  const prefix = { agy: AGY_PREFIX, dsh: DSH_PREFIX, codebuddy: CODEBUDDY_PREFIX }[
    backend as "agy" | "dsh" | "codebuddy"
  ];
  const before = offered.get(backend) ?? [];
  const lacked = (id: string) => past.get(backend)?.some((m) => m.id === id);
  const out = new Map<string, ModelOption>();
  for (const v of values) {
    const id = `${prefix}${idOf(v.value)}`;
    const standing = current?.value === v.value;
    if (standing ? current.listedAnyway && lacked(id) : out.has(id)) continue;
    const levels = (standing && current.levels) || before.find((m) => m.id === id)?.effortLevels;
    out.set(id, {
      id,
      label: v.name?.trim() || idOf(v.value),
      backend,
      ...(levels && { effortLevels: levels }),
    });
  }
  return [...out.values()];
}

// An id in neither list is a Claude model newer than both (tried with /model
// before it is added): it gets what current Claude models have.
function isNewClaude(modelId: string): boolean {
  return !findModelOption(modelId) && modelId.startsWith("claude-");
}

export function backendForModel(modelId: string): Backend {
  const known = findModelOption(modelId)?.backend;
  if (known) return known;
  if (modelId.startsWith(CURSOR_PREFIX)) return "cursor";
  if (modelId.startsWith(AGY_PREFIX)) return "agy";
  if (modelId.startsWith(DSH_PREFIX)) return "dsh";
  if (modelId.startsWith(CODEBUDDY_PREFIX)) return "codebuddy";
  return modelId.startsWith("gpt-") ? "codex" : "claude";
}

// The model as the Cursor SDK takes it: its own id, effort and fast mode as
// the model's parameters.
export function cursorModel(
  modelId: string,
  effort: string | undefined,
  fast: boolean | undefined,
): { id: string; params?: Array<{ id: string; value: string }> } {
  const id = modelId.startsWith(CURSOR_PREFIX) ? modelId.slice(CURSOR_PREFIX.length) : modelId;
  const opt = findModelOption(modelId);
  const params: Array<{ id: string; value: string }> = [];
  const level = effort ?? opt?.defaultEffort;
  if (opt?.cursorParams?.effort && level)
    params.push({ id: opt.cursorParams.effort, value: level });
  if (opt?.cursorParams?.fast) params.push({ id: "fast", value: fast ? "true" : "false" });
  return params.length ? { id, params } : { id };
}

// The model as agy's model config option takes it.
export function agyModelId(modelId: string): string {
  return modelId.startsWith(AGY_PREFIX) ? modelId.slice(AGY_PREFIX.length) : modelId;
}

// The model id as dsh's and CodeBuddy's model config options name it.
export function dshModelId(modelId: string): string {
  return modelId.startsWith(DSH_PREFIX) ? modelId.slice(DSH_PREFIX.length) : modelId;
}

export function codebuddyModelId(modelId: string): string {
  return modelId.startsWith(CODEBUDDY_PREFIX) ? modelId.slice(CODEBUDDY_PREFIX.length) : modelId;
}

// The id the backend CLI understands: codex has no `[1m]` suffix convention,
// the window is a config value instead (see codexContextWindow).
export function codexModelId(modelId: string): string {
  return modelId.replace(/\[1m\]$/, "");
}

// Context window to configure for a codex model, or null for the CLI default.
export function codexContextWindow(modelId: string): number | null {
  const opt = findModelOption(modelId);
  if (opt?.backend !== "codex" || !opt.contextWindow) return null;
  // Only the 1M variants need an override; the plain ids use the CLI default.
  return /\[1m\]$/.test(modelId) ? opt.contextWindow : null;
}

// Fast mode: Claude runs it via the SDK's fastMode option (models that lack
// it report a disabled reason at init); codex needs a service tier.
export function supportsFastMode(modelId: string): boolean {
  const opt = findModelOption(modelId);
  if (!opt) return isNewClaude(modelId);
  if (opt.backend === "cursor") return Boolean(opt.cursorParams?.fast);
  if (opt.backend !== "claude") return Boolean(opt.fastTier);
  return opt.fast ?? opt.id.startsWith("claude-");
}

export function codexFastTier(modelId: string): string | null {
  return findModelOption(modelId)?.fastTier ?? null;
}

// Effort a fresh agent on this model runs at: the preset's initial level,
// else the backend default when we know it.
export function defaultEffortForModel(modelId: string): string | null {
  const opt = findModelOption(modelId);
  return opt?.effort ?? opt?.defaultEffort ?? null;
}

// A Cursor, agy, dsh or CodeBuddy model the list lacks gets none: which
// levels it takes only the list names.
export function effortLevelsForModel(modelId: string): string[] {
  const known = findModelOption(modelId)?.effortLevels;
  if (known) return known;
  const listed = [CURSOR_PREFIX, AGY_PREFIX, DSH_PREFIX, CODEBUDDY_PREFIX];
  return listed.some((p) => modelId.startsWith(p)) ? [] : EFFORT_FIVE;
}

// Adaptive thinking (with a display option) is a Claude 4.6+ feature; codex
// models carry effort levels too, so gate on backend as well.
export function supportsAdaptiveThinking(modelId: string): boolean {
  const opt = findModelOption(modelId);
  if (!opt) return isNewClaude(modelId);
  return opt.backend === "claude" && (opt.effortLevels?.length ?? 0) > 0;
}
