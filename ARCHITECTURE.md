# Helios System Architecture

Helios is an **Autonomous Zero-Cost AI Software Factory** built as a downstream extension of [Cloudflare VibeSDK](https://github.com/cloudflare/vibesdk) (baseline commit `32c9e429cd2712ea5959a89f65ae434162b89229`, MIT License preserved in [LICENSE](./LICENSE)). It orchestrates specialized AI engineering roles across durable Cloudflare Workers primitives and zero-cost external inference/sandbox providers while strictly enforcing `$0/month` recurring out-of-pocket spend in `FREE_ONLY` mode.

---

## 1. Four Logical Planes & Typed Contracts

Helios separates responsibilities into four strictly typed planes whose schemas and contracts live in `shared/helios/` (strict TypeScript + Zod v4, zero `any` types):

```mermaid
flowchart TB
    subgraph CP["1. Control Plane (Cloudflare Workers + Static Assets + D1 + SQLite DOs)"]
        UI["React 19 / Vite 8 / Kumo / Monaco / React Flow UI"]
        API["Hono API & Auth / CSRF / Rate-Limit / Audit"]
        ORCH["HeliosOrchestratorDO + HeliosTaskWorkflow"]
        D1[("Cloudflare D1\n(22 VibeSDK + 22 Helios Tables)")]
    end

    subgraph IP["2. Intelligence Plane (Unified Intelligence Router)"]
        ROUTER["Helios Intelligence Router\n+ /api/v1/openai Endpoint"]
        QUOTA["HeliosQuotaCoordinatorDO\n(Atomic Reservations & Kill Switches)"]
        GROQ["Groq Free\n(Primary Fast)"]
        OR["OpenRouter :free\n(Triple-Locked)"]
        WAI["Workers AI Free\n(Allowlisted 10K Neurons/d)"]
        OPT["Optional Gated:\nGemini Non-EEA / NIM Dev / Ollama"]
    end

    subgraph EP["3. Execution Plane (Multi-Harness & Ephemeral Sandboxes)"]
        THINK["ThinkAgent DO\n(@cloudflare/think)"]
        PI["HeliosPiAgentDO\n(Pi Durable ~1.6.1)"]
        SPACE["SpaceDO (SqlBackend)\nSQLite FS + isomorphic-git"]
        MODAL["Modal Linux Sandbox\n(FastAPI HTTPS Gateway + OpenCode)"]
        GHA["GitHub Actions CI\n(Linux / macOS XcodeGen)"]
    end

    subgraph DP["4. Deployment & Preview Plane"]
        T1["Tier 1: In-Browser Preview"]
        T2["Tier 2: Modal Dev Tunnel"]
        T3["Tier 3: GitHub Actions / Pages"]
        T4["Tier 4: Free Worker / Static Assets"]
        GH[("GitHub Repositories\n(Authoritative Git History & PRs)")]
    end

    UI --> API
    API --> ORCH
    API --> D1
    ORCH --> THINK
    ORCH --> PI
    ORCH --> MODAL
    THINK --> SPACE
    THINK --> ROUTER
    PI --> ROUTER
    MODAL -- "Short-Lived Scoped Token" --> ROUTER
    ROUTER --> QUOTA
    ROUTER --> GROQ
    ROUTER --> OR
    ROUTER --> WAI
    ROUTER --> OPT
    MODAL --> T2
    GHA --> T3
    SPACE --> GH
    MODAL --> GH
    ORCH --> T1
    ORCH --> T4
```

### Shared Contract Modules (`shared/helios/`)

| Module | Plane | Core Contracts |
|---|---|---|
| `shared/helios/cost-policy.ts` | Cross-cutting | `CostPolicyConfig` (`FREE_ONLY`, `ALLOW_PAID_MODELS`, `ALLOW_PAID_FALLBACK`, `ALLOW_AUTOMATIC_UPGRADES`, `MAX_OUT_OF_POCKET_SPEND_USD`), `FreeAllowanceClassification`, `ProviderAllowanceSpec`, `UsageSnapshot` (`live_provider_reported` vs `local_estimate`), `KillSwitchState`, `CostEvaluationRequest` / `CostEvaluationDecision` |
| `shared/helios/intelligence.ts` | Intelligence | `InferenceProviderId` (`groq`, `workers_ai`, `openrouter`, `gemini`, `nvidia_nim`, `ollama`, `openai_compatible`), `ModelCapabilityProfile`, `ProviderQuotaPolicy`, `QuotaReservation`, `InferenceRequest` / `InferenceResponse` / `InferenceStreamChunk`, `RoutingPolicy`, `ProviderHealthSnapshot`, `FallbackEvent` |
| `shared/helios/agents.ts` | Execution | `AgentRoleId` (12 built-in roles + custom), `HarnessType` (`cloudflare_think` \| `pi_durable` \| `opencode_sandbox`), `AgentDefinition`, `AgentTeamDefinition`, `AgentSessionState`, `AgentCheckpoint`, `AgentActivityEvent` |
| `shared/helios/orchestration.ts` | Control | `TaskState` (11 states), `TaskNode`, `TaskDependency`, `TaskGraph`, `WorkflowEvent`, `ApprovalRequest`, `SdlcStage` (19 stages), `VerificationEvidence` |
| `shared/helios/execution.ts` | Execution & Deployment | `ExecutionProviderId` (`modal`, `e2b`, `local_wsl`, `github_actions`, `browser_preview`), `ProjectType` (13 project types), `WorkspaceSpec`, `SandboxSession`, `CommandExecutionResult`, `PreviewTier` (Tiers 1–4), `PreviewSession`, `DeploymentTarget`, `DeploymentCompatibilityReport`, `DeploymentRecord` |
| `shared/helios/github-mcp-security.ts` | Security & Integrations | GitHub repo/branch/commit/PR/issue/workflow/webhook contracts; MCP server registration, capability, permission & agent allowlist contracts; `SecurityAuditRecord`, `SecretRedactionReport`, `DataGovernancePolicy` |
| `shared/helios/index.ts` | Barrel | Re-exports all four-plane types and Zod v4 validators |

---

## 2. How Helios Extends Cloudflare VibeSDK

Helios preserves VibeSDK's proven core runtime and UI while isolating all Helios-specific infrastructure so upstream merges remain clean and low-conflict.

### Preserved Upstream VibeSDK Components

- **Agent Runtime**: `ThinkAgent` (`worker/agents/think/ThinkAgent.ts`), `ThinkCodingBehavior` (`worker/agents/core/behaviors/think.ts`), workspace adapter (`space-workspace-ops.ts`), prompts/skills, and `CodeGeneratorAgent` + WebSocket protocol (`worker/api/websocketTypes.ts`).
- **Workspace Layer (`SpaceDO`)**: `space/src/space/durable-object.ts` using its built-in free-eligible **`SqlBackend`** (`@cloudflare/shell` Workspace + `isomorphic-git` inside SQLite DO storage) when `ENABLE_ARTIFACTS="false"` and `ARTIFACTS` is unbound.
- **Security & State Primitives**: `UserSecretsStore` (preserving its non-throwing `null`/`boolean` RPC contract), `DORateLimitStore` (SQLite DO rate limiting), Hono middleware (`worker/app.ts`: secure headers, CORS, double-submit CSRF, default `ownerOnly` auth on `/api/*`), and D1 + Drizzle ORM (`worker/database/schema.ts`).
- **Frontend Stack (`src/`)**: React 19, Vite 8 + `@cloudflare/vite-plugin`, Tailwind CSS v4 (CSS-first in `src/index.css`), `@cloudflare/kumo` (preferred for new UI), `@phosphor-icons/react`, Monaco Editor, React Flow (`@xyflow/react`), TanStack Query v5 (`src/lib/query-client.ts`, `src/lib/query-keys.ts`), and `src/lib/api-client.ts`.

### Stripped Paid Bindings & `FREE_ONLY` Runtime Hardening

Upstream `wrangler.jsonc` remains untouched for clean upstream diffing. Helios deploys with **`wrangler.free.jsonc`**, which omits every paid-only binding and enforces zero-cost `vars`:

| Upstream Binding / Setting | Status in `wrangler.free.jsonc` | Runtime Guard / Replacement |
|---|---|---|
| `worker_loaders` (`LOADER`) & DO Facets | **Removed** | Guarded in `space/src/space/durable-object.ts` & `worker/api/handlers/space-preview.ts`; replaced by Tiered Previews (Tiers 1–4). |
| `containers` & `Sandbox` DO (`UserAppSandboxService`) | **Removed** | Guarded in `worker/index.ts`; replaced by Modal Linux Sandbox FastAPI gateway (`infrastructure/modal/sandbox_gateway.py`). |
| `artifacts` (`ARTIFACTS`) | **Removed** (`ENABLE_ARTIFACTS="false"`) | `SpaceDO` selects `SqlBackend`; GitHub holds durable version history. |
| `dispatch_namespaces` (`DISPATCHER`) | **Removed** | `isDispatcherAvailable(env)` fails closed cleanly. |
| `r2_buckets` (`TEMPLATES_BUCKET`) | **Removed** (card-activation caveat) | Guarded in `worker/utils/images.ts`; small metadata/assets use D1/Static Assets/GitHub. |
| `unsafe.bindings` (`API_RATE_LIMITER`, `AUTH_RATE_LIMITER`) | **Optional / Omitted** | `worker/services/rate-limit/rateLimits.ts` falls back to free `DORateLimitStore`. |
| Hardcoded `routes` & `workers_dev: false` | **Replaced** (`workers_dev: true`) | `worker/index.ts` & `worker/config/security.ts` allow `*.workers.dev` cleanly when `CUSTOM_DOMAIN` is unset. |
| `run_worker_first: true` | **Scoped** to dynamic API/auth/webhook paths | Static SPA assets served free & unlimited without burning 100K/day Worker quota. |
| `tail_consumers` | **Forbidden** | Free Cloudflare Observability (0.5 GB/day, 7d) with bounded `head_sampling_rate`. |

---

## 3. Unified Intelligence Router Architecture

All LLM requests across `ThinkAgent`, `HeliosPiAgentDO`, background orchestrator steps, and sandboxed OpenCode agents pass through the **Helios Intelligence Router**.

### Atomic Quota Control (`HeliosQuotaCoordinatorDO`)

`HeliosQuotaCoordinatorDO` is a SQLite-backed Durable Object that acts as the single authority for free-tier consumption:

1. **Cost Policy Pre-Check**: Evaluates `CostEvaluationRequest` against `FREE_ONLY=true`, kill switches (global and per-provider), data governance flags (`confidentialRepo`, `allowEeaGemini`, `allowPrototypingProviders`), and the Workers AI 9-model paid exclusion list.
2. **Atomic Reservation**: Before issuing any upstream HTTP request, the router reserves estimated RPM, RPD, TPM, TPD, or Workers AI Neurons in SQLite inside `HeliosQuotaCoordinatorDO`, preventing concurrent tasks from racing past daily caps.
3. **Reconciliation & Truthful Telemetry**: After completion, actual token/neuron counts update the reservation. Usage snapshots explicitly distinguish `live_provider_reported` values (e.g., provider response headers or `GET https://openrouter.ai/api/v1/key`) from `local_estimate` counters.
4. **Provider-Specific Guardrails**:
   - **Groq Free**: Enforces prompt-size budgeting (**< 6,000 tokens/call**) so single turns do not trip Groq's 8,000 TPM limit (`413`/`429`); oversized prompts route directly to OpenRouter `:free` or long-context free Workers AI models (`@cf/google/gemma-4-26b-a4b-it`, `@cf/openai/gpt-oss-120b`).
   - **OpenRouter `:free`**: Enforces `:free` suffix on both primary `model` and every `models` fallback entry, sets `provider.allow_fallbacks: false` when pinning, caps `max_tokens`, and relies on $0 account balance (`402` fail-closed).
   - **Workers AI Free**: Enforces the free-model allowlist (blocking the 9 paid-only frontier models), routes via AI Gateway with `cf-aig-no-wholesale: true` (and `byok_only: true`), and reserves a daily neuron safety buffer under 10,000 Neurons/day.
   - **Gated Providers**: Gemini Free (`GEMINI_FREE_ENABLED=false` default) requires non-EEA/CH/UK + non-confidential repo attestation; NVIDIA NIM (`ALLOW_PROTOTYPING_PROVIDERS=false` default) is restricted to local evaluation only.
5. **Fallback & Graceful `WAITING_FOR_QUOTA`**:
   - If a provider returns `429`, `5xx`, or lacks remaining quota, the router evaluates ordered free fallbacks — **never replaying** requests marked with non-replayable side effects.
   - If *all* eligible free providers are exhausted, the router returns a structured quota exhaustion signal with the earliest provider reset timestamp (`00:00 UTC` or rolling minute window). The orchestrator transitions the task to **`WAITING_FOR_QUOTA`** and sleeps via Durable Object alarm / Workflow sleep (**0 GB-s** and **0 CPU** while parked), resuming automatically when quota resets.

### OpenAI-Compatible Gateway (`/api/v1/openai`) for OpenCode

Sandboxed agents (OpenCode running inside Modal Linux containers) never receive raw Groq, OpenRouter, or Cloudflare API keys. Instead:

- The Control Plane mints a short-lived, task-scoped `HELIOS_SANDBOX_TOKEN` and writes `opencode.json` pointing `@ai-sdk/openai-compatible` at `https://<helios-worker>.workers.dev/api/v1/openai`.
- Every sandbox inference request hits `/api/v1/openai`, validates the scoped token, applies full `HeliosQuotaCoordinatorDO` cost/governance/quota enforcement, and proxies the response using server-custodied Workers Secrets.

---

## 4. Durable Multi-Agent Execution & 12-Role Software Engineering Org

### Unified `AgentHarness` Interface

Helios decouples agent orchestration from harness mechanics via a common `AgentHarness` abstraction supporting three execution backends:

| Harness (`HarnessType`) | Runtime Location | Underlying Tech | Best Suited For | How Intelligence Router Plugs In |
|---|---|---|---|---|
| **`cloudflare_think`** | SQLite DO (`ThinkAgent`) | `@cloudflare/think` + `SpaceDO` (`SqlBackend`) | Interactive coding chat, tree sessions, FTS5 search, fast Workspace file edits | Overrides `Think.getModel()` to return an AI SDK `LanguageModel` backed by Helios Intelligence Router |
| **`pi_durable`** | SQLite DO (`HeliosPiAgentDO`) | `agents/harness/pi` + `@earendil-works/pi-durable@~1.6.1` | Long-running autonomous multi-step roles (planning, architecture, review, triage) with crash recovery, 30 s heartbeats, hibernation (0 GB-s), and batched SQLite writes (`persistWithinMs: 1000`) | Registers deterministic custom `heliosProvider` via `createProvider()` (`@earendil-works/pi-ai`) calling the in-Worker router directly (preserving Free's 50-subrequest limit); human approvals via `beforeTool` + `harness.signal()` |
| **`opencode_sandbox`** | Modal Linux Sandbox | `opencode run --format json` / `opencode serve` (`opencode-ai@1.19.6`) | Full shell/build/test/Playwright/multi-language compilation workflows requiring Linux binaries | `opencode.json` points at Helios `/api/v1/openai` with scoped `HELIOS_SANDBOX_TOKEN` |

### 12 Built-In Software Engineering Roles (`AgentRoleId`)

Each role has a typed `AgentDefinition` (`systemInstructions`, `modelRequirements`, `harnessPreference`, `allowedTools`, `workspacePermissions`, `maxExecutionSteps`, `tokenBudget`, `retryBudget`, JSON input/output schemas, and `approvalRequirements`), and operators can compose custom roles and `AgentTeamDefinition` presets:

| # | Role ID | Primary Responsibility | Default Harness |
|---|---|---|---|
| 1 | `product_manager` | Requirements elicitation, user stories, acceptance criteria, scope validation | `pi_durable` |
| 2 | `software_architect` | System design, stack/compatibility decisions, ADRs, API/DB contracts | `pi_durable` |
| 3 | `project_manager` | DAG decomposition, milestone tracking, dependency scheduling, unblock escalation | `pi_durable` |
| 4 | `frontend_engineer` | React/Vite/Tailwind/Kumo/UI state & client integration | `cloudflare_think` / `opencode_sandbox` |
| 5 | `backend_engineer` | Worker/API routes, services, integrations, server business logic | `cloudflare_think` / `opencode_sandbox` |
| 6 | `database_engineer` | Schema design, idempotent SQL migrations, query performance & indexing | `pi_durable` / `opencode_sandbox` |
| 7 | `ui_ux_engineer` | Design system tokens, layout ergonomics, accessibility, responsive states | `cloudflare_think` |
| 8 | `qa_engineer` | Unit/integration/Playwright E2E test suites, regression & browser verification | `opencode_sandbox` |
| 9 | `security_engineer` | Threat modeling, secret/SSRF/auth audits, dependency & policy review | `pi_durable` |
| 10 | `code_reviewer` | Diff inspection, contract compliance, type safety, maintainability gates | `pi_durable` |
| 11 | `devops_engineer` | CI/CD workflows, `wrangler.free.jsonc` preflight, preview & deployment pipelines | `opencode_sandbox` |
| 12 | `documentation_engineer` | Architecture docs, API references, runbooks, changelogs, onboarding guides | `pi_durable` |

---

## 5. Deterministic Task Orchestration & 19-Stage Automated SDLC

Helios replaces open-ended, non-deterministic agent loops with a persisted **Directed Acyclic Graph (DAG)** managed by **`HeliosOrchestratorDO`** (SQLite DO) and **`HeliosTaskWorkflow`** (Cloudflare Workflows, `HELIOS_TASK_WORKFLOW`).

### 11 Deterministic Task States (`TaskState`)

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> READY: Dependencies Defined
    READY --> QUEUED: All Upstream Tasks COMPLETED
    QUEUED --> RUNNING: Harness Slot Acquired
    RUNNING --> WAITING_FOR_QUOTA: Free Quota Exhausted (Sleep Until Reset)
    WAITING_FOR_QUOTA --> QUEUED: Reset Window Reached
    RUNNING --> WAITING_FOR_COMPUTE: Sandbox Concurrency / Budget Wait
    WAITING_FOR_COMPUTE --> QUEUED: Sandbox Available
    RUNNING --> WAITING_FOR_APPROVAL: HITL Gate Triggered
    WAITING_FOR_APPROVAL --> RUNNING: Human Approved
    WAITING_FOR_APPROVAL --> CANCELLED: Human Rejected
    RUNNING --> VERIFYING: Outputs Produced
    VERIFYING --> COMPLETED: VerificationEvidence Passed
    VERIFYING --> FAILED: Verification Failed (Retries Exhausted)
    VERIFYING --> QUEUED: Repair Task / Retry Scheduled
    RUNNING --> FAILED: Unrecoverable Error
    DRAFT --> CANCELLED
    READY --> CANCELLED
    QUEUED --> CANCELLED
    RUNNING --> CANCELLED
```

- **Strict Evidence Gate**: A task cannot transition from `VERIFYING` to `COMPLETED` without persisted `VerificationEvidence` (build exit code, typecheck, lint, test results, review findings, and security check results appropriate to the task).
- **Zero-Idle-Cost Waiting**: Workflows `step.sleep()` / `step.waitForEvent()` and DO alarms consume **0 CPU** and **0 GB-s** while tasks are parked in `WAITING_FOR_QUOTA`, `WAITING_FOR_COMPUTE`, or `WAITING_FOR_APPROVAL`.

### 19-Stage Automated SDLC Pipeline (`SdlcStage`)

| Phase | Stages |
|---|---|
| **1. Discovery & Design** | (1) Intake & Classification → (2) Product Specification → (3) Architecture & Stack Compatibility Check → (4) Cost & Governance Policy Check → (5) DAG Task Decomposition |
| **2. Workspace & Setup** | (6) Repository & Branch Provisioning → (7) Environment & Sandbox Bootstrap |
| **3. Implementation** | (8) Schema & Contract Authoring → (9) Backend & API Implementation → (10) Frontend & UI Implementation → (11) Integration & Wiring |
| **4. Verification** | (12) Static Verification (Typecheck / Lint / Preflight) → (13) Automated Testing (Unit / Integration / E2E) → (14) Security & Secret Audit → (15) Automated Code Review & Repair Loop |
| **5. Preview & Delivery** | (16) Tiered Preview Build & Smoke Check → (17) Human Approval Gate (PR Merge / Deploy) → (18) Deployment & Post-Deploy Health Verification → (19) Documentation, Audit Archival & Cleanup |

---

## 6. Tiered Preview Architecture & Deployment Compatibility Routing

Because Cloudflare Dynamic Workers (`worker_loaders`), Containers, and Workers for Platforms are strictly paid-only, Helios implements a **4-Tier Zero-Cost Preview Architecture** (`PreviewTier`):

| Tier | Contract ID | Mechanism | Supported Project Types | Cost & Quota Impact |
|---|---|---|---|---|
| **Tier 1** | `tier1_browser` | In-browser static/bundler preview inside sandboxed `iframe` | `static`, lightweight `react_vite` | **$0**, 0 Worker requests, 0 sandbox minutes |
| **Tier 2** | `tier2_modal_dev` | Ephemeral dev server inside Modal Linux Sandbox exposed via authenticated tunnel URL | `react_vite`, `node`, `python`, `nextjs`, `rust`, `dotnet`, `cloudflare_worker` (local `wrangler dev`) | Drawn from Modal Starter $30/mo credit (hard-capped by $0 Spend Limit + idle timeout) |
| **Tier 3** | `tier3_ci_static` | GitHub Actions build + artifact / GitHub Pages preview (`.github/workflows/static-preview.yml`) | `static`, `react_vite`, static-exported `nextjs`, docs sites | **$0 unlimited** on public repos (1x Linux minutes on private repos) |
| **Tier 4** | `tier4_free_worker` | Deployable Cloudflare Workers Static Assets / Free Worker (`*.workers.dev`) | `cloudflare_worker`, `cloudflare_fullstack`, `react_vite` | **$0** on Cloudflare Workers Free (subject to 64 MiB bundle / 10 ms CPU / 100K req/day) |

### Deployment Compatibility Routing (`DeploymentCompatibilityReport`)

Before attempting deployment, Helios inspects the project's `ProjectType`, bundle size, runtime dependencies (e.g., native Node modules, gRPC, desktop/mobile binaries), and required bindings to route cleanly to a valid `DeploymentTarget`:

- **`cloudflare_workers_assets`**: Static sites, React/Vite SPAs, and Workers-compatible full-stack apps (using only free-tier bindings).
- **`cloudflare_pages` / `github_pages`**: Pure static frontends and documentation outputs.
- **`source_export_blocked`**: Projects that cannot run directly on Cloudflare Workers Free (e.g., native desktop `tauri`/`electron`, `swift_ios`, heavy Python/Rust/Node servers needing persistent TCP/native binaries). Helios produces an explicit `DeploymentCompatibilityReport` explaining why direct Workers deployment is incompatible, generates CI build workflows (including `.github/workflows/ios-xcodegen.yml` for Swift/iOS), and exports clean source PRs to GitHub rather than attempting broken deploys.

---

## 7. Persistence Model

Helios splits state across three zero-cost tiers to respect Cloudflare D1 and DO SQLite daily write limits (100K rows written/day each):

| Tier | Backing Store | Authoritative For | Key Tables / Mechanisms |
|---|---|---|---|
| **1. Relational Metadata** | **Cloudflare D1** (`DB`, 500 MB/DB free) | Multi-project catalog, users, sessions, tasks, DAG dependencies, approvals, provider configs, usage/cost records, build/test/review evidence, audit trails | 22 existing VibeSDK tables (`worker/database/schema.ts`) + 22 Helios tables (`worker/database/helios-schema.ts`, `migrations/0009_helios_core.sql`): `helios_projects`, `helios_repositories`, `helios_agents`, `helios_agent_teams`, `helios_agent_sessions`, `helios_tasks`, `helios_task_dependencies`, `helios_events`, `helios_approvals`, `helios_model_providers`, `helios_model_profiles`, `helios_quota_reservations`, `helios_usage_records`, `helios_execution_providers`, `helios_workspaces`, `helios_build_results`, `helios_test_results`, `helios_review_findings`, `helios_deployments`, `helios_mcp_servers`, `helios_audit_records`, `helios_cost_controls`. |
| **2. Hot Active State** | **SQLite Durable Objects** (`new_sqlite_classes`) | Atomic quota reservations (`HeliosQuotaCoordinatorDO`), active task/DAG state machines (`HeliosOrchestratorDO`), live agent conversations & checkpoints (`ThinkAgent`, `HeliosPiAgentDO`), active workspace FS (`SpaceDO` `SqlBackend`), rate limits (`DORateLimitStore`), encrypted user secrets (`UserSecretsStore`) | Hibernatable WebSockets (0 GB-s idle), batched writes (`persistWithinMs`), alarm-driven recovery. |
| **3. Durable Source History** | **GitHub Repositories** (via GitHub App) | Authoritative git branches, commits, pull requests, issues, release artifacts, CI logs | Replaces paid Cloudflare Artifacts (`ARTIFACTS`) for permanent multi-branch source history at $0. |

---

## 8. Upstream VibeSDK Sync Strategy

Helios maintains clean upstream compatibility with `cloudflare/vibesdk` (full runbook in [docs/UPSTREAM_SYNC.md](./docs/UPSTREAM_SYNC.md)):

- **Remote Isolation**: `upstream` points to `https://github.com/cloudflare/vibesdk.git` with push URL set to `DISABLED`.
- **Conflict Minimization**:
  - Upstream `wrangler.jsonc` is left untouched; Helios deploys via `wrangler.free.jsonc`.
  - Helios database tables live in `worker/database/helios-schema.ts` with a single re-export line in `worker/database/schema.ts` and additive migrations (`migrations/0009_helios_core.sql`+).
  - Helios contracts live in `shared/helios/` and runtime modules in `worker/helios/`, minimizing edits to upstream files to surgical `FREE_ONLY` guards.
- **Sync Gate**: Every upstream merge on a `sync/vibesdk-<sha>` branch must preserve `LICENSE` (MIT, Cloudflare), `assets/`, and pass `bun run preflight`, `bun run typecheck`, `bun run lint`, and `bun run test` before landing on `master`.
