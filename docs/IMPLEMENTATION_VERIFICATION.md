# Helios Implementation Verification Report

**Verification Date**: `2026-12-01`
**Target Branch**: `master` (local, unpushed)
**Verified Baseline Commit (prior to this report)**: `7df5eb9` (upstream `cloudflare/vibesdk` baseline: `32c9e429cd2712ea5959a89f65ae434162b89229`, merged at `c908669`)
**Environment**: Windows 11 (`x64`), Bun `1.3.14`, Node `v24.15.0`, Wrangler `4.90.0` (local), Vitest `3.2.4` (`@cloudflare/vitest-pool-workers`)

---

## 1. Upstream Foundation & Commit Ledger on `master`

Helios is built directly on the official upstream `cloudflare/vibesdk` repository (`https://github.com/cloudflare/vibesdk.git`, `main` @ `32c9e42`, VibeSDK `v1.5.0`), preserving its MIT `LICENSE` verbatim and full upstream git history (`upstream` remote configured with `push = DISABLED` per [docs/UPSTREAM_SYNC.md](./UPSTREAM_SYNC.md)).

| Wave | Merge Commit | Source Commit | Scope |
| --- | --- | --- | --- |
| Wave 1 (Foundation) | `c908669` | `32c9e42` | Clean upstream `cloudflare/vibesdk` import, MIT license preservation, `docs/UPSTREAM_SYNC.md` |
| Wave 2A (Docs) | `875139d` | `c62f917` | `FREE_TIER.md`, `ARCHITECTURE.md`, `SECURITY.md`, `docs/DEPLOYMENT.md`, `docs/LIMITATIONS.md`, `docs/PROVIDER_ONBOARDING.md`, `docs/WINDOWS_WSL2_SETUP.md` |
| Wave 2A (Contracts & DB) | `3e44c6b` | `289a853` | `shared/helios/**` (6 Zod v4 contract modules), `worker/database/helios-schema.ts` (22 tables, 95 indexes), `migrations/0009_helios_core.sql`, `worker/database/services/HeliosService.ts`, `package.json` deps & `preflight`/`deploy:free` scripts |
| Wave 2A (Free-Only Infra) | `8dda8b4` | `03de5e3` | `wrangler.free.jsonc`, `infrastructure/cloudflare/preflight.ts`, `infrastructure/modal/sandbox_gateway.py` + `README.md`, `.dev.vars.free.example`, `.github/workflows/{ci,static-preview,ios-xcodegen}.yml`, `FREE_ONLY` runtime hardening (`worker/index.ts`, `security.ts`, `rateLimits.ts`, `images.ts`, `space-preview.ts`, `space/src/**`), `preflight.test.ts` |
| Wave 2B (Security & MCP) | `fbb4e73` | `22901fe` | `worker/helios/security/**` (path, command, SSRF, untrusted input, secret redactor, sandbox tokens, tenant guard, data governance) & `worker/helios/mcp/**` (Streamable HTTP client, deny-by-default registry, 6 built-in MCP catalogs) + tests |
| Wave 2B (Exec, GitHub, Deploy) | `cadb5b0` | `a8d9633` | `worker/helios/execution/**` (Modal adapter w/ $0 spend limit gate, E2B exclusion, Local WSL, GitHub Actions CI, 4-tier previews), `worker/helios/github/**` (WebCrypto PKCS#8 GitHub App client, VCS adapter, HMAC webhook processor), `worker/helios/deployments/**` (compatibility analyzer, approval-gated deploy manager) + tests |
| Wave 2B (Agents & Orch) | `a01497d` | `712e671` | `worker/helios/org/**` (12 built-in roles, team templates), `worker/helios/harnesses/**` (Think, Pi Durable DO + checkpoint/recovery, OpenCode sandbox-only), `worker/helios/orchestration/**` (DAG scheduler, 11-state machine, `HeliosOrchestratorDO`, 19-stage `HeliosTaskWorkflow`) + tests |
| Wave 2B (Intel & Cost) | `35c4547` | `932dbf0` | `worker/helios/cost-policy/**` (2026-12-01 allowance catalog, 9 paid Workers AI model exclusion set, fail-closed `CostPolicyEngine`), `worker/helios/intelligence/**` (`ModelRegistry`, provider adapters, SQLite `HeliosQuotaCoordinatorDO`, `IntelligenceRouter`, OpenAI-compatible router) + tests |
| Wave 3 (Backend Wiring) | `b8ea11a` | `0247704` | `worker/helios/env.ts`, `worker/helios/think-bridge.ts`, `worker/helios/api/**` (42 `/api/helios/*` routes, `/api/v1/openai/*`, `/webhooks/github`), DO/Workflow exports in `worker/index.ts`, `FREE_ONLY` ThinkAgent model enforcement, webhook CSRF bypass, `e2e-factory.test.ts` |
| Wave 3 (Frontend UI) | `422217f` | `ab67aae` | Full 13-view Helios Factory UI under `/helios/*` (`src/routes/helios/**`, `src/components/helios/**`, `src/hooks/use-helios.ts`, `src/lib/helios-api.ts`, `src/lib/helios-demo-data.ts`, sidebar & route wiring) |
| Wave 3 (Contract Alignment) | `7df5eb9` | `68b67d2` | Double-submit `X-CSRF-Token` fetch/retry and full request/response payload alignment across `src/lib/helios-api.ts` <-> `worker/helios/api/routes.ts` |

---

## 2. Exact Verification Suite Results on `master` (`7df5eb9`)

All commands below were executed directly against the integrated `master` working copy at commit `7df5eb9`:

| # | Verification Command | Result | Exact Output / Observations |
| --- | --- | --- | --- |
| 1 | `bun run --cwd space typecheck` | **PASS** (exit 0) | `tsc --noEmit` completed with 0 errors. |
| 2 | `bun run --cwd space build` | **PASS** (exit 0) | `space/dist/index.js` `84.2kb` + `space/dist/index.js.map` `200.0kb` built in `213ms`. |
| 3 | `bun run preflight` | **PASS** (exit 0) | `[Helios Preflight] PASS (profile=free_only, checks=26)` on `wrangler.free.jsonc`. `0` errors; `2` advisory warnings noting upstream VibeSDK `package.json` retains `@cloudflare/containers` and `@cloudflare/sandbox` for upstream compatibility (neither is bound or invoked in `FREE_ONLY`). |
| 4 | `bun run typecheck` | **PASS** (exit 0) | `tsc -b --incremental --noEmit` completed with `0` TypeScript errors across `src/`, `shared/`, and `worker/`. |
| 5 | `bun run lint` | **PASS** (exit 0) | `eslint .` completed with `0` errors, `0` warnings in Helios files (`2` pre-existing upstream warnings in untouched `src/components/layout/header-context.tsx`). |
| 6 | `bunx vitest run worker/helios/__tests__/` | **PASS** (exit 0) | **11 / 11 test files passed, 134 / 134 tests passed** in `33.77s` (see per-suite breakdown below). |
| 7 | `bun run build` | **PASS** (exit 0) | Space build (`183ms`) + Worker bundle (`2.94s`, 2,433 modules) + Client bundle (`11.56s`, 10,026 modules). See bundle size analysis below. |
| 8 | `bun run --cwd sdk test` | **PASS** (exit 0) | **42 / 42 tests passed** (`0` fail, `115` `expect()` calls across 7 files in `1.77s`), confirming full upstream VibeSDK WebSocket/HTTP SDK protocol compatibility. |

### Helios Vitest Breakdown (`134 / 134` Passing)

| Test Suite | Tests Passed | Duration | Coverage Focus |
| --- | :---: | :---: | --- |
| `worker/helios/__tests__/preflight.test.ts` | 18 | 697ms | `wrangler.free.jsonc` pass, upstream `wrangler.jsonc` rejection, paid bindings, quota traps, 9 paid Workers AI models, Modal zero-spend gate, runtime hardening |
| `worker/helios/__tests__/cost-policy.test.ts` | 11 | 2850ms | `2026-12-01` allowance catalog, 9 paid Workers AI exclusions, fail-closed unknown pricing, E2B exclusion, Modal $0 spend limit / <= $28 cap, EEA Gemini & NIM gates, kill switches |
| `worker/helios/__tests__/intelligence-router.test.ts` | 14 | 2452ms | `cf-aig-no-wholesale: true`, OpenRouter `:free` & HTTP 402, Workers AI neuron limits, SSE + `AbortSignal`, atomic quota reservations, UTC/Pacific reset windows, conservative reconciliation, 429 fallback, non-replayable tool guard, mid-stream safety, `WAITING_FOR_QUOTA`, OpenAI-compat router |
| `worker/helios/__tests__/security.test.ts` | 21 | 4300ms | `PathGuard`, `CommandValidator`, `SsrfGuard`, `UntrustedInputGuard`, `SecretRedactor`, `SandboxTokenService`, `TenantIsolationGuard`, `DataGovernanceGuard` |
| `worker/helios/__tests__/mcp.test.ts` | 8 | 1815ms | Streamable HTTP SSRF blocking, deny-by-default per-agent tool allowlists, approval gating, SELECT-only DB MCP guard, Browser Run 10-min/day budget |
| `worker/helios/__tests__/execution-preview.test.ts` | 14 | 2702ms | Control-plane secret stripping, Modal zero-spend & budget gates, E2B exclusion, Local WSL loopback guard, GitHub Actions 10x macOS multiplier, platform honesty (Swift/iOS -> macOS CI), `WAITING_FOR_COMPUTE`, Tier 1–4 previews & iframe CSP |
| `worker/helios/__tests__/github.test.ts` | 8 | 1690ms | WebCrypto PKCS#8 PEM validation, isolated task branches, protected branch guard, approval-gated merge, revert PR rollback, `SpaceDO` <-> GitHub VCS sync, raw-body HMAC-SHA256 webhook verification & replay dedupe |
| `worker/helios/__tests__/deployments.test.ts` | 8 | 1807ms | `ProjectCompatibilityAnalyzer` (iOS/Swift, Next.js static vs SSR Node), approval-gated production deploy, `source_export_blocked`, Error 1027 quota detection, rollback |
| `worker/helios/__tests__/harnesses.test.ts` | 9 | 1829ms | Pi Durable crash recovery & `restartLimit`, `beforeTool` approval pause/resume, quota suspension, compaction, handoff, Think harness delegation, OpenCode sandbox-only enforcement |
| `worker/helios/__tests__/orchestration.test.ts` | 15 | 2602ms | DAG cycle/dependency propagation, 11-state machine, verification-evidence completion gate, idempotency (`processed_events`), `WAITING_FOR_QUOTA` / `WAITING_FOR_APPROVAL`, 19-stage SDLC pipeline, independent reviewer enforcement, bounded defect repair |
| `worker/helios/__tests__/e2e-factory.test.ts` | 8 | 440ms | End-to-end vertical factory slice, Pi Durable crash recovery without step duplication, 429 failover + non-replay guard, quota suspension/resumption, paid model/infra hard rejection, tenant isolation, kill switch, secret redaction + sandbox tokens + HMAC webhook dedupe |

### Worker Bundle Size Analysis (vs. Workers Free Plan Limits)

Measured directly from `bun run build` output (`dist/vibesdk_production/`):

| Artifact | Uncompressed Size | Gzipped Size | Notes |
| --- | ---: | ---: | --- |
| `dist/vibesdk_production/index.js` | `13,538,119` B (`12.91 MiB`) | `3,009.75 kB` (`2.87 MiB`) | Main Worker bundle — **under** both Workers Free `64 MiB` uncompressed limit and `3 MiB` compressed limit. |
| `dist/vibesdk_production/assets/esbuild-B4PnW_4U.wasm` | `13,539,721` B (`12.91 MiB`) | `3,687.02 kB` (`3.52 MiB`) | Emitted by upstream VibeSDK's `@cloudflare/worker-bundler` (`space/src/space/deploy-engine.ts`), which is unused in `FREE_ONLY` (no `LOADER` binding). |
| Remaining Worker JS/JSON metadata chunks | `150,488` B (`0.14 MiB`) | `31.23 kB` (`0.03 MiB`) | `wrangler.json`, `manifest.json`, `mimetext`, runtime helpers. |
| **Total `dist/vibesdk_production/`** | **`27,228,328` B (`25.97 MiB`)** | **`~6.42 MiB` combined** | Uncompressed is well below `64 MiB` Free ceiling (`40.6%` of cap). **Important Workers Free deployment caveat**: because Workers Free enforces a **`3 MiB` compressed upload limit**, `index.js` (`2.87 MiB` gzip) fits only when the unused upstream `esbuild-*.wasm` asset (`3.52 MiB` gzip, only used by paid Dynamic Workers `LOADER`) is omitted from the `wrangler.free.jsonc` upload bundle. Verify with `npx wrangler deploy -c wrangler.free.jsonc --dry-run` against a real Cloudflare account before production push. |

> **Windows Miniflare Note**: As documented in [docs/WINDOWS_WSL2_SETUP.md](./WINDOWS_WSL2_SETUP.md), `@cloudflare/vitest-pool-workers` prints non-fatal `EBUSY` temp-directory cleanup warnings on Windows after all 134 tests pass and exit with code `0`.

---

## 3. Frontend <-> Backend Contract & Security Audit

An explicit route-by-route audit compared every endpoint in [src/lib/helios-api.ts](../src/lib/helios-api.ts) against [worker/helios/api/routes.ts](../worker/helios/api/routes.ts) and [worker/app.ts](../worker/app.ts):

- **Endpoint & HTTP Method Parity**: **42 / 42** `/api/helios/*` endpoints matched 1-for-1 across paths and HTTP verbs.
- **CSRF Double-Submit Protection**: Integration audit identified that `worker/app.ts` requires `X-CSRF-Token` on cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` requests while `src/lib/helios-api.ts` initially omitted it; fixed in commit `68b67d2` (merged at `7df5eb9`) using cached `GET /api/auth/csrf-token` retrieval + single `403 CSRF_VIOLATION` retry, while `/api/v1/openai/*` uses explicit `Bearer` (`HELIOS_SANDBOX_TOKEN`) auth and `/webhooks/github` uses raw-body HMAC-SHA256 verification.
- **Request & Response Schema Normalization**: Commit `68b67d2` aligned all 5 request payload contracts (`createComputeWorkspace`, `createGitHubPr`, `analyzeCompatibility`, `createDeployment`, `updateSettings`) and normalized all 16 response shapes (`overview`, `projects`, `tasks`, `agents`, `teams`, `intelligence/status`, `free-tier/status`, `compute/status`, `quality/summary`, `github/status`, `deployments`, `previews`, `mcp/servers`, `settings`, `audit`) with strict TypeScript types (`0` `any` types).

---

## 4. Section 24 Acceptance Criteria Verification Matrix

Per engineering integrity policy, criteria verified by automated deterministic suites are distinguished clearly from live-account end-to-end steps that require operator credentials:

| Acceptance Criterion | Status | Verification Evidence / Blocker |
| --- | --- | --- |
| **AC-1**: Upstream `cloudflare/vibesdk` baseline preserved (`LICENSE`, auth, D1/DO, Think, SpaceDO `SqlBackend`, React/Vite/Tailwind/Kumo/Monaco UI, SDK protocol) | **VERIFIED** | `c908669` preserves full history + MIT `LICENSE`; `bun run typecheck`, `bun run build`, `bun run --cwd sdk test` (`42/42` pass) all succeed. |
| **AC-2**: `FREE_ONLY` Wrangler profile excludes all paid-only Cloudflare bindings (`worker_loaders`, `containers`, `Sandbox`, `artifacts`, `dispatch_namespaces`, custom-domain routes, `run_worker_first: true`) | **VERIFIED** | `bun run preflight` (`26/26` checks pass on `wrangler.free.jsonc`) + `preflight.test.ts` (`18/18` pass, including rejection of upstream `wrangler.jsonc`). |
| **AC-3**: Zero-cost policy engine blocks all 9 paid Workers AI frontier models, non-`:free` OpenRouter models, unknown pricing, E2B trial, upgrades, and non-zero spend; enforces Modal `$0` spend limit & `<= $28` budget | **VERIFIED** | `cost-policy.test.ts` (`11/11`), `intelligence-router.test.ts` (`14/14`), `execution-preview.test.ts` (`14/14`), `e2e-factory.test.ts` (`8/8`). |
| **AC-4**: Centralized Intelligence Router enforces `cf-aig-no-wholesale: true`, atomic quota reservations (RPM/RPD/TPM/TPD/neurons), 429 failover, non-replayable tool guard, mid-stream safety, and clean `WAITING_FOR_QUOTA` suspension/resumption | **VERIFIED** | `intelligence-router.test.ts` (`14/14`), `e2e-factory.test.ts` (`8/8`). |
| **AC-5**: Pi Durable harness recovers from mid-run crash via SQLite checkpoints without duplicating completed steps; ThinkAgent defaults to free models under `FREE_ONLY=true`; OpenCode is strictly sandbox-only | **VERIFIED** | `harnesses.test.ts` (`9/9`), `e2e-factory.test.ts` (`8/8`). |
| **AC-6**: Deterministic 11-state task machine, DAG dependency/failure propagation, 19-stage SDLC pipeline, independent reviewer enforcement, and mandatory authentic `VerificationEvidence` before `COMPLETED` | **VERIFIED** | `orchestration.test.ts` (`15/15`), `e2e-factory.test.ts` (`8/8`). |
| **AC-7**: Security controls (path traversal, command validation, SSRF, untrusted input framing, secret redaction, scoped `HELIOS_SANDBOX_TOKEN`, tenant isolation, EEA Gemini & confidential repo governance, deny-by-default MCP allowlists, raw-body HMAC-SHA256 GitHub webhooks w/ replay dedupe) | **VERIFIED** | `security.test.ts` (`21/21`), `mcp.test.ts` (`8/8`), `github.test.ts` (`8/8`), `e2e-factory.test.ts` (`8/8`). |
| **AC-8**: Honest 4-tier preview isolation (`sandbox="allow-scripts"`, no false backend preview claims) & deployment compatibility analyzer (including Swift/iOS -> XcodeGen/Tuist + macOS CI and SSR Node -> `source_export_blocked`) | **VERIFIED** | `execution-preview.test.ts` (`14/14`), `deployments.test.ts` (`8/8`). |
| **AC-9**: Full 13-view Helios Frontend UI renders real `/api/helios/*` data (with opt-in badged Demo Preview Mode OFF by default), interactive React Flow DAG, Monaco IDE, Free-Tier Control Center (Live vs Estimate separation + Global Kill Switch), and CSRF-compliant API client | **VERIFIED (Static/Build/Contract)** | `bun run typecheck`, `bun run lint`, `bun run build` (`10,026` client modules) pass; 42/42 routes & CSRF/payload contracts audited and aligned (`7df5eb9`). Live interactive browser walkthrough against running dev server with authenticated session is **BLOCKED PENDING LIVE AUTH/ENV**. |
| **AC-10**: Live deployment to Cloudflare Workers Free (`*.workers.dev`) with real D1 migrations (`0009_helios_core.sql`), live Groq / OpenRouter `:free` / Workers AI inference, live Modal Starter `$0` Spend Limit sandbox execution, and live GitHub App PR + webhook delivery | **PARTIALLY VERIFIED** — live `FREE_ONLY` Workers Free deploy + remote D1 migrations + Clerk auth verified (see §6); provider inference / Modal / GitHub App remain **BLOCKED (Pending Live Credentials & Accounts)** | Original offline-build note (superseded by §6 for the Cloudflare deploy portion) — requires operator Cloudflare account (`wrangler login`), `GROQ_API_KEY` / `OPENROUTER_API_KEY`, Modal account with Dashboard Spend Limit `$0` verified + deployed `sandbox_gateway.py`, and GitHub App installation + webhook secret. See [docs/PROVIDER_ONBOARDING.md](./PROVIDER_ONBOARDING.md) and [docs/DEPLOYMENT.md](./DEPLOYMENT.md). Note: before first Workers Free deploy, verify `wrangler deploy -c wrangler.free.jsonc --dry-run` compressed bundle size regarding upstream `esbuild.wasm`. |

---

## 5. Section 25 Deliverables Inventory

- **Documentation & Operations**:
  - [FREE_TIER.md](../FREE_TIER.md) — `2026-12-01` verified free-tier matrix, paid exclusions, and SDK compatibility
  - [ARCHITECTURE.md](../ARCHITECTURE.md) — 4-plane system architecture, harnesses, DAG/SDLC, tiered previews, persistence
  - [SECURITY.md](../SECURITY.md) — Threat model, auth/CSRF/CORS, key custody, redaction, webhook HMAC, governance, HITL
  - [docs/UPSTREAM_SYNC.md](./UPSTREAM_SYNC.md) — `cloudflare/vibesdk` upstream sync workflow
  - [docs/WINDOWS_WSL2_SETUP.md](./WINDOWS_WSL2_SETUP.md) — Windows 11 & WSL2 toolchain and caveats
  - [docs/PROVIDER_ONBOARDING.md](./PROVIDER_ONBOARDING.md) — Zero-cost onboarding runbooks (Cloudflare, Groq, OpenRouter, Modal, GitHub App, MCP)
  - [docs/DEPLOYMENT.md](./DEPLOYMENT.md) — `FREE_ONLY` deployment guide (`wrangler.free.jsonc`, `*.workers.dev`)
  - [docs/LIMITATIONS.md](./LIMITATIONS.md) — Honest free-tier, OS/native, and runtime limitations
  - [docs/IMPLEMENTATION_VERIFICATION.md](./IMPLEMENTATION_VERIFICATION.md) — This report
- **Infrastructure & CI**:
  - [wrangler.free.jsonc](../wrangler.free.jsonc), [.dev.vars.free.example](../.dev.vars.free.example)
  - [infrastructure/cloudflare/preflight.ts](../infrastructure/cloudflare/preflight.ts)
  - [infrastructure/modal/sandbox_gateway.py](../infrastructure/modal/sandbox_gateway.py), [infrastructure/modal/README.md](../infrastructure/modal/README.md)
  - [.github/workflows/ci.yml](../.github/workflows/ci.yml), [.github/workflows/static-preview.yml](../.github/workflows/static-preview.yml), [.github/workflows/ios-xcodegen.yml](../.github/workflows/ios-xcodegen.yml)
- **Shared Contracts & Persistence**:
  - `shared/helios/{cost-policy,intelligence,agents,orchestration,execution,github-mcp-security,index}.ts`
  - [worker/database/helios-schema.ts](../worker/database/helios-schema.ts), [migrations/0009_helios_core.sql](../migrations/0009_helios_core.sql), [worker/database/services/HeliosService.ts](../worker/database/services/HeliosService.ts)
- **Backend Control Plane (`worker/helios/**`)**:
  - Cost Policy & Intelligence (`cost-policy/`, `intelligence/`), Agent Org & Harnesses (`org/`, `harnesses/`), Orchestration (`orchestration/`), Execution & Previews (`execution/`), GitHub (`github/`), Deployments (`deployments/`), Security (`security/`), MCP (`mcp/`), Control Plane REST API / OpenAI Gateway / Webhooks (`env.ts`, `think-bridge.ts`, `api/`), and 11 Vitest suites (`__tests__/`)
- **Frontend 13-View Software Factory UI (`src/**`)**:
  - [src/lib/helios-api.ts](../src/lib/helios-api.ts), [src/lib/helios-demo-data.ts](../src/lib/helios-demo-data.ts), [src/hooks/use-helios.ts](../src/hooks/use-helios.ts), [src/lib/query-keys.ts](../src/lib/query-keys.ts)
  - [src/components/helios/HeliosPrimitives.tsx](../src/components/helios/HeliosPrimitives.tsx), [src/components/helios/HeliosShell.tsx](../src/components/helios/HeliosShell.tsx)
  - `src/routes/helios/{index,MissionControlView,HeliosWorkspaceView,AgentFactoryView,TeamsView,TaskGraphView,IntelligenceRouterView,ComputeManagerView,FreeTierControlCenterView,QualityCenterView,GitHubView,DeploymentsView,IntegrationsView,HeliosSettingsView}.tsx`


---

## 6. Clerk Authentication & Live `FREE_ONLY` Deployment (2026-12-01)

- **Clerk auth** merged onto `master` via `febb0c5` (`swarm-clerk-auth-aceead2d`, `@clerk/react` + `@clerk/backend` JWT verification in the Worker; `worker/helios/__tests__/clerk-auth.test.ts`).
- **Live URL (Workers Free, `*.workers.dev`)**: <https://helios-free.kevinjbridgelal.workers.dev>
  - Helios: <https://helios-free.kevinjbridgelal.workers.dev/helios>
  - Sign in: <https://helios-free.kevinjbridgelal.workers.dev/sign-in>
- **Account / resources**: Cloudflare account `6ce14db19e722769ce97f9a987066f4b`; Worker `helios-free` (version `93d8f152-2862-45c5-8eec-e525f666ce01`); free D1 `helios-db` (`134bac69-437c-4d71-b142-e95970b4dc9e`) with all 10 migrations (`0000`–`0009_helios_core.sql`) applied `--remote`.
- **Build/deploy**: `WRANGLER_CONFIG_PATH=wrangler.free.jsonc bun run build` (`vite.config.ts` honors `WRANGLER_CONFIG_PATH`, defaulting to `./wrangler.jsonc`), then `bunx wrangler deploy` (uses the generated `dist/helios_free/wrangler.json` via `.wrangler/deploy/config.json`). The generated deploy config has **zero** `worker_loaders`, `containers`, `artifacts`, `dispatch_namespaces`, `r2_buckets`, `kv_namespaces`, `tail_consumers`, or `Sandbox` bindings. Workers Free accepted the upload (no `esbuild.wasm` size rejection). Bindings: 8 SQLite DOs, 1 Workflow, D1, Workers AI, Assets, version metadata.
- **Secrets** (Worker secrets, never committed): `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `JWT_SECRET`, `SECRETS_ENCRYPTION_KEY`, `HELIOS_SANDBOX_TOKEN_SECRET`. Non-secret `CLERK_PUBLISHABLE_KEY` var was removed from `wrangler.free.jsonc` so the secret binding is not shadowed.
- **Live HTTP smoke tests** (browser `User-Agent`):

| Request | Result |
|---|---|
| `GET /` | `200 text/html` |
| `GET /helios` | `200 text/html` |
| `GET /sign-in` | `200 text/html` |
| `GET /api/health` | `200` `{"status":"ok"}` |
| `GET /api/auth/providers` | `200` JSON, `clerk.enabled === true`, publishable key present, no `sk_` secret in response or client bundle |
| `GET /api/helios/tasks` (no session) | `401` (owner/auth enforced) |

- **Local checks after merge**: `bun run preflight` PASS (26 checks, 0 errors, 2 advisory SDK warnings); `bun run typecheck` PASS; `bun run lint` PASS (0 errors, 2 pre-existing warnings); `bunx vitest run worker/helios/__tests__/` PASS (**12/12 files, 146/146 tests**).
- **Not verified**: interactive Clerk sign-in with a real user session (requires a human browser login); provider inference, Modal, and GitHub App remain pending credentials.
