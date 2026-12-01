# Helios Zero-Cost Provider Onboarding Guide

This guide walks through configuring every core and optional provider for Helios in **`FREE_ONLY`** mode (`$0/month` recurring out-of-pocket spend). All quotas, terms, and safeguards below reflect official documentation verified on **`2026-12-01`** (see [FREE_TIER.md](../FREE_TIER.md)).

---

## Quick Onboarding Checklist

| Provider | Role in Helios | Card Required? | Mandatory Zero-Spend Lock |
|---|---|---|---|
| **Cloudflare Free** | Control Plane, UI, D1, SQLite DOs, Workflows, AI Gateway, Workers AI | **No** (do NOT activate R2 or Workers Paid) | Stay on Workers Free; disable AI Gateway Unified Billing (`byok_only: true`) |
| **Groq** | Primary fast free inference (tool calling, coding) | **No** | Never attach a payment method; stay on Free Plan (hard `429`) |
| **OpenRouter (`:free`)** | Secondary free inference & large-context fallback | **No** | Keep **$0 credit balance** + `:free`-only suffix allowlist |
| **Modal Starter** | Ephemeral Linux sandboxes, builds, Playwright E2E, OpenCode | **Yes (Stripe)** | **MANDATORY**: Set **Workspace Spend Limit = `$0`** + **Budget ≤ `$28`** before setting `MODAL_VERIFIED_ZERO_SPEND=true` |
| **GitHub App** | Authoritative git repos, PRs, webhooks, Actions CI | **No** | Default GitHub Free `$0` spending limit; standard runners only |
| **Google Gemini API** *(Optional)* | Personal non-EEA fallback inference | **No** | **Non-EEA/CH/UK + non-confidential repos ONLY**; no billing account linked |
| **NVIDIA NIM** *(Optional)* | Local dev / prototyping evaluation ONLY | **No** | **Non-production ONLY** (`ALLOW_PROTOTYPING_PROVIDERS=true` local dev only) |
| **Ollama / OpenAI-Compat** *(Optional)* | Local WSL2 / self-hosted BYOK inference | **No** | Local dev only (cloud Helios never depends on your workstation) |

---

## 1. Cloudflare Free Account (Required)

1. **Create a Cloudflare Free Account** (no credit card required). Do **not** upgrade to Workers Paid ($5/mo) and do **not** activate R2 (R2 requires adding a payment method in the dashboard).
2. **Claim your free `*.workers.dev` subdomain** in **Workers & Pages → Overview**.
3. **Authenticate Wrangler locally**:
   ```bash
   bunx wrangler login
   ```
4. **Create a Free D1 Database**:
   ```bash
   bunx wrangler d1 create helios-db
   ```
   Copy the returned `database_id` into `wrangler.free.jsonc`.
5. **Create an AI Gateway & Disable Unified Billing (3-Layer Lock)**:
   - Open **AI → AI Gateway → Create Gateway** (e.g., `helios-free-gateway`).
   - **Layer 1 (Dashboard)**: In **AI Gateway → Settings**, enable **Require provider credentials**. Keep **Unified Billing OFF**, **Guardrails OFF** (burns Workers AI Neurons), and **Logpush / paid DLP OFF**.
   - **Layer 2 (REST API)**: Confirm `byok_only: true` via the Cloudflare API:
     ```bash
     curl -X PUT "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai-gateway/gateways/${GATEWAY_ID}" \
       -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
       -H "Content-Type: application/json" \
       -d '{"byok_only": true}'
     ```
   - **Layer 3 (Code Guard)**: Helios automatically sends `cf-aig-no-wholesale: true` on third-party AI Gateway requests (failing hard with HTTP `400` code `2044` if BYOK credentials are missing).
6. **Workers AI Free Pool**: Automatically provides **10,000 Neurons/day** on Workers Free (hard stop at cap, $0 overage). Helios enforces the free-model allowlist excluding the 9 paid-only frontier models listed in [FREE_TIER.md](../FREE_TIER.md#exact-workers-ai-paid-only-model-exclusion-list-verified-2026-12-01).

---

## 2. Groq Free Tier (Recommended Primary Fast Inference)

1. Sign up at [console.groq.com](https://console.groq.com/) on the **Free Plan** — **do not** attach a credit card.
2. Create an API key in **API Keys** and store it as `GROQ_API_KEY` (`.dev.vars` locally; `wrangler secret put GROQ_API_KEY -c wrangler.free.jsonc` in production).
3. Inspect your live org limits in **Console → Limits** (baseline verified `2026-12-01`: **30 RPM / 1,000 RPD / 8,000 TPM / 200,000 TPD** per model for `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, and `qwen` models; legacy `llama-3.3-70b-versatile` shifted to enterprise on newer orgs).
4. **Overrun safety**: With no card attached, exceeding limits returns hard HTTP `429` (or `413` if a single prompt exceeds 8,000 TPM). Helios's router budgets Groq prompts to `< 6,000` tokens and routes larger contexts to OpenRouter `:free` or Workers AI.

---

## 3. OpenRouter `:free` Tier (Recommended Secondary Inference)

1. Sign up at [openrouter.ai](https://openrouter.ai/) — **do not** add credits; keep your credit balance at **`$0.00`**.
2. Create an API key and store it as `OPENROUTER_API_KEY`.
3. Verify your `$0` balance and live rate limits via:
   ```bash
   curl -s https://openrouter.ai/api/v1/key \
     -H "Authorization: Bearer ${OPENROUTER_API_KEY}"
   ```
4. **Limits verified `2026-12-01`**: **20 RPM** global; **50 RPD** (`< $10` lifetime credits) or **1,000 RPD** (`≥ $10` lifetime purchased credits), resetting at `00:00 UTC`.
5. **Triple Lock**:
   - **$0 account balance** causes any accidental paid route to fail closed with HTTP `402`.
   - Helios rejects any primary `model` or `models` fallback entry that does not end in `:free`.
   - Helios sets `provider.allow_fallbacks: false` when pinning specific free upstreams and caps `max_tokens`.
6. **Privacy note**: Free OpenRouter upstreams may log prompts unless Zero Data Retention (ZDR) filtered. Mark private sensitive repositories with `confidentialRepo: true` in Helios project settings.

---

## 4. Modal Starter Plan (Linux Sandboxes, Builds, Playwright, OpenCode)

Modal Starter includes **`$0/month` base + `$30/month` recurring compute credit** (non-rollover) and **1 TiB/mo free network egress**.

> **CRITICAL BILLING WARNING**: Modal Starter requires a Stripe payment method on file, and Modal's default workspace spend limit is **non-zero** (`usage_limit - $30`). You **MUST** manually configure a `$0` Spend Limit before enabling Modal in Helios.

### Step-by-Step Zero-Spend Setup

1. Create a Modal Starter account at [modal.com](https://modal.com/) and complete Stripe verification.
2. **Set Hard $0 Spend Limit & $28 Budget** (REQUIRED):
   - Open **Modal Dashboard → Settings → Usage & Billing**.
   - Set **Workspace Spend Limit** to **`$0`** (stops all workloads before incurring any net out-of-pocket charge beyond the `$30/mo` recurring credit).
   - Set **Workspace Budget / Alert** to **`$28`** (leaves a `$2` buffer for graceful teardown).
   - **Never call token-based Modal Model APIs** — they bypass the `$30/mo` compute credit.
3. **Why an HTTPS Gateway is Required**: The official `modal@0.12.0` JS SDK depends on `@grpc/grpc-js` and **cannot run inside Cloudflare Workers V8 isolates**. Helios ships a lightweight Python FastAPI ASGI gateway in `infrastructure/modal/sandbox_gateway.py` (billed out of the same `$30/mo` credit).
4. **Deploy the Modal Sandbox Gateway**:
   ```bash
   pip install modal
   modal token new
   # Generate a strong shared secret for Workers -> Modal auth
   openssl rand -hex 32
   # Create the Modal secret expected by sandbox_gateway.py
   modal secret create helios-gateway-secret HELIOS_MODAL_GATEWAY_SECRET="<your-generated-hex-secret>"
   # Deploy the FastAPI gateway
   modal deploy infrastructure/modal/sandbox_gateway.py
   ```
5. **Wire Modal into Helios**:
   - Copy the deployed `https://<workspace>--helios-sandbox-gateway-....modal.run` URL into `HELIOS_MODAL_GATEWAY_URL`.
   - Store the shared secret as `HELIOS_MODAL_GATEWAY_SECRET` (`wrangler secret put`).
   - Only **after** verifying **Workspace Spend Limit = `$0`** in the Modal dashboard, set `MODAL_VERIFIED_ZERO_SPEND=true`. (`infrastructure/cloudflare/preflight.ts` blocks Modal activation unless this attestation flag is `true`.)

---

## 5. GitHub App (Authoritative Git History, PRs, Webhooks & Actions CI)

1. **Create a GitHub App** in **GitHub Settings → Developer Settings → GitHub Apps → New GitHub App**:
   - **Webhook URL**: `https://<your-worker>.<subdomain>.workers.dev/webhooks/github`
   - **Webhook Secret**: Generate via `openssl rand -hex 32` → save as `GITHUB_WEBHOOK_SECRET`.
   - **Least-Privilege Repository Permissions**:
     - `Contents`: **Read & Write** (branches, commits, source sync)
     - `Pull requests`: **Read & Write** (PR creation & review comments)
     - `Issues`: **Read & Write** (task/issue linking)
     - `Checks`: **Read & Write** (verification evidence reporting)
     - `Actions`: **Read & Write** (dispatching static preview & iOS XcodeGen workflows)
     - `Metadata`: **Read-only** (mandatory)
   - **Subscribe to events**: `push`, `pull_request`, `issues`, `check_run`, `workflow_run`.
2. **Generate & Convert the Private Key to PKCS#8 PEM (CRITICAL for Cloudflare Workers)**:
   GitHub downloads RSA private keys in **PKCS#1** format (`BEGIN RSA PRIVATE KEY`). Cloudflare Workers WebCrypto (`@octokit/auth-app@8.3.1`) requires **PKCS#8** (`BEGIN PRIVATE KEY`). Convert it locally before storing:
   ```bash
   openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
     -in helios-app.private-key.pem \
     -out helios-app.pkcs8.pem
   ```
   Upload `helios-app.pkcs8.pem` via:
   ```bash
   wrangler secret put GITHUB_APP_PRIVATE_KEY -c wrangler.free.jsonc < helios-app.pkcs8.pem
   ```
   Then securely delete the local `.pem` files.
3. **Set `GITHUB_APP_ID` and `GITHUB_WEBHOOK_SECRET`** via `wrangler secret put`.
4. **Verify GitHub Actions Spending Limit**: On GitHub Free accounts, the default Actions spending limit is **`$0`** (blocking accidental paid overages). Use public repos for unlimited free standard runners, or keep private repo runs strictly within **2,000 billed min/mo** (remembering the **10x macOS multiplier** = 200 wall-min/mo max on private repos). Never use larger runners.

---

## 6. Optional Gated Providers

### Google Gemini API (Non-EEA Personal Opt-In Only)

- **Legal Restriction**: Per [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms), Unpaid/Free services **MUST NOT** be used for apps made available to users in the **EEA, Switzerland, or the UK**. Outside EEA/CH/UK, Unpaid inputs/outputs may be used to train/improve Google products and reviewed by humans.
- **Setup (only if eligible)**:
  1. Create a key at [aistudio.google.com](https://aistudio.google.com/) in a project with **NO billing account linked** (hard HTTP `429` at dynamic quota; resets midnight Pacific Time).
  2. Store `GEMINI_API_KEY` as a secret.
  3. Explicitly opt in by setting `GEMINI_FREE_ENABLED=true` and ensuring `allowEeaGemini=false` / non-EEA region policy and `confidentialRepo=false` on the project.

### NVIDIA NIM (`build.nvidia.com` — Local Prototyping / Evaluation Only)

- **Terms Restriction**: Governed by NVIDIA API Trial Terms (~40 RPM dynamic rate limits, hard `429`), which **prohibit production and commercial workloads**.
- **Setup (local dev/evaluation only)**:
  1. Generate a key at [build.nvidia.com](https://build.nvidia.com) (`https://integrate.api.nvidia.com/v1`).
  2. Set `NVIDIA_API_KEY` and `ALLOW_PROTOTYPING_PROVIDERS=true` **only** in local `.dev.vars` (never in production `wrangler.free.jsonc`).

### Local Ollama / Custom OpenAI-Compatible BYOK

- For offline/local WSL2 development without touching external free quotas, run Ollama (`http://localhost:11434/v1`) or any OpenAI-compatible server and configure it as a local provider in `.dev.vars` or Helios Settings.
- Remember: production cloud deployments on `*.workers.dev` cannot reach your local machine and do not depend on Ollama.

---

## 7. Registering MCP Servers

Helios connects to remote Model Context Protocol (MCP) servers over **Streamable HTTP (`/mcp`)** using Cloudflare Workers-compatible transports (`createMcpHandler` from `agents/mcp/server` or `WebStandardStreamableHTTPServerTransport` with `@modelcontextprotocol/sdk/validation/cfworker`).

When registering an MCP server in Helios Settings (`helios_mcp_servers`):
1. Provide an **HTTPS** endpoint URL (SSRF checks reject private/loopback/metadata IPs in production).
2. Store any MCP bearer token in `UserSecretsStore` (never in plaintext D1 columns).
3. Assign explicit **capability scopes** (`read` vs `write`/`destructive`) and **per-agent allowlists** so only authorized roles (e.g., `documentation_engineer`, `qa_engineer`) can invoke specific MCP tools.
4. Mutating MCP tools automatically require human approval (`WAITING_FOR_APPROVAL`).
