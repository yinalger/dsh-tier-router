# Changelog

All notable changes to dsh-tier-router are documented here.

## [Unreleased] - 2026-08-25

### Fixed
- **Delegated-session tool access**: normal tool calls no longer fail when DSH
  freezes their arguments and the caller redundantly supplies the current
  `workspace-write` sandbox mode. The plugin now replaces that frozen argument
  snapshot with a normalized copy while preserving genuine wider escalations.
- **Native subagents and implementers**: ordinary DSH subagents retain the host
  sandbox policy; only `tier_delegate` role children receive tier restrictions.
  Implementer personas now correctly report validation commands for the parent
  to run instead of claiming shell access they do not have.
- **Recovered delegated scope (P0)**: continuable descriptors persist the
  validated effective read scope (`readScope` plus `writeScope`). A cold plugin
  recovery now restores the original least-privilege policy rather than falling
  back to workspace-wide reads when `readScope` was omitted.
- **Deterministic edit-before-read guard (P1)**: implementers must successfully
  target the exact same local file with `read` before `edit` or `write`; prompt
  guidance alone is no longer the only enforcement.
- **Delegated session model settings**: an absent or unsupported
  `reasoningEffort` is no longer silently replaced with `high`, preventing a
  session-selected model from receiving an invalid reasoning parameter.

### Changed
- Added regression coverage for frozen DSH tool arguments, native children,
  descriptor cold recovery, exact-file read-before-write enforcement, and
  session-selected reasoning effort handling.
- Ignored local orchestration planning/progress and peak-scheduling design
  notes (`TIER_ORCHESTRATION_PLAN.md`, `TIER_ORCHESTRATION_PROGRESS.md`, and
  `PEAK_SCHEDULING_OPTIMIZATION.md`).

## [0.5.1] - 2026-08-24

### Added
- **Role-based orchestration**: `tier_delegate` creates independent continuable `explorer`,
  `implementer`, `analyst`, and `verifier` children with explicit tiers, role contracts, tool
  filters, stable child IDs, bounded parallel admission, and partial-failure reporting.
- **Batch lifecycle and budgets**: `tier_batch_status` and `tier_batch_cancel` expose parent-owned
  node state, routes, timing, summaries, errors, fallback counts, cancellation, and interruption.
  Global/batch/strong concurrency plus per-child token and timeout limits bound execution.
- **Provider-aware peak scheduling**: configurable exact provider IDs, `routed | providers` scope,
  timezone/windows/action controls, and per-conversation `/tier peak inherit|on|off|status`
  overrides persisted in the session event log. Scheduling follows the actual provider on every
  step, including fallback transitions and routed children.
- Focused runtime suites for child policy, orchestration validation/lifecycle, routing state,
  peak scheduling, fallback, recovery, cancellation, and package composition.

### Changed
- Split the former monolithic runtime into focused orchestration, routing, peak-schedule, safety,
  command, and tool-adapter modules; `lib/index.js` is now the composition root while public tool
  names, routing modes, configuration keys, and existing command behavior remain compatible.
- Expanded the WebUI settings card with peak scheduling provider/scope controls and orchestration
  concurrency, token, and timeout limits. Custom relay provider IDs remain supported.
- Strengthened all four role prompts with distinct workflows, stop conditions, evidence rules,
  verifier verdicts, and role-specific output contracts. Missing acceptance criteria now default
  to explicit completion state, evidence, and unresolved items.
- Expanded syntax checks to every shipped module and raised the suite to 122 tests, including 48
  end-to-end plugin smoke tests.
- Updated the DSH tools development dependency and added `pnpm-lock.yaml` for reproducible installs.

### Fixed
- Continuable-child startup timeout now covers materialization; cancellation/timeout cannot be
  overwritten by a late `running` transition, and late children are interrupted.
- Writer admission now covers queued and active batches, rejects normalized parent traversal, and
  conservatively blocks overlapping write scopes.
- Peak waiters re-check enabled/action/provider/scope policy after settings changes, release on
  abort or plugin disposal, and correctly enter or leave waiting when fallback changes provider.
- One-shot workers encode tier identity before their first turn, closing the first-call guard gap;
  explicit cheap children may be temporarily promoted to strong and retry guarded work.
- High-impact classification now covers additional destructive spellings, runner wrappers, bash,
  PowerShell, generic command runners, credential paths, and sensitive files while preserving
  benign commands and prose.

### Security
- Role children use deterministic tool allowlists: read-only roles cannot write; implementers may
  call `write`/`edit` only in `writeScope`; shell, unknown tools, and child routing mutations are
  denied. Verifiers inspect existing validation evidence without shell execution.
- Declared local `readScope` is enforced for read/search/image tools. Workspace-wide searches,
  parent traversal, symlink/Windows-junction escape, out-of-scope paths, and disguised local image
  references are denied; implementers can read their declared write scope.
- Missing, malformed, or unrecoverable child descriptors fail closed instead of dropping policy.
  Child guard classification failures also deny, while main-agent classification remains fail-open.
- HTTP(S) images and durable uploaded-image references are treated as explicit external inputs;
  `file:` URLs and malformed attachment-like strings remain subject to local scope checks.

## [0.5.0] - 2026-08-20

### Added
- **Delegated routing mode**: the main agent stays on the DSH Web model-picker
  selection while only subagents are tier-routed. The global/session `mode` now
  persists as `auto | delegated | strong | cheap | off` (missing or invalid
  legacy values fall back to `auto`), exposed through `/tier delegated`,
  `tier_route({ tier: "delegated" })`, and the WebUI settings card's segmented
  control (自动 | 仅子代理 | 强模型 | 低成本 | 关闭). `/tier auto` is now an
  explicit per-session override so it can override a globally persisted
  delegated mode. Delegated main agents skip inbox/plan header rewrites and
  their errors do not trigger tier escalation or fallback; the high-impact
  guard stays active. Child precedence: explicit `tier_worker` tier, session
  override, escalation, subagentPolicy, then inherit (plan active -> strong,
  otherwise cheap).
- **Per-tier fallback chains**: strong and cheap each support an ordered list of
  fallback models. A model-availability failure (UNKNOWN_MODEL, QUOTA,
  RATE_LIMIT, MISSING_CREDENTIAL, INVALID_CREDENTIAL, SERVER, TRANSPORT, or a
  status >= 500 provider error) advances the agent's chain and writes the next
  model into the session header for the same task. The tier returns to its
  primary model after a 5-minute TTL (`state.fallbackTtlMs`), and a fresh chain
  is used after an exhausted chain clears. Fallback is per agent (subagent
  children included) and independent of failure auto-escalation.
- **Task-intensity reasoning effort**: the cheap tier starts at medium and
  raises itself one step (medium -> high -> max, bounded by the model's
  declared efforts) on cheap-tier retry errors, high-impact guard denials, or
  the new `tier_escalate_effort` tool; `/tier effort <medium|high|max>` sets it
  manually per session. The strong tier follows the session model selection by
  default (`followSession: true`).
- **Effort validation against `llm.resolveModelInfo(provider, model)`**:
  `reasoning.efforts` is enforced when available (cctq accepts low/medium/high,
  deepseek accepts off/high/max) and falls back to a lenient check when model
  metadata is unavailable.
- **New configuration surface**: `/tier set <tier> <provider> <model> [effort]
  [--fallback <p> <m> <e> ...]`, `/tier set strong follow-session`, and
  extended `tier_configure` parameters (`followSession`, `fallback`).
  `tier_configure` and `/tier set` accept any effort string and reject
  undeclared efforts with the available list.
- **Legacy settings migration**: old tier configs missing `followSession` /
  `fallback` are normalized silently (followSession default per tier; fallback
  mirrors the configured primary).
- **WebUI settings card** (new client bundle, `client/client.js`): a
  `settings.section` "Tier routing" page showing the live configuration and
  editing strong/cheap providers, followSession, fallback chains (one row per
  entry, pre-filled from the stored/default chain), subagentPolicy, and the
  routing mode — saved through the `tier-router` settings namespace and hot
  synced via `settings/document-updated`.
- **Model-catalog dropdowns**: provider -> model -> effort cascading selects
  fed by the host model catalog (`api.llm.models`); effort options come from
  each model's declared reasoning efforts. Values outside the catalog (custom
  routes) are kept as marked options; catalog failure falls back to free text.
- **Auto-activation polling**: the card silently re-probes every 4s while the
  namespace is unregistered (namespace registration emits no
  `settings/document-updated`), flipping to the live form the moment a tiered
  session registers it; polling stops once active.
- **`/tier` command result card**: a keyed `conversation.chat.commandview`
  entry renders `/tier` output fully expanded (the generic command card
  collapses multi-line output to a one-line summary), with success/running/
  failure states.
- **Automatic tiered preset discovery**: the profile bundle now mounts a
  host-only synchronizer. After `dsh plugin --profile web add dsh-tier-router`,
  DSH startup validates and synchronizes the packaged `tiered` preset into the
  user discovery root (`~/.dsh/.agent-presets` or `DSH_HOME/.agent-presets`).
  The host row never mounts routing tools; selecting `tiered` still mounts the
  agent-plane `tier-routing` row.
- **Preset description**: the tiered preset now describes fallback chains,
  task-intensity effort and the WebUI card (bilingual).

### Fixed
- **Initial and resumed routing**: synchronize the selected route into mutable
  AgentOptions before the loop builds a request, so the first request no longer
  discards a header written at inbox insertion.
- **Ordinary subagent routing**: `subagent` and `subagent_fork` now apply the
  configured child policy before their first request rather than only reporting
  that policy in diagnostics and the guard.
- **Fallback recovery**: availability failures now change route at
  `agent/request-error` and retry the same step. Fallback records carry their
  tier identity, so plan transitions cannot select a fallback from another tier;
  an explicit empty fallback array now disables fallback.
- **Escalation and headers**: child escalation obeys its TTL without overwriting
  a worker's explicit tier; route writes preserve unrelated request-header
  fields; delegated/off restore the session's captured route rather than the
  mutable global default.
- **WebUI integration**: the `/tier` command renderer now registers its required
  slot key, catalog failure permits free-form custom routes, and partial catalog
  failures are visible.
- `/tier status` printed a duplicate cheap-tier line (leftover from the
  fallback/effort status rewrite).
- Client bundle factory was missing `return module.exports`, breaking the
  browser harness boot ("invalid plugin ... received undefined").
- Fallback-chain editing crashed the settings panel white: `selectOrText` was
  called with a string where the locale function was expected, throwing
  `t is not a function` once the model catalog loaded.
- Settings card inputs were invisible on light themes: hard-coded dark
  fallback colors were replaced with the official `--dsw-*` theme aliases so
  the card follows light/dark themes automatically.

### Changed
- Defaults: strong = followSession with deepseek-official/deepseek-v4-pro@max
  fallback; cheap = cctq/gpt-5.6-terra@medium with
  deepseek-official/deepseek-v4-flash@high fallback.
- Success recovery is conservative: no LLM success event is emitted by the
  rc.7 agent loop, so a fallback stays active until its TTL expires and the
  next inbox write keeps the fallback header while the TTL is valid.
- Model fields are dropdowns backed by the model catalog instead of free text
  (custom values are preserved).

## [0.4.8] - 2026-08-16

### Fixed
- The inbox/plan/escalation listeners no longer rewrite headers of sessions
  the router does not manage: blank sessions are left to the host model picker,
  and a header for any manually selected provider/model is never overridden.
- Automatic routing now continues only after the plugin itself has established
  a tier header, or after an explicit `/tier strong|cheap|auto` opt-in; `off`
  still disables everything.
- This fixes the model-config mismatch that produced undefined
  provider/asyncIterator failures on new sessions when a manually selected
  model was being overwritten by tier routing.

### Added
- Regression tests: blank sessions and non-tier (manually selected) headers
  must not be rewritten by inbox routing.

## [0.4.7] - 2026-08-16

### Fixed
- Removed the `agent/request` waterfall listener: on DSH rc.6 an extra
  standing-scope waterfall listener makes model requests fail before reaching
  the adapter (the model-selection listener destructures the downstream result
