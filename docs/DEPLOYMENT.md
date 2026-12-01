# Deploying Helios in `FREE_ONLY` Mode (`*.workers.dev`)

This runbook deploys Helios to a **Cloudflare Workers Free** account at **`$0/month` recurring out-of-pocket spend** using `wrangler.free.jsonc`. Complete [docs/PROVIDER_ONBOARDING.md](./PROVIDER_ONBOARDING.md) first so your free-tier accounts and zero-spend locks are ready.

---

## 1. Zero-Cost Deployment Invariants

`wrangler.free.jsonc` enforces these server-side `vars` by default:

```jsonc
"vars": {
  "FREE_ONLY": "true",
  "ALLOW_PAID_MODELS": "false",
  "ALLOW_PAID_FALLBACK": "false",
  "ALLOW_AUTOMATIC_UPGRADES": "false",
  "MAX_OUT_OF_POCKET_SPEND_USD": "0",
  "DEPLOYMENT_PROFILE": "free_only",
  "ENABLE_ARTIFACTS": "false",
  "GEMINI_FREE_ENABLED": "false",
  "ALLOW_PROTOTYPING_PROVIDERS": "false",
  "MODAL_VERIFIED_ZERO_SPEND": "false"
}
```

It also guarantees:
- **Zero paid-only bindings**: NO `worker_loaders` (`LOADER`), NO `containers`, NO `Sandbox` DO, NO `artifacts`, NO `dispatch_namespaces`, NO `r2_buckets`, NO `tail_consumers`, NO legacy `new_classes` KV DOs, and NO hardcoded paid custom domain `routes`.
- **`workers_dev: true`** with scoped `run_worker_first` (`["/api/*", "/oauth/*", "/auth/*", "/space/*", "/apps/*", "/webhooks/*"]`) so static SPA assets (React/Vite/Monaco/React Flow) are served free and unlimited.
- **SQLite Durable Objects ONLY (`new_sqlite_classes`)**: `CodeGeneratorAgent`, `DORateLimitStore`, `UserSecretsStore`, `ThinkAgent`, `SpaceDO`, `HeliosQuotaCoordinatorDO`, `HeliosOrchestratorDO`, `HeliosPiAgentDO`.

---

## 2. Step-by-Step Deployment Procedure

### Step 1: Install & Build Workspace

On Linux / WSL2:
```bash
bun install
bun run --cwd space build
```

On native Windows 11 (verified workaround for Bun workspace `prepare` lock race — see [docs/WINDOWS_WSL2_SETUP.md](./WINDOWS_WSL2_SETUP.md)):
```powershell
bun install --ignore-scripts
bun run --cwd space build
```

### Step 2: Provision Free D1 Database & Update `wrangler.free.jsonc`

```bash
bunx wrangler login
bunx wrangler d1 create helios-db
```

Update `d1_databases[0].database_id` in `wrangler.free.jsonc` with your newly created database ID.

### Step 3: Apply Remote D1 Migrations

Apply all upstream VibeSDK migrations (`0000`–`0008`) plus the Helios core migration (`migrations/0009_helios_core.sql`):

```bash
bunx wrangler d1 migrations apply DB --remote -c wrangler.free.jsonc
```

### Step 4: Disable AI Gateway Unified Billing (`byok_only: true`)

If you configured a Cloudflare AI Gateway (`CLOUDFLARE_AI_GATEWAY`), enforce all three anti-billing layers before sending any traffic:

1. **Dashboard**: **AI Gateway → Settings → Require provider credentials** = **ON** (keep **Unified Billing OFF**, **Guardrails OFF**, **Logpush OFF**).
2. **REST API**:
   ```bash
   curl -X PUT "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai-gateway/gateways/${GATEWAY_ID}" \
     -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
     -H "Content-Type: application/json" \
     -d '{"byok_only": true}'
   ```
3. **Code Guard**: Helios automatically attaches `cf-aig-no-wholesale: true` to third-party AI Gateway calls (failing closed with HTTP `400` error `2044` if BYOK credentials are missing).

### Step 5: Set Production Secrets (`wrangler secret put`)

Never commit `.prod.vars` or `.dev.vars*`. Upload secrets directly to Cloudflare:

```bash
# Required core auth secret (generate with: openssl rand -hex 32)
bunx wrangler secret put JWT_SECRET -c wrangler.free.jsonc

# Primary free inference providers
bunx wrangler secret put GROQ_API_KEY -c wrangler.free.jsonc
bunx wrangler secret put OPENROUTER_API_KEY -c wrangler.free.jsonc

# GitHub App (convert private key to PKCS#8 PEM first — see docs/PROVIDER_ONBOARDING.md)
bunx wrangler secret put GITHUB_APP_ID -c wrangler.free.jsonc
bunx wrangler secret put GITHUB_WEBHOOK_SECRET -c wrangler.free.jsonc
bunx wrangler secret put GITHUB_APP_PRIVATE_KEY -c wrangler.free.jsonc < helios-app.pkcs8.pem

# Modal Starter Linux Sandbox Gateway (ONLY after setting Modal Workspace Spend Limit = $0!)
bunx wrangler secret put HELIOS_MODAL_GATEWAY_URL -c wrangler.free.jsonc
bunx wrangler secret put HELIOS_MODAL_GATEWAY_SECRET -c wrangler.free.jsonc
```

> If you completed Modal's `$0` Workspace Spend Limit and `≤ $28` Budget setup, set `"MODAL_VERIFIED_ZERO_SPEND": "true"` in `wrangler.free.jsonc` (or via environment override) so the preflight validator and runtime permit Modal sandbox dispatch.

### Step 6: Run the Deployment Preflight Validator

Run the preflight check against `wrangler.free.jsonc` — it **must exit `0`** before deploying:

```bash
bun run preflight
# Equivalent explicit invocation:
bun run infrastructure/cloudflare/preflight.ts --config wrangler.free.jsonc
```

`preflight.ts` validates:
- Zero paid-only bindings (`worker_loaders`, `containers`, `artifacts`, `dispatch_namespaces`, `tail_consumers`, `Sandbox` DO, legacy `new_classes`, `r2_buckets` card warning).
- No static-asset quota traps (`run_worker_first: true`, `workers_dev: false` without custom domain).
- Zero-cost `vars` invariants (`FREE_ONLY=true`, `ALLOW_PAID_MODELS=false`, `ALLOW_PAID_FALLBACK=false`, `ALLOW_AUTOMATIC_UPGRADES=false`, `MAX_OUT_OF_POCKET_SPEND_USD=0`).
- Paid Workers AI frontier models (all 9 excluded), AI Gateway Unified Billing disabled, and Modal `$0` spend-limit attestation if Modal is enabled.

### Step 7: Dry-Run Bundle Check & Deploy

First verify the uncompressed Worker bundle size stays well below Workers Free's **64 MiB** cap:

```bash
bun run typecheck
bun run build
bunx wrangler deploy -c wrangler.free.jsonc --dry-run
```

Then deploy to `*.workers.dev`:

```bash
bun run deploy:free
# Runs: bun run preflight && bun run build && wrangler deploy -c wrangler.free.jsonc
```

---

## 3. Post-Deploy Verification Checklist

1. **Health & Capabilities**:
   - `GET https://<worker>.<subdomain>.workers.dev/api/health` returns `200 OK`.
   - `GET /api/capabilities` confirms `artifacts: false`, `FREE_ONLY` profile active, and paid bindings disabled.
2. **Static Asset Quota Isolation**:
   - Load the SPA in a browser and confirm static JS/CSS/Monaco chunks are served by Workers Static Assets without incrementing Worker request counts.
3. **`workers.dev` Browser Integrity Check (BIC)**:
   - Every `*.workers.dev` route enforces Cloudflare BIC (cannot be disabled). Ensure automated callers (GitHub webhooks, Modal callbacks, CI smoke scripts) send an explicit `User-Agent` header (e.g., `Helios-Sandbox/1.0` or GitHub's native `GitHub-Hookshot/...`).
4. **GitHub Webhook HMAC Check**:
   - Trigger a GitHub App webhook ping and verify `200 OK` (and confirm an unsigned request returns `401`).

---

## 4. Troubleshooting Cloudflare Workers Free Limits

| Limit (Verified `2026-12-01`) | Symptom / Error | Root Cause | Resolution |
|---|---|---|---|
| **64 MiB Uncompressed Bundle** | `wrangler deploy` fails bundle check | Bundling Node-only SDKs (`modal`, `computesdk`, `playwright`, full `octokit`) or unused heavy dependencies | Check `wrangler deploy --dry-run` (`Total Upload`). Upstream baseline `dist/vibesdk_production/index.js` is **~12.62 MB**. Never import `modal`, `computesdk`, or `playwright` into `worker/`. |
| **10 ms CPU / Invocation** | **Error `1102`** (Worker exceeded CPU limit) | Heavy synchronous JS parsing, JSON schema compilation, or build/bundling inside the Worker | Remember I/O wait time does not count against 10 ms CPU. Offload builds, linting, and Playwright tests to Modal Linux Sandboxes or GitHub Actions. Use `db.batch()` and stream responses. |
| **1 s Startup / 128 MB RAM** | **Error `10021`** (startup) or **Error `1102`** (OOM) | Heavy top-level module initialization or older Zod memory overhead | Use **Zod ≥ 4.5.0**, lazy-import provider adapters (`@earendil-works/pi-ai/api/openai-completions.lazy`), and avoid loading large datasets into global scope. |
| **100,000 Requests / Day** | **Error `1027`** or HTTP **`429`** on static assets | `run_worker_first: true` burning Worker invocations on JS/CSS/font assets, or polling loops | Ensure `wrangler.free.jsonc` scopes `run_worker_first` to dynamic routes ONLY. Use hibernatable WebSockets instead of HTTP polling. Resets at `00:00 UTC`. |
| **10,000 Workers AI Neurons / Day** | Hard Workers AI error at cap (local `wrangler dev` also counts!) | Routing large coding prompts to heavy Workers AI models or enabling AI Gateway Guardrails | Route primary coding traffic through Groq Free and OpenRouter `:free`; keep AI Gateway Guardrails OFF; prefer neuron-efficient models (`@cf/qwen/qwen3-30b-a3b-fp8`, `@cf/zai-org/glm-4.7-flash`). Resets at `00:00 UTC`. |
| **100K SQL Rows Written / Day** (DO & D1) & **13,000 GB-s DO** | Daily limit error or `SQLITE_FULL` (1 GB/DO, 500 MB/D1) | Per-token DB writes, unbatched deletes/updates, or non-hibernated WebSockets | Keep Pi `persistWithinMs` ≥ `1000`, use `db.batch()` (1 query/batch), use WebSocket Hibernation / `Lifecycle` wake-ups (0 GB-s idle), and run D1 retention pruning in `HeliosService.ts`. |
| **3,000 Workflows Steps / Day** | Workflow step quota error | Overly granular step-per-token workflow design | Group SDLC operations into coarse-grained `HeliosTaskWorkflow` steps; let `ThinkAgent` / `HeliosPiAgentDO` execute inner tool loops inside a single workflow step. |
| **0.5 GB / Day Observability** | Logs/traces stop ingesting until `00:00 UTC` | Verbose request/body logging at 100% sampling | Lower `observability.head_sampling_rate` (e.g., `0.1`–`0.25`) in `wrangler.free.jsonc` and avoid logging full file contents or LLM transcripts. |
