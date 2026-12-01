# Helios Security Architecture & Threat Model

Helios orchestrates autonomous AI agents that read external repositories, generate and execute code, inspect webpages, call external MCP tools, and interact with GitHub and deployment targets. Security is enforced as a **defense-in-depth, fail-closed control plane** built atop Cloudflare VibeSDK's existing Hono security stack.

---

## 1. Zero-Trust Threat Model

Helios enforces an explicit boundary between **trusted control-plane code/policy** and **untrusted external inputs**:

| Input Source | Trust Level | Primary Risks | Mandatory Control |
|---|---|---|---|
| **Repository files, issues, PRs, commit messages** | **Untrusted** | Indirect prompt injection, malicious scripts (`postinstall`), path traversal | Treated strictly as data; never concatenated into system prompts without framing; executed only inside isolated ephemeral sandboxes |
| **LLM-generated code & diffs** | **Untrusted** | Arbitrary code execution, secret exfiltration, SSRF, XSS | Never evaluated inside Control Plane Workers; executed only in sandboxed previews/containers; gated by automated security review & HITL approvals |
| **Webpages, preview DOMs, Browser Run outputs** | **Untrusted** | Indirect prompt injection, DOM-based exfiltration, malicious redirects | Isolated preview origins (`iframe` sandbox), strict egress/SSRF validation, sanitized console/DOM extraction |
| **MCP server responses & tool metadata** | **Untrusted** | Tool poisoning, prompt injection, oversized payloads, unauthorized mutations | Per-agent MCP allowlists, read/write scope separation, Zod/CF-safe schema validation (`@modelcontextprotocol/sdk/validation/cfworker`), HITL gate on mutating MCP calls |
| **Webhook payloads (GitHub, external CI)** | **Untrusted** | Spoofing, replay attacks, malformed JSON | Raw-body HMAC-SHA256 verification before JSON parsing + delivery ID deduplication |

---

## 2. Authentication, Authorization, Tenant Isolation, CSRF/CORS & Rate Limiting

### Default-Deny Route Authentication & Project Authorization

- **Default Owner-Only Middleware**: In `worker/app.ts`, every `/api/*` route inherits `setAuthLevel(AuthConfig.ownerOnly)` by default. Any public endpoint (such as `/api/health` or signed webhook receivers) must explicitly opt into the documented auth-override pattern and implement its own cryptographic verification.
- **Tenant & Project Isolation**:
  - Every D1 query in `worker/database/services/HeliosService.ts` scopes reads and mutations by authenticated `userId` (and `projectId` ownership verification) — never trusting client-supplied IDs alone.
  - Durable Objects (`SpaceDO`, `ThinkAgent`, `HeliosPiAgentDO`, `HeliosOrchestratorDO`) are addressed using server-derived tenant/project identifiers so one user cannot address or hijack another tenant's DO instance.
  - Sandbox jobs and short-lived tokens are strictly bound to `(userId, projectId, taskId, sessionId)`.

### CSRF, CORS & Security Headers

- **Double-Submit Cookie CSRF (`worker/app.ts` & `worker/config/security.ts`)**:
  - `CsrfService` issues a `csrf-token` cookie (2-hour TTL, rotated on authentication state changes) and validates the matching `X-CSRF-Token` header on all state-changing HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`), returning HTTP `403` (`CSRF_VIOLATION`) on mismatch.
- **Strict Origin-Validated CORS**:
  - `getAllowedOrigins(env)` in `worker/config/security.ts` restricts CORS to explicitly configured production origins (`CUSTOM_DOMAIN`, `*.workers.dev` in `FREE_ONLY` when `CUSTOM_DOMAIN` is unset, separate preview domain if configured, and `localhost`/`127.0.0.1` strictly when `isDev(env)` is true). Wildcard `*` with `credentials: true` is never allowed.
- **Secure HTTP Headers & CSP**:
  - Applied globally via Hono `secureHeaders(getSecureHeadersConfig(env))` (excluding WebSocket upgrades and OAuth redirect paths), enforcing Content-Security-Policy, `X-Content-Type-Options`, `Referrer-Policy`, and strict `frame-ancestors`.

### Rate Limiting

- Global and auth rate limiting run on `/api/*` via `RateLimitService.enforceGlobalApiRateLimit()`.
- In `FREE_ONLY` mode where Cloudflare's `unsafe.bindings` (`API_RATE_LIMITER`, `AUTH_RATE_LIMITER`) are omitted, `worker/services/rate-limit/rateLimits.ts` cleanly falls back to **`DORateLimitStore`** (free-tier SQLite Durable Object).

---

## 3. Secret Management, Key Custody, Scoped Sandbox Tokens & Redaction

### Server-Side Key Custody

- **Zero Secrets in Git or Client Bundles**: `.dev.vars*` and `.prod.vars` are gitignored and must never be committed. Production secrets are set exclusively via `wrangler secret put ... -c wrangler.free.jsonc`.
- **User Secrets Store Contract**: Per-user BYOK credentials live in `UserSecretsStore` (SQLite DO) encrypted at rest. Its RPC methods preserve the VibeSDK non-throwing contract (returning `null` or `boolean` on failure rather than leaking internal exception stacks).
- **Provider Keys Never Enter Sandboxes**: `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `CLOUDFLARE_API_TOKEN`, `GEMINI_API_KEY`, `NVIDIA_API_KEY`, and `GITHUB_APP_PRIVATE_KEY` stay exclusively inside Cloudflare Workers secrets / `UserSecretsStore`. Untrusted code running inside Modal Linux sandboxes has zero access to raw provider keys.

### Short-Lived Scoped Sandbox Tokens (`HELIOS_SANDBOX_TOKEN`)

- When Helios launches an OpenCode or build session inside a Modal Linux Sandbox, the Control Plane mints a short-lived, cryptographically signed `HELIOS_SANDBOX_TOKEN`:
  - **Scope**: Single `(projectId, taskId, sessionId)` with bounded token/request allowance and strict TTL (e.g., matching sandbox `timeoutMs`).
  - **Audience**: Valid ONLY on Helios's `/api/v1/openai` proxy endpoint (cannot call `/api/*` admin, billing, secret, or GitHub routes).
  - **Revocation**: Immediately invalidated when the task completes, fails, is cancelled, or when a kill switch is engaged.
- Workers-to-Modal calls authenticate separately with `HELIOS_MODAL_GATEWAY_SECRET` over HTTPS (Bearer token validated in `infrastructure/modal/sandbox_gateway.py`).

### Secret Redaction Pipeline

Before writing logs, tool outputs, terminal streams, build artifacts, audit records, or passing command outputs back into LLM prompts, Helios applies automated secret redaction (`SecretRedactionReport` in `shared/helios/github-mcp-security.ts`) matching high-entropy tokens and known provider prefixes (`gsk_`, `sk-or-`, `ghp_`, `ghs_`, `github_pat_`, `AIza`, `nvapi-`, `ak-`/`as-`, PEM private key blocks, JWTs, `Authorization: Bearer ...` headers).

---

## 4. Sandbox & Preview Isolation

### Preview Origin & Iframe Sandboxing

- **Separate Preview Origins**: Untrusted generated applications (Tier 2 Modal dev tunnels, Tier 3 GitHub Pages static previews, Tier 4 isolated preview Workers) are served from origins separate from the Helios Control Plane origin so preview JavaScript **cannot** access Control Plane cookies, CSRF tokens, `localStorage`, or authenticated `/api/*` endpoints.
- **Strict `iframe` Sandboxing**: Embedded previews use restrictive `sandbox` attributes (never combining `allow-scripts` with `allow-same-origin` on a same-origin frame) and strip `Referrer` leakage.

### Network Egress & SSRF Protection

- **Control Plane SSRF Guard**: Any server-side `fetch` triggered by user configuration (custom MCP server URLs, OpenAI-compatible base URLs, Browser Run targets, webhook callbacks) MUST reject:
  - Non-`https://` schemes in production (explicit `http://localhost` permitted only in local dev mode)
  - Loopback (`127.0.0.0/8`, `::1`, `localhost`)
  - Private RFC 1918 ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`)
  - Link-local & cloud metadata IPs (`169.254.0.0/16`, `169.254.169.254`, `fe80::/10`, `fd00::/8`, IPv4-mapped IPv6 `::ffff:...`)
- **Sandbox Resource & Network Controls**: Modal sandboxes enforce hard `timeoutMs`, `cpuLimit`, `memoryLimitMiB`, idle termination, and do not mount Control Plane secrets or persistent host volumes across tenants.

### Path Traversal & Command Validation

- **Workspace Path Containment**: Every file read, write, edit, or delete in `SpaceDO` and `infrastructure/modal/sandbox_gateway.py` resolves canonical paths relative to the workspace root, rejecting `..` escapes, null bytes, and symlinks pointing outside the workspace root.
- **Command Validation**:
  - `SpaceDO` keeps workspace bash disabled (explicit structured RPC file tools only).
  - Modal sandbox command execution enforces strict timeout bounds, explicit working-directory containment, non-root execution where supported, and output truncation to avoid memory/log exhaustion.

---

## 5. Webhook HMAC-SHA256 Verification & Replay Safety

GitHub App webhooks (`POST /webhooks/github`) are verified before any payload parsing or state transition:

1. **Raw Body Capture**: Read the exact raw request bytes (`const rawBody = await request.text()`) prior to any JSON parsing.
2. **Constant-Time WebCrypto HMAC-SHA256**: Verify the `x-hub-signature-256` header against `GITHUB_WEBHOOK_SECRET` using **`@octokit/webhooks-methods@6.0.0`** (zero-dependency pure WebCrypto `verify(secret, rawBody, signature)`) or direct `crypto.subtle` HMAC-SHA256. Requests with missing or invalid signatures fail closed with HTTP `401`.
3. **Replay Protection**:
   - Extract `X-GitHub-Delivery` (UUID) and atomically record it in D1 / `HeliosOrchestratorDO` with a bounded TTL window; duplicate delivery IDs are rejected/ignored idempotently.
   - Reject stale requests outside the allowed timestamp window when timestamps are provided.
4. **Workers Compatibility**: Avoid bundling full `@octokit/webhooks` (Node `setTimeout(...).unref` V8 pitfall); use `@octokit/core@7.0.8` + `@octokit/auth-app@8.3.1` (with **PKCS#8 PEM** `GITHUB_APP_PRIVATE_KEY`) + `@octokit/webhooks-methods@6.0.0`.

---

## 6. Data Governance & Regional/Terms Controls

Helios enforces legal and privacy constraints in code via `DataGovernancePolicy` (`shared/helios/github-mcp-security.ts`) evaluated before every inference request:

| Policy Gate | Default in `FREE_ONLY` | Enforcement Rule |
|---|---|---|
| **EEA / Switzerland / UK Gemini Prohibition** (`GEMINI_FREE_ENABLED` / `allowEeaGemini`) | `false` (**Blocked**) | Per [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms), Unpaid/Free Gemini services **must not** power apps made available to users in the EEA, Switzerland, or UK. Helios blocks Gemini Free unless an operator explicitly opts in for non-EEA/CH/UK personal use. |
| **Confidential Repository Gating** (`confidentialRepo`) | Enforced per project | When `confidentialRepo: true`, the Intelligence Router automatically excludes providers whose free tier allows model training / human review (Google Gemini Free) or non-ZDR free upstream logging (unfiltered OpenRouter `:free` upstreams), restricting inference to compliant providers or local Ollama/BYOK endpoints. |
| **Prototyping-Only Provider Gate** (`ALLOW_PROTOTYPING_PROVIDERS`) | `false` (**Blocked**) | NVIDIA NIM (`build.nvidia.com`) is governed by NVIDIA API Trial Terms prohibiting production/commercial workloads. Excluded from production/shared `FREE_ONLY` routing pools; permitted only when `ALLOW_PROTOTYPING_PROVIDERS=true` in local development/evaluation. |
| **AI Gateway Unified Billing Lock** (`byok_only` + `cf-aig-no-wholesale: true`) | Enforced (`byok_only: true`) | Prevents unintended routing of prompts through Cloudflare's paid wholesale billing or unapproved third-party fallback endpoints. |

---

## 7. Human-in-the-Loop (HITL) Approval Gates & Audit Trails

### Mandatory `WAITING_FOR_APPROVAL` Gates

Autonomous agents **cannot** unilaterally execute high-impact operations. When a task or tool reaches a gated action, `HeliosOrchestratorDO` (and `PiHarness` via `beforeTool` + `harness.signal()`) parks the task in `WAITING_FOR_APPROVAL` and writes a `helios_approvals` record:

1. **Destructive Git & Storage Operations**: Force pushes, branch/repository deletion, `git reset --hard`, D1/app database wipes.
2. **Pull Request Merges**: Merging agent-authored PRs into protected branches (`main`/`master`).
3. **Production Deployments**: Any deploy to `*.workers.dev`, Cloudflare Pages, or GitHub Pages.
4. **Security & Cost Policy Changes**: Modifying `CostPolicyConfig`, disabling `FREE_ONLY`, toggling kill switches, rotating secrets, adding/modifying MCP servers or agent permission scopes.
5. **External Mutating MCP Tools**: Any MCP tool classified with `write` or `destructive` capability.

### Immutable Audit Trail

All security-relevant actions (approvals/rejections, policy denials, kill-switch changes, webhook verification failures, sandbox launches, deployment attempts, secret rotations, and cost-policy evaluations) are written to **`helios_audit_records`** in D1 (alongside VibeSDK's existing `audit_logs` table) recording `actorId`, `action`, `resourceType`, `resourceId`, `decision`, `approvalId`, `redactedMetadata`, and UTC timestamp.

---

## 8. Reporting a Vulnerability

If you discover a security vulnerability in Helios:

1. **Do NOT** open a public GitHub issue containing exploit details or exposed secrets.
2. Report privately to the repository maintainers via GitHub Security Advisories (or private maintainer contact) with reproduction steps, affected component/route, and impact assessment.
3. If an upstream Cloudflare VibeSDK vulnerability is discovered, coordinate disclosure with Cloudflare's security process as well.
