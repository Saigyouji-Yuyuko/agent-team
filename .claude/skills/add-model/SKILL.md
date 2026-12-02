---
name: add-model
description: Add or rename a Claude, Codex, Cursor, agy, dsh or CodeBuddy model in agent-team — presets entry, verifying the binary the server actually runs supports it, SDK/CLI bumps, smoke tests. Read BEFORE editing service/src/config/presets.ts.
---

# Adding a model

`MODEL_OPTIONS` in `service/src/config/presets.ts` only populates the picker. Whether the model _works_ depends on the binary the server spawns (Claude, Codex: they resolve it in opposite ways) or on the account's catalog (Cursor, agy). The first two have burned a deploy before: the option appeared and every session failed.

## Claude

The server runs the user's own `claude` (on `PATH` or in `~/.local/bin`) through the SDK, and the SDK's bundled binary only when there is none or `[executables] claude = "bundled"` says so (`ownExecutable` in `service/src/session/executables.ts`; the start of the server's log names the binary and its version). Which ids a binary knows:

```bash
grep -hoaE "claude-(fable|opus|sonnet|haiku)-[0-9a-z-]+" "$(readlink -f "$(command -v claude)")" | sort -u
grep -hoaE "claude-(fable|opus|sonnet|haiku)-[0-9a-z-]+" \
  node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude | sort -u      # the bundled one
```

If the id is missing from the one that runs: update `claude`, or for the bundled one `npm install @anthropic-ai/claude-agent-sdk@latest -w service`. CLI and SDK move in lockstep on the patch number (CLI 2.1.x ↔ SDK 0.3.x), so the system CLI's version hints what to bump _to_ — never what is supported now. The SDK is `external` in `service/esbuild.mjs`, so the new version is picked up at runtime after a restart (deploy skill).

Smoke test through the same path the server uses:

```bash
npm run smoke:claude -- claude-fable-5-2 high     # prints init model/effort + PONG
```

Then the preset: id, label, `backend: "claude"`, `defaultEffort`, whether it `supportsFastMode` (only models the SDK reports `fast_mode_state` for). Effort levels come from the picker; check `defaultEffortForModel`.

## Codex

The server runs the user's own `codex` (on `PATH` or in `~/.local/bin`), and the native binary of the `@openai/codex` version in `service/package.json` only when there is none or `[executables] codex = "bundled"` says so (`codexBinary()` in `service/src/session/codex-rpc.ts`). The service refuses newer models to an old binary ("not supported when using Codex with a ChatGPT account"), so the bundled one ages; bump it as the fallback:

```bash
npm install -w service --save-exact @openai/codex@<version>
npm run smoke:codex -- <slug>                       # prints the binary and its version, then PONG
```

The app-server protocol is experimental and changes with the binary. When the user's codex moved far from the version in the recordings' headers, compare the protocol types (`codex app-server generate-ts --experimental --out <dir>` from both binaries, then diff the types `codex-rpc.ts` reads) and re-record the fixtures that matter (capture-sdk skill).

Codex has a machine-readable list Claude lacks: `~/.codex/models_cache.json` (refreshed by the CLI). Each entry has `slug`, `display_name`, `default_reasoning_level`, `supported_reasoning_levels`, `visibility`; only `visibility: "list"` entries belong in the picker, and `client_version` tells you which CLI version the account is served.

Smoke test:

```bash
npm run smoke:codex -- gpt-6-astra high            # binary path/version + PONG, through CodexSession
```

Preset fields for Codex: `codexModelId` strips the `[1m]` suffix; `[1m]` variants set `contextWindow: 872_000` and are passed as `model_context_window`; `fastTier: "priority"` backs `/fast`.

## Cursor

No binary: `@cursor/sdk` runs the agent loop in the server, and what a model takes comes from the account's catalog. Reading it is one API call, not a session (behind the proxy, `NODE_USE_ENV_PROXY=1`):

```bash
NODE_USE_ENV_PROXY=1 CURSOR_API_KEY="$(cat ~/.cursor/api_key.txt)" node --input-type=module -e '
import { Cursor } from "@cursor/sdk";
for (const m of await Cursor.models.list()) console.log(m.id, JSON.stringify(m.parameters), JSON.stringify(m.variants?.find((v) => v.isDefault)));'
```

The preset: id `cursor/<catalog id>` (the catalog shares Claude and GPT ids, the prefix is the backend), `backend: "cursor"`, `cursorParams.effort` = the id of the model's effort parameter (`effort`, `reasoning_effort`, `reasoning`, ... per model), `effortLevels` = its values, `defaultEffort` = the default variant's value, `cursorParams.fast` when it has a `fast` parameter. `cursorModel()` sends effort (or the default) and fast with every run: a parameter left out runs at its _first_ value, not the default variant's. Only Cursor's own models are listed (the user's call: Claude and GPT run through their own backends).

Smoke test, one real session through `CursorSession`, panel tools included:

```bash
npm run smoke:cursor -- cursor/grok-4.7 high       # events, report_progress call, usage
```

## agy

The user's own `agy` (Antigravity CLI, `~/.local/bin`, updates itself) on their Google AI Ultra login; the server spawns `agy acp`. What it offers comes from `session/new`, which calls no model: its `configOptions` list the `model` values and each model's `thought_level` values (also as combined ids in `models.availableModels`, e.g. `gemini-4-carbon-high`). Read them with a probe that sends `initialize` and `session/new` only (no prompt), in an empty temp folder.

The preset: id `agy/<model value>`, `backend: "agy"`, `effortLevels` = its thought levels, `defaultEffort` = agy's default (medium), `effort` for a fresh agent when it should differ. Only Gemini is listed (decision d2 on the board: agy's Claude and GPT-OSS pool are left out until the user says otherwise).

Smoke test, one real session through `AgySession` in a fresh temp folder, panel tools included (spends Gemini quota: `pgrep -a agy` first, never alongside another agy run):

```bash
npm run smoke:agy -- agy/gemini-3.8-flash low      # events, report_progress call, usage, the folder's files
```

## dsh

The user's own `dsh` (DeepSeek Harness, its launcher in `~/.local/bin`) on the DeepSeek key its home holds; the server spawns `dsh --profile acp`. As with agy, `session/new` calls no model and lists what there is: the `model` option's values are provider and model id as a JSON list (`["deepseek-official","deepseek-flash"]`, in named groups), from dsh's live catalog, and `reasoning_effort` is `off`/`low`/`high`/`max` (high unless set) for each. The model a new session starts on (`deepseek-v4-flash`, dsh's shipped default) is listed only while it is the current one: the catalog no longer has it, so it has no preset.

The preset: id `dsh/<model id>` (`dshModelId`; the session finds the option value whose id it is, whatever the provider), `backend: "dsh"`, `effortLevels` = its reasoning efforts, `defaultEffort: "high"`.

Smoke test, one real session through `DshSession` in a fresh temp folder, panel tools included (spends the DeepSeek key's balance):

```bash
npm run smoke:dsh -- dsh/deepseek-flash low        # events, report_progress call, context, the folder's files
```

## CodeBuddy

The user's own `codebuddy` (Tencent's CodeBuddy Code, alias `cbc`; `npm install -g @tencent-ai/codebuddy-code`) on their CodeBuddy login; the server spawns `codebuddy --acp --permission-mode bypassPermissions`. Its `session/new` answers "Authentication required" until the user has signed in (`/login` in the CLI), so which models an account has is not known here: the one preset, `codebuddy/default`, sets no model and runs on what CodeBuddy itself is set to; any other `codebuddy/<id>` (tried with `/model`) is set through the session's model option as it is. Once a signed-in `session/new` lists the models, add them as `codebuddy/<value>` with the efforts its `thought_level` option offers, and record the fixtures (capture-sdk skill): none exists yet.

```bash
npm run smoke:codebuddy -- codebuddy/default       # without a login: the sign-in hint as an error
```

## Retiring a model

The picker lists only current models. A model dropped from `MODEL_OPTIONS` moves to `LEGACY_MODELS` (same file): agents still on it keep their effort levels and thinking settings, and move with `/model <id>` (or the model menu in the Agents panel) — the session resumes on the new model with its history. An id in neither list is treated as a newer Claude model (fast mode, adaptive thinking), a `cursor/` one as a Cursor model without parameters, an `agy/` one as an agy model without thought levels, a `dsh/` or `codebuddy/` one likewise without efforts, so a just-released model can be tried with `/model` before its preset exists; the CLI rejects ids it does not know on the next turn.

## Tests

`service/tests/unit/presets.test.ts` covers the helper functions (`backendForModel`, `codexModelId`, `codexContextWindow`, `supportsFastMode`, `defaultEffortForModel`); `cursor-session.test.ts` covers `cursorModel`. Add the new id to whichever cases enumerate models. Restart is a separate, user-approved step (deploy skill).
