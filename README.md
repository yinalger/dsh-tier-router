# dsh-tier-router — Tiered model routing for DeepSeek Harness

[![version](https://img.shields.io/badge/version-0.5.1-blue.svg)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![dsh-plugin](https://img.shields.io/badge/dsh-plugin-ready-4B32C3)](https://github.com/topics/dsh-plugin)

Route models by task difficulty: a **strong tier (deepseek-v4-pro by default) handles planning,
architecture, and review**, while a **cheap tier (deepseek-v4-flash by default) handles routine
implementation**. The plugin adds per-tier fallback chains, task-aware reasoning effort,
deterministic safety gates, provider-aware peak scheduling, and bounded role-based orchestration.
Its routing approach is inspired by Claude Code's advisor and plan/execute workflows and is
implemented through DeepSeek Harness agent, command, tool, settings, and lifecycle APIs.

English · [中文](README.zh.md)

## How it works

```mermaid
flowchart LR
    subgraph main["Main session (header-driven)"]
      U["User message"] --> IN["agent/inbox/inserted"]
      IN -->|"auto mode"| HW["write session request/header"]
      PM["plan/mode flip"] --> HW
      HW --> API["api-proxy selection layer"]
      API --> STEP["each step's model = header tier"]
    end
    subgraph child["Subagents (route reserved before first step)"]
      W["tier_worker"] -->|"agentOptions + tier descriptor"| C["one-shot child"]
      D["tier_delegate"] -->|"stable child ID + route policy"| CC["continuable child"]
      C --> STEP2["subagent model step"]
      CC --> STEP2
    end
    G["tools/pre-execute guard"] -.->|"cheap tier + high-impact pattern"| DENY["deny + escalation hint"]
    E["agent/error failures"] -.->|"within window"| ESC["temporary strong tier (TTL)"]
```

```mermaid
sequenceDiagram
    participant U as User
    participant S as Session (main agent)
    participant A as Strong v4-pro
    participant C as Cheap v4-flash
    U->>S: /tier plan (enter plan mode)
    S->>S: write header -> strong
    S->>A: planning / architecture / design
    U->>S: approve plan, leave plan mode
    S->>S: write header -> cheap
    S->>C: routine implementation
    S->>A: tier_advisor (hard decisions) / tier_review (final review)
    Note over S,C: high-impact actions (rm -rf / credential files) are denied by the guard until the strong tier is selected
```

## Features

- **Automatic tiered routing (auto mode, opusplan-style)**: steps run on the strong tier
  while plan mode is active and on the cheap tier during execution. Before a loop
  builds its first or resumed request, the router synchronizes the agent's model
  options and durable `request/header`; later route changes preserve unrelated
  request settings such as `maxTokens`.
- **Per-session scoping**: `/tier strong|cheap|auto|delegated|off` affects **only the current
  session**; other sessions in the process keep their own tier (global default `auto`).
  In `delegated` mode the main session stays on its model-picker selection while only
  subagents use tier routing; `/tier auto` remains an explicit per-session override.
  Sessions that should not be managed can opt out with a single `/tier off`.
- **On-demand advice (advisor-style)**: the `/advisor <question>` command and the
  `tier_advisor` tool hand one decision question plus gathered evidence to the strong
  tier and return advice / evidence / risks / acceptance criteria; implementation stays
  on the current tier.
- **Review phase**: the `tier_review` tool and `/tier review <focus>` ask the strong tier
  to review a change set and return an `APPROVE / NEEDS-CHANGES / BLOCKED` verdict with
  issues ranked by severity.
- **Failure auto-escalation**: repeated step errors within a window (default 2 errors /
  60s) temporarily escalate the session to the strong tier (default 180s), expiring via
  TTL; sessions in `off` mode never escalate.
- **Configurable tiers (durable)**: `/tier set <strong|cheap> <provider> <model> [effort]` or the
  `tier_configure` tool can point either tier at any registered provider/model, configure
  the strong tier to follow the session selection, and set ordered fallback chains.
  Configuration persists in the `tier-router` settings namespace and survives restarts
  (pass `sessionOnly: true` for a transient change).
- **WebUI settings**: the Tier routing settings page configures providers, models,
  reasoning effort, follow-session behavior, fallback chains, routing mode, subagent policy,
  and DeepSeek peak scheduling. It uses the live model catalog when available and preserves
  custom routes when it is not.
- **Provider-aware peak scheduling**: optionally waits before a model step until peak pricing
  ends. The default provider list is `deepseek-official`, but WebUI can include exact IDs for
  relays that follow the same pricing. It checks the actual provider on every step, so fallback
  to a non-matching provider is not paused. Scope defaults to tier-routed sessions; an optional
  providers scope applies to all matching-provider tier sessions. `/tier peak inherit|on|off`
  persists a per-conversation override through the session event log.
- **Per-tier fallback chains**: if the primary
  model is unavailable (unknown model, quota, rate limit, missing/invalid credential,
  server/transport error, or any status >= 500 failure), the router changes route at the
  supported request-error boundary and retries the same step on the next entry. Remove
  every entry to disable fallback. Fallback state is per agent and tier, returns to the
  primary after the fallback TTL (default 5 min, `state.fallbackTtlMs`), and never
  crosses from a cheap chain to a strong chain during a plan transition.
- **Task-intensity reasoning effort**: the strong tier follows your session model
  selection by default (`/tier set strong follow-session`); the cheap tier starts at
  `medium` and raises itself to `high`/`max` (bounded by the model's declared efforts,
  e.g. deepseek models declare off/high/max) on cheap-tier retry errors, high-impact guard
  denials, or the `tier_escalate_effort` tool; `/tier effort <medium|high|max>` sets it
  manually. `tier_configure` and `/tier set` validate every effort against
  `llm.resolveModelInfo` when metadata is available.

  (pass `sessionOnly: true` for a transient change).
- **High-impact escalation gate (deterministic guard)**: while the cheap tier executes,
  `tools/pre-execute` denies high-impact tool calls and requires switching to the strong
  tier first — no reliance on model self-discipline. Guard rules (pure logic in
  `lib/pure.js`, unit-tested):
  - every `rm -rf` spelling: combined flags (`-rf`), split flags (`-r -f`), case variants
    (`-R`), long flags (`--recursive --force`), runner prefixes (`sudo rm -rf`, `busybox rm`);
  - destructive commands: `mkfs`, `dd if=`, `sudo`, `shutdown/reboot/halt`,
    `git push --force/-f`, `git clean -f*`, `find ... -delete` / `find ... -exec rm`,
    `python -c` with `shutil.rmtree` / `os.remove`, `curl|sh`, `wget|sh`,
    `chmod` on `.ssh`, `chown`;
  - sensitive paths: `.env` (whitelist for `.env.example/.template`), `credentials`/`secrets`
    with common extensions, `.ssh/`, private keys such as `id_rsa` (case-insensitive),
    `.pem`, `.key`;
  - prose never false-positives: `echo rm -rf`, `grep sudo` do not trigger
    (command-position anchored).
- **Subagent tiering**: `tier_worker` dispatches bounded task packets to a fresh subagent
  on a chosen tier (`agentOptions` model injection), with `outputSchema` (structured
  results), `toolFilter` (restrict worker tools), `maxDepth` (delegation-depth cap),
  `persona` (per-child persona) and `background` (run via the jobs service).
- **Role-based parallel delegation**: `tier_delegate` runs independent continuable children as
  `explorer`, `implementer`, `analyst`, or `verifier`, with explicit model tiers, scopes,
  acceptance criteria, concurrency budgets, and lifecycle controls. See [Orchestration](#orchestration)
  for the references, role boundaries, task contract, and deterministic safety model.
- **Escalation rules injected into the system prompt**: ambiguity unresolved,
  architecture / security / data integrity, two failed attempts, high-risk completion —
  the model is guided to call `tier_advisor` / `tier_review` at decision points.

## Orchestration

`tier_delegate` uses manager-style orchestration: the parent decomposes work, sends independent
bounded packets to specialized children, and remains responsible for synthesis and final decisions.
Children do not delegate further and are not peers negotiating a shared plan.

### References

The design adapts common ideas from these agent systems without copying their runtime model:

| Reference | Adopted idea | Project-specific adaptation |
| --- | --- | --- |
| [OpenAI Agents orchestration](https://developers.openai.com/api/docs/guides/agents/orchestration) | Manager-led workers and explicit handoffs | The parent retains ownership; children return evidence rather than transferring control |
| [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) | Focused role instructions and restricted tool sets | Tool filters are backed by a deterministic pre-execute guard, not prompt compliance alone |
| [CrewAI effective agents](https://docs.crewai.com/en/guides/agents/crafting-effective-agents) | Separate role, goal, working method, and expected output | Each role has a fixed workflow, stop condition, and evidence-oriented output contract |

### Design

1. **Delegate only independent work.** Dependencies are rejected until DAG scheduling exists; overlapping writer scopes are rejected across both the requested batch and active batches.
2. **Use the cheapest suitable tier.** Factual exploration and bounded implementation default to `cheap`; complex analysis and independent verification default to `strong`.
3. **Make authority explicit.** Every packet declares an objective, role, optional `readScope`, implementer `writeScope`, acceptance criteria, token budget, and timeout.
4. **Separate implementation from verification.** A verifier treats upstream summaries as claims and independently checks the affected scope and existing validation evidence.
5. **Enforce policy outside the prompt.** Role tool allowlists, local path scopes, writer collision admission, cold-recovery denial, and lifecycle ownership are deterministic runtime checks.
6. **Keep the parent accountable.** Child reports are evidence for the parent; they do not constitute automatic merge, approval, or final user-facing conclusions.

### Role Matrix

| Role | Default tier | Primary responsibility | File authority | Required result | Use when |
| --- | --- | --- | --- | --- | --- |
| `explorer` | `cheap` | Map files, entry points, callers, state transitions, tests, and configuration facts | Read-only; declared local `readScope` when provided | Facts, `path:line` evidence, affected components, unknowns, follow-ups | The parent needs a factual code map before deciding |
| `implementer` | `cheap` | Apply one bounded change using existing project patterns | `write`/`edit` only inside `writeScope`; can read `readScope + writeScope` | Changed files, behavior change, validation run, failed checks, remaining work, rollback risks | A self-contained change has a non-overlapping write scope |
| `analyst` | `strong` | Explain root cause or evaluate design alternatives and tradeoffs | Read-only; declared local `readScope` when provided | Hypotheses, evidence for/against, alternatives, recommendation, unresolved risks | The question requires reasoning rather than file discovery |
| `verifier` | `strong` | Independently assess whether claims and acceptance criteria are supported | Read-only; no shell commands; inspects code and existing validation evidence | `pass`, `pass-with-risk`, `fail`, or `blocked`, plus findings and required fixes | Implementation claims need an independent final check |

### Task Contract and Safety

A task packet has this shape:

```json
{
  "id": "verify-auth",
  "role": "verifier",
  "task": "Check the authentication regression fix",
  "readScope": ["lib/auth/**", "tests/auth/**"],
  "acceptance": ["Confirm the failing path is covered", "List unverified claims"],
  "maxTokens": 16000,
  "timeoutMs": 900000
}
```

- Omitting `readScope` preserves workspace-wide local reads for compatibility; `readScope: []` disables local reads.
- An implementer's effective read scope includes its `writeScope`. Only implementers receive `write` and `edit`.
- Local `read`, `grep`, `glob`, and image paths are checked against scope. Parent traversal and symlink/Windows-junction traversal are denied.
- HTTP(S) images and durable uploaded-image references are external inputs outside local `readScope`; `file:` URLs and malformed attachment-like strings remain local.
- Role children cannot use shell, unknown tools, `tier_route`, or `tier_escalate_effort`. A verifier therefore inspects existing command/test evidence rather than claiming to run it.
- Missing, malformed, or unrecoverable child descriptors fail closed. The parent must re-dispatch with a valid role and scope.
- `tier_batch_status` reports lifecycle and fallback state; `tier_batch_cancel` can cancel only work owned by the calling parent.

### Capability Coverage

**Available now**

- Role/task contracts, four built-in roles, continuable children, bounded parallel admission, and stable child IDs.
- Writer-collision checks, batch lifecycle, status/cancel tools, concurrency/token/timeout budgets, and fallback diagnostics.
- Deterministic path/tool guards, fail-closed child recovery, and provider-aware scheduling.

**Not included**

- Automatic dependency graphs, cross-process batch recovery, sibling messaging, and versioned artifact exchange.
- Git worktree/integration automation, Council voting, custom roles, automatic role/tier selection, and historical cost/success estimation.

## Peak Scheduling

Peak scheduling is evaluated before each model step instead of being permanently attached to a
conversation. A fallback can therefore enter or leave scheduling as its actual provider changes.

### Decision Order

1. Peak scheduling must be globally enabled and the current time must be inside a configured peak window.
2. The step's actual provider must exactly match an entry in `peakScheduleProviders`.
3. `/tier peak off` disables waiting for the current conversation; `/tier peak on` enables it for an eligible provider.
4. With `inherit`, `peakScheduleScope=routed` requires Tier Router ownership, while `providers` accepts every matching-provider Tier session.

Session overrides are stored as `tier/peak-schedule` events, so they survive conversation reloads.
Outside a configured peak window, every session continues immediately.

### Session Matrix

The matrix assumes `deepseek-official` is selected in `peakScheduleProviders` and the default
`routed` scope is active unless the row contains an explicit session override.

| Session type | Actual provider | Wait? |
| --- | --- | --- |
| `tier auto/strong/cheap` | `deepseek-official` | Yes |
| `tier auto/strong/cheap` | Other provider | No |
| `tier off` | `deepseek-official` | No |
| Delegated main | `deepseek-official` | No |
| `tier_worker` / delegate child | `deepseek-official` | Yes |
| Manually selected DeepSeek, unmanaged by Tier Router | `deepseek-official` | No |
| Any session with `/tier peak on` | `deepseek-official` | Yes |
| Any session with `/tier peak off` | Any provider | No |

### Configuration

- WebUI configures the global enable switch, `routed | providers` scope, exact provider IDs, action, timezone, and peak windows.
- Provider IDs are exact matches; add relays only when they follow the same pricing schedule.
- `/tier peak status` shows the current conversation override and eligibility.
- `/tier peak inherit|on|off` changes only the current conversation.

## Installation

> **Plane note.** `dsh-tier-router` routing remains **agent-plane**: tools,
> slash commands, prompt sections, and routing listeners mount only when a
> session uses `tiered`. Its profile bundle now has one host-only responsibility:
> synchronize the packaged `tiered` preset into DSH's discovery root on startup.

```sh
# 1. Install into the profile. The host bundle synchronizes the packaged
#    tiered preset into ~/.dsh/.agent-presets on the next DSH startup.
dsh plugin --profile web add dsh-tier-router

# Local development uses the same installation path:
dsh plugin --profile web add .

# 2. Restart DSH, then choose "tiered" in the preset picker
#    for a new session (or make it the profile default through agent-presets).
#    No manual preset copy is required.
```

Uninstall: run `dsh plugin --profile web remove dsh-tier-router`; the next DSH
startup no longer updates the `tiered` preset. Delete
`~/.dsh/.agent-presets/tiered` separately only when it is no longer wanted.

Installation is verified in practice: the package resolves from the profile
store, the shipped `agent-presets/tiered` preset (a `standard` copy plus the
`- id: tier-routing / name: dsh-tier-router` row) passes
`agentPresets.standingKeyFor` mount validation, module loading is smoke-tested,
and `npm pack` ships a clean tarball (lib + patch + preset + README/LICENSE).

### Post-install acceptance checklist

1. **Restart** DSH: kill the process LISTENing on the web port first
   (`lsof -tiTCP:<port> -sTCP:LISTEN | xargs kill -9`), then start it again.
2. **Open a NEW session** — existing sessions keep the preset they were created
   with (this is by design).
3. Run `/tier status` — it must report:
   - `config persisted: yes (tier-router settings namespace)`,
   - both tiers with their provider/model/effort,
   - a non-empty `diag:` line with live counters.
4. The `tier_status`, `tier_route`, `tier_configure`, `tier_advisor`,
   `tier_review`, `tier_worker`, `tier_delegate`, `tier_batch_status`, and
   `tier_batch_cancel` tools must be callable in that session.
5. While executing on the cheap tier, a high-impact command (e.g. `rm -rf`,
   `sudo …`) must be denied by the guard with an escalation hint.
6. `/tier set strong <provider> <model> [effort]` must reply `Saved to
   tier-router settings.` and survive a restart.

If `/tier status` is unavailable, the row is missing from the session's preset
(see Installation) or the session predates the preset switch.

## Usage

### Slash commands (typed in the composer; they affect only the current session)

```
/advisor <question>                          # one strong-tier consultation
/tier status                                # routing state, escalation state, diagnostics
/tier strong | cheap                        # force one tier for this session (optionally persist as session default)
/tier auto                                  # restore auto for this session (plan -> strong, execution -> cheap)
/tier delegated                             # keep the main session on the model picker; tier only subagents
/tier off                                   # disable routing for this session, restore its default model (other sessions unaffected)
/tier plan                                  # auto + enter plan mode, apply the strong header immediately
/tier models                                # list registered providers and their models
/tier set <strong|cheap> <provider> <model> [effort]
/tier subagent <inherit|cheap|strong>       # policy used to classify subagent execution (guard)
/tier review <focus>                        # strong-tier review
/tier peak <status|inherit|on|off>             # inspect or override peak scheduling for this session
```

Sample output (`/tier status`):

```
Tiered model routing
  mode: global=auto, this session=auto (per-session via /tier strong|cheap|auto|delegated|off; escalate: 2 errors / 60s window -> 180s strong)
  strong: deepseek-official/deepseek-v4-pro (max)
  cheap:  deepseek-official/deepseek-v4-flash (medium)
  subagents: inherit
  diag: requestSteps=42 guardChecks=31 guardDenies=3 headerWrites=4 errorsSeen=0 escalations=0
  session default: deepseek-official/deepseek-v4-pro (max)
  providers: deepseek-official, opencode-go, minimax
```

### Model tools (called by the model when needed)

| Tool | Purpose |
| --- | --- |
| `tier_advisor` | Strong-tier consultation: one question + evidence -> advice / risks / acceptance criteria |
| `tier_review` | Strong-tier review: change set + validation results -> verdict with ranked issues |
| `tier_route` | Set **this session's** tier (strong/cheap/auto/delegated/off, optionally persisted) |
| `tier_configure` | Reconfigure either tier's provider/model/effort and the subagent policy |
| `tier_worker` | Dispatch a bounded task packet to a one-shot subagent on a chosen tier; supports outputSchema / toolFilter / maxDepth / persona |
| `tier_delegate` | Create a tracked batch of role-based continuable children; applies admission, token, and timeout budgets |
| `tier_batch_status` | Inspect caller-owned batch/node lifecycle, routes, timing, summaries, errors, and fallback count |
| `tier_batch_cancel` | Cancel queued nodes or asynchronously interrupt running caller-owned children |
| `tier_status` | Read-only diagnostics: global & session tiers, escalation state, listener counters, effective tier |

## Configuration

Runtime configuration (no restart needed):

```sh
/tier set strong deepseek-official deepseek-v4-pro max
/tier set cheap deepseek-official deepseek-v4-flash medium
```

`/tier set` and `tier_configure` persist the tier configuration in the `tier-router`
settings namespace (survives restarts; pass `sessionOnly: true` for a transient change).
`tier_route strong|cheap|delegated` scopes to the current session and does NOT persist by default;
pass `persist: true` to also write the session default model (`agent-default-model`).
Failure auto-escalation parameters (threshold / window / TTL) are currently built-in
constants; configurable in a later version.

## Tests

```sh
npm test        # node:test — 122 cases: routing, child safety, guard, fallback, peak scheduling, orchestration, packaging, and runtime smoke coverage
npm run check   # syntax check for the entry point and every lib runtime/adapter module
```

Verified in live multi-round sessions (dynamic-plugin form):

| Area | Result |
| --- | --- |
| Main-session per-step routing (durable log evidence) | ✅ `request/header` events show the pro -> flash switch |
| Guard matrix (auto/strong/off) | ✅ auto denies / strong allows / off allows + restores default / auto-restored denies |
| Guard hardening (split flags, runner prefixes, prose, .env whitelist, case) | ✅ 7/7 live probes |
| Tools, positive paths | ✅ advisor/review hit the strong tier; route modes; configure; worker on both spawn and fork providers |
| Worker options | ✅ outputSchema structured result, toolFilter restriction, maxDepth rejection, invalid filter error |
| Tools, negative paths | ✅ invalid provider rejected, invalid subagent provider error |
| Subagent tiering | ✅ cheap tier on flash, strong tier on pro (child logs + return values) |
| Failure-escalation event path | ✅ `agent/error` fires, counters increment, off mode correctly skips |
| Lifecycle | ✅ stop removes guard & tools; re-run restores everything and the guard works |
| Persistence | ✅ `agent-default-model` written |
| Cross-turn listener survival | ✅ diagnostic counters keep incrementing across turns |

## FAQ

**Q: Why was another session's model switched automatically?**
Early versions were process-global. Since v0.3.0 `/tier` commands scope to the **current
session** only; other sessions default to `auto` independently. A session that should not
be managed runs `/tier off` to opt out.

**Q: The tier switch did not take effect immediately?**
Tier switches are written to the session header before the step is built, so they apply
from the **next step** (one-step delay).

**Q: How do I use subscription-channel models (OpenCode Go / MiniMax)?**
Run `/tier models` to confirm the provider is registered and its models are configured,
then `/tier set cheap opencode-go deepseek-v4-flash`. pi-ai-style providers must declare
`baseURL` / `api` / `models` in settings.yaml, otherwise every model id is rejected.

**Q: A high-impact action was blocked. What now?**
The guard's message tells you: switch to the strong tier first (`tier_route strong` or
`/tier strong`) and re-issue — the block exists precisely to keep the cheap tier from
running destructive actions directly.

**Q: `/tier` does not appear after installing the bundle?**
The package is an agent-plane plugin: it must be a row in the agent preset your
session uses (see Installation). A host bundle row alone activates nothing —
agent-plane services (`tools`, `commands`, `systemPrompt`) are only reachable
from the preset scope, and this package ships no host insert by design. After
adding the row, restart `dsh web` and verify with `/tier status`. (The
dynamic-plugin form is a process-local temporary instance and disappears on
restart.)

## Known limitations

- Tier switches take effect from the next step (the header is written before the step builds).
- The subagent policy (`/tier subagent`) is process-wide and classifies child execution
  for the guard. A worker's tier is fixed at creation (`tier_worker` agentOptions); built-in
  `subagent`/`subagent_fork` children inherit the parent's model route.
- The full live "fail -> self-heal" sequence for failure auto-escalation has been verified
  at the event path and unit-logic level; trigger it live per the FAQ if desired.

## License

MIT