# Helios Limitations, Platform Boundaries & Verification Disclosures

Helios is engineered for strict **`$0/month` recurring out-of-pocket cost** on legitimate permanent free tiers (`FREE_ONLY=true`). Operating under hard zero-cost constraints entails concrete architectural, legal, and runtime boundaries that operators and users should understand up front.

---

## 1. Operating System & Native Build Boundaries

| Target Platform | What Helios Can Do in `FREE_ONLY` | Concrete Limitation & Workflow |
|---|---|---|
| **Web / TypeScript / Cloudflare Workers / Node / Python / Rust / .NET (Linux)** | Full autonomous editing, compilation, unit/integration testing, and Playwright E2E inside **Modal Linux Sandboxes** or **GitHub Actions `ubuntu-latest`** | Bounded by Modal Starter's `$30/mo` recurring compute credit (with mandatory `$0` Spend Limit) and `1h`/task timeouts. |
| **iOS / macOS (`swift_ios`, Xcode)** | Generates Swift source code, SwiftPM packages, and **XcodeGen / Tuist** project specs; dispatches macOS builds via `.github/workflows/ios-xcodegen.yml` | **Modal Linux sandboxes CANNOT run Xcode or compile native iOS/macOS binaries.** Compilation requires GitHub Actions macOS runners (`macos-15` / `macos-latest`). On **public repos**, standard macOS runners are free and unlimited. On **private Free repos**, GitHub applies a **10x macOS billing multiplier** against the 2,000 min/mo pool → only **200 wall-clock macOS minutes/month** (rounded up per whole minute per job). Therefore `ios-xcodegen.yml` is strictly gated to manual dispatch / iOS path changes. |
| **Native Windows Desktop (`.exe` / MSIX / Tauri / Electron Windows builds)** | Generates cross-platform source code, Rust/Tauri/Electron configs, and GitHub Actions CI build matrices | Linux sandboxes cannot produce signed native Windows installers natively; Windows CI runners on private GitHub Free repos consume a **2x billing multiplier** (1,000 wall-min/mo max). Projects requiring native desktop/mobile runtimes are routed to `source_export_blocked` for deployment rather than Workers Free. |

---

## 2. Cloudflare Workers Free Hard Ceilings (Verified `2026-12-01`)

- **Compute & Memory**: **10 ms CPU per Worker invocation** (I/O excluded), **128 MB isolate RAM**, **1 s startup limit**, **64 MiB uncompressed bundle cap**, **50 external subrequests/request**. Heavy bundling, compilation, or Playwright browsers **cannot** execute inside Workers.
- **Daily Request & Storage Caps (reset `00:00 UTC`)**:
  - **100,000 Worker requests/day** (shared with Workflows executions) — Error `1027` at cap.
  - **3,000 Workflows steps/day** (3-day retention, 100 concurrent active instances, 1 MiB step payload).
  - **100,000 Durable Object requests/day**, **13,000 GB-s/day**, **100,000 DO SQL rows written/day**, **1 GB max/DO** (5 GB total).
  - **100,000 D1 rows written/day**, **500 MB/DB** (5 GB total), **50 queries/invocation**.
  - **10,000 Workers AI Neurons/day** (including local `wrangler dev` calls to remote `env.AI`).
  - **10 minutes/day Browser Run** (3 concurrent sessions; suitable only for lightweight screenshots/smoke checks, NOT full E2E suites).
  - **0.5 GB/day Observability** ingestion (shared across Workers Logs, Traces, and AI Gateway Logs; 7-day retention).
- **Mandatory `workers.dev` Browser Integrity Check (BIC)**: Cloudflare enforces BIC on all `*.workers.dev` hostnames and it cannot be disabled; automated HTTP callers must supply explicit `User-Agent` headers.
- **Excluded Paid Cloudflare Features**: Dynamic Workers instant previews (`worker_loaders`), Cloudflare Containers & `@cloudflare/sandbox`, Cloudflare Artifacts durable git storage, Workers for Platforms (`dispatch_namespaces`, $25/mo), Tail Workers (`tail_consumers`), Logpush, legacy KV DOs (`new_classes`), AI Gateway Unified Billing / Guardrails, and the **9 paid-only Workers AI frontier models** are unavailable in `FREE_ONLY`.

---

## 3. Card-Activation & Zero-Spend Caveats

- **Cloudflare R2 Card-Activation Caveat**: Although R2 offers a 10 GB/mo free tier, Cloudflare Dashboard requires adding a payment method on file to activate R2, and R2 lacks an automatic `$0` hard stop. Strict no-card `FREE_ONLY` deployments therefore **omit R2 (`TEMPLATES_BUCKET`)** and store source/artifacts in GitHub, D1, or Workers Static Assets.
- **Modal Starter Card & Default Spend-Limit Caveat**: Modal Starter's recurring `$30/mo` compute credit requires a Stripe payment method, and Modal's default workspace spend limit is **non-zero**. Zero-cost enforcement depends on the operator explicitly setting **Workspace Spend Limit = `$0`** and **Workspace Budget ≤ `$28`** in Modal Dashboard → Usage & Billing (and avoiding token-based Modal Model APIs, which bypass the `$30` credit).
- **Modal JS SDK Runtime Boundary**: `modal@0.12.0` (and `@computesdk/modal`) relies on Node.js `@grpc/grpc-js` and cannot run inside Cloudflare Workers V8 isolates; Helios therefore requires deploying `infrastructure/modal/sandbox_gateway.py` as an HTTPS ASGI endpoint on Modal.

---

## 4. External Provider Quotas, Legal Terms & Exclusions

- **Google Gemini API (EEA / Switzerland / UK Legal Prohibition)**: Per [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms), the Unpaid/Free tier **cannot** be used to power applications made available to users in the EEA, Switzerland, or UK. Outside those regions, Unpaid inputs/outputs may be used for Google model training and human review. Consequently, `GEMINI_FREE_ENABLED` defaults to **`false`** and is blocked for EEA/CH/UK and confidential repositories.
- **NVIDIA NIM (`build.nvidia.com` Non-Production Terms)**: Governed by NVIDIA API Trial Terms (~40 RPM dynamic limits), which **prohibit production and commercial workloads**. Excluded from production `FREE_ONLY` pools (`ALLOW_PROTOTYPING_PROVIDERS=false`).
- **E2B Hobby Plan Exclusion**: E2B's `$100` Hobby credit is a **one-time promotional grant** with no monthly reset. It is **excluded** from Helios's permanent `$0` recurring baseline and supported only as an optional BYOK adapter.
- **Groq Free TPM Ceiling**: Groq Free's baseline **8,000 TPM** per model causes large single-turn repo prompts to fail with HTTP `413` or `429`. Helios restricts Groq Free calls to `< 6,000` tokens and routes larger prompts to OpenRouter `:free` or long-context free Workers AI models.
- **OpenRouter `:free` Daily Cap & Logging**: Accounts with `< $10` lifetime credits are capped at **50 RPD** (20 RPM global; resets `00:00 UTC`), and free upstream providers may log prompts unless ZDR-filtered.
- **Quota Exhaustion Pausing**: When all enabled free inference pools hit daily caps simultaneously, Helios cannot finish tasks immediately — tasks pause cleanly in **`WAITING_FOR_QUOTA`** (at 0 CPU / 0 GB-s idle cost) and resume automatically after the next provider reset window (`00:00 UTC` or rolling minute).

---

## 5. Local Windows 11 Development Caveats

- **Bun `prepare` NTFS Lock Race**: Native Windows `bun install` fails during `@space-do/space`'s `prepare` script; use `bun install --ignore-scripts && bun run --cwd space build`.
- **`vitest-pool-workers` SQLite `MAX_PATH` / `EBUSY`**: Native Windows `%TEMP%` paths can exceed 260 characters for Miniflare DO SQLite files (`SQLITE_CANTOPEN` / `EBUSY`). Run full DO-SQLite test suites inside **WSL2 Ubuntu** (on Linux ext4 `~/projects/...`). See [docs/WINDOWS_WSL2_SETUP.md](./WINDOWS_WSL2_SETUP.md).
- **Pi Durable Storage Forward-Only Compatibility**: `@earendil-works/pi-durable` SQLite schemas are forward-only across minor versions (pinned to `~1.6.1` for `agents@0.34.1`); never downgrade Pi minor versions against live Durable Objects.

---

## 6. Verification Scope & Live-Credential Boundaries

To remain strictly factual and never fabricate live verification results:

- **Verified (`2026-12-01`)**:
  - Live official vendor documentation, pricing, limits, and terms for all Cloudflare services, Groq, OpenRouter, Google Gemini API, NVIDIA NIM, Modal Starter, E2B, and GitHub Actions (recorded in [FREE_TIER.md](../FREE_TIER.md)).
  - Live npm package versions and Workers V8 runtime compatibility (`agents`, `@cloudflare/think`, `@earendil-works/pi-*`, `ai`, `@octokit/*`, `@modelcontextprotocol/*`, `modal`, `computesdk`, `@opencode-ai/sdk`, `monaco-editor`, `@xyflow/react`, `playwright`).
  - Upstream `cloudflare/vibesdk` baseline (`32c9e42`) install, `space` build, root/space typecheck, lint, Vite/Worker production bundle build (`dist/vibesdk_production/index.js` = 12.62 MB), and preflight validation logic.
- **Blocked Without Operator Live Credentials (Must Be Verified by Operator at Deploy Time)**:
  - Live `wrangler deploy -c wrangler.free.jsonc` against a real Cloudflare Free account and live D1 remote migration execution.
  - Live Cloudflare AI Gateway `PUT .../byok_only: true` API check and `cf-aig-no-wholesale: true` HTTP `400` (`2044`) enforcement check.
  - Live inference responses and rate-limit headers from Groq, OpenRouter `:free` (`GET /api/v1/key`), and remote Cloudflare Workers AI.
  - Live deployment of `infrastructure/modal/sandbox_gateway.py` on a real Modal Starter account and verification of Modal's `$0` Workspace Spend Limit hard stop.
  - Live GitHub App webhook HMAC-SHA256 delivery to `*.workers.dev` (including BIC `User-Agent` validation) and live GitHub Actions `ios-xcodegen.yml` macOS runner execution.
