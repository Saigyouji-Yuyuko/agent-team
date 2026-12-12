---
name: add-model
description: Add or rename a Claude, Codex, Cursor, agy, dsh or CodeBuddy model in agent-team — where the picker's list comes from (the backends themselves, over a hand-kept list), presets entry, verifying the binary the server actually runs supports it, SDK/CLI bumps, smoke tests. Read BEFORE editing service/src/config/presets.ts.
---

# Adding a model

## Where the picker's list comes from

Each backend says what it offers, and that is the picker (`modelOptions()` in `service/src/config/presets.ts`); the list kept by hand there (`MODEL_OPTIONS`) is the picker only for a backend not heard from yet, and for Cursor, which is not asked. A backend there is nothing to run on is off the picker (`setBackendAbsent`): Cursor without a key (`[cursor] api_key`, or `CURSOR_API_KEY` in the server's environment; `Server.findCursor`, at the start and on each config reload). Its models stay known (`findModelOption`, `knownModel`), so an agent already on one keeps its levels.

- **Claude**: `readClaudeModels` (`session/claude.ts`), the SDK's `supportedModels()` on a query that is sent no prompt. Aliases (`default`, `opus`, `fable`, …) are listed by the id they resolve to, once each; a model comes with its effort levels and whether it has Fast mode.
- **Codex**: `readCodexModels` (`session/codex.ts`), `model/list` on a short-lived app-server, without the models it marks hidden; a model comes with its effort levels, its default effort and its service tiers. Never on a session's own connection: the snap player lets a session write only what its recording shows.
- **agy, dsh, CodeBuddy**: the `model` option of a session's `configOptions` (`noteConfig` in `session/agy.ts`; `offerModels` in `session/acp-agent.ts`, once the session stands at its own model, also where the agent refused that model, not of a start that was cut off: dsh lists the model a new session starts at only until the session is moved off it, and the picker would gain and lose it at every start). The option lists every model but the effort levels only of the model it stands at, so a model has levels once a session ran on it (`acpOffer` keeps those heard before, and says nothing of levels where the options name no effort). dsh lists the model a session runs on whether or not it offers it (`listsStanding` in `session/dsh.ts`), and an agent on such a model next to one on another would move it on and off the picker at every turn: for such an agent, a model another session's list lacked is not taken back from the session standing at it (`acpOffer`'s `listedAnyway`, by `pastModels`); a session standing elsewhere that lists it brings it back. agy and CodeBuddy list what they offer, and a model one of their lists lacked is back with the next list that has it. A list that comes out empty changes nothing: an empty list is how a backend is forgotten.

The server asks Claude and Codex at its start, every six hours, and when a config reload or a default-account switch (the user's, or a weekly limit's failover) would have them asked as something else (another binary, another account: `Server.askModels`; Claude is asked with the default account's token, as its sessions run). Each CLI's answer is taken by itself, and only while it was asked as what the last asking was (the same binaries and account): a late answer to an earlier account is dropped, one to the same account is taken though a later asking got none. A reader does nothing where its CLI has no home directory, and a test asks only the readers it puts in `Server.modelReaders`. Each backend's last answer is kept in `settings.json` (`RuntimeSettings.models`, taken back by `restoreModels` as far as it has the shape of a list), and a change (`Server.modelsChanged`) sends every client a `models` message, the agents of that backend anew (their rows carry the model's effort levels) and has the leads' `start_session` tool name the new list. A lead's tools are set again only when the models they name changed (`ProjectManager.modelsChanged`): setting them replaces the session's process, and a level more or less of a model is no reason for that.

What the hand-kept entry of the same id adds to an offered model (`withHand`): its label, the effort a new agent starts at (`effort`, kept only while the backend lists that level; likewise `defaultEffort` where the backend names none), the context window, Cursor's parameters. Whether a model has Fast is the backend's to say (`fast`, `fastTier`): a hand-kept tier does not stand in. A codex model no hand-kept entry names gets a `[1m]` variant of its own where `~/.codex/models_cache.json` gives it a `max_context_window` above its `context_window` (`codexWindows`, read with the list; model/list says nothing of windows). Hand-kept entries that stay in the picker whatever the backend lists: the `[1m]` variant of a model it offers (with what the backend says of the model, under the variant's id, label and window), the models a configured provider serves through the Claude CLI (ids not starting `claude-`), and a CLI's own default (`codebuddy/default`).

A model its backend stops listing leaves the picker and stays known (`findModelOption`, `knownModel`): by what the backend last said of it (`pastModels`, saved as `RuntimeSettings.pastModels`; its `[1m]` variant with it), else by its hand-kept entry, so agents on it keep their levels and their Fast tier, `/fast off` still works where the model lost Fast, and a `[projects] model` that left the picker is still what new leads run on. `findModelOption` looks in the picker's list, then the past ones, then the hand-kept and the retired entries, in each for the id and then for the id without `[1m]`; `knownModel` is true for an id any of them has as it is (a retired `[1m]` id stays known when its backend lists the plain one).

So a new model of a backend that is asked needs no entry to appear. Add one when it needs what the backend does not say: a better label, a starting effort, a `[1m]` variant, or to be offered before the backend was heard from. `service/tests/unit/offered-models.json` holds real answers of both CLIs (their versions in it) for the merge tests; replace it when the shape of an answer changes.

Whether a model _works_ still depends on the binary the server spawns (Claude, Codex: they resolve it in opposite ways) or on the account's catalog (Cursor, agy). The first two have burned a deploy before: the option appeared and every session failed.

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

The preset: id `agy/<model value>`, `backend: "agy"`, `effortLevels` = its thought levels, `defaultEffort` = agy's default (medium), `effort` for a fresh agent when it should differ. The hand-kept list has only Gemini; once an agy session has started, the picker has all agy lists, its Claude, GPT-OSS and Orchestrator entries too.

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

A model its backend stops listing leaves the picker by itself. A model dropped from `MODEL_OPTIONS` moves to `LEGACY_MODELS` (same file): agents still on it keep their effort levels and thinking settings, and move with `/model <id>` (or the model menu in the Agents panel) — the session resumes on the new model with its history. An id in neither list is treated as a newer Claude model (fast mode, adaptive thinking), a `cursor/` one as a Cursor model without parameters, an `agy/` one as an agy model without thought levels, a `dsh/` or `codebuddy/` one likewise without efforts, so a just-released model can be tried with `/model` before its preset exists; the CLI rejects ids it does not know on the next turn.

## Tests

`service/tests/unit/presets.test.ts` covers the helper functions (`backendForModel`, `codexModelId`, `codexContextWindow`, `supportsFastMode`, `defaultEffortForModel`); `offered-models.test.ts` covers what a backend's own list does to the picker, `model-readers.test.ts` and the last describes of `claude-session.test.ts` / `codex-session.test.ts` the two readers, `server-models.test.ts` the list's way to the clients and to `settings.json` and when the CLIs are asked; `cursor-session.test.ts` covers `cursorModel`. Add the new id to whichever cases enumerate models. Restart is a separate, user-approved step (deploy skill).
