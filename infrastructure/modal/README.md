# Helios Modal Starter Sandbox Gateway (`$0` Out-of-Pocket)

This directory contains Helios's **ephemeral Linux sandbox gateway** deployed on [Modal Starter](https://modal.com/pricing) (`$0/mo` base + `$30/mo` recurring non-rollover compute credit, `1 TiB/mo` free network egress).

## Why an HTTPS FastAPI Gateway?

The official JavaScript/TypeScript `modal` SDK depends on `@grpc/grpc-js` / `nice-grpc` (Node.js HTTP/2 gRPC) and **cannot run inside Cloudflare Workers V8 isolates**. Deploying `sandbox_gateway.py` as a lightweight `@modal.asgi_app()` inside your Modal Starter workspace:

- Keeps Cloudflare Workers 100% Web-standard `fetch()` compatible.
- Consumes only your existing `$30/mo` recurring Modal Starter credit (scales to zero after 60s idle).
- Enforces hard CPU (`<= 2.0`), memory (`<= 2048 MiB`), sandbox timeout (`<= 30m`), idle termination (`<= 10m`), path confinement (`/workspace`), and credential isolation (blocks injecting platform API keys into untrusted sandboxes).

---

## Mandatory Zero-Spend Checklist (DO THIS FIRST!)

> **CRITICAL**: Modal Starter requires a payment method (Stripe), and Modal's default Workspace Spend Limit is **non-zero** above the `$30/mo` credit. You **MUST** configure hard caps before deploying or setting `MODAL_VERIFIED_ZERO_SPEND="true"` in Helios!

1. Log into the [Modal Dashboard](https://modal.com/settings) and open **Usage & Billing**.
2. Set **Workspace Spend Limit = `$0`** (net out-of-pocket cap after the `$30/mo` recurring credit — Modal automatically stops workloads before incurring any paid charge).
3. Set **Workspace Budget <= `$28`** (early-warning threshold with a `$2` buffer inside the `$30/mo` credit).
4. **Never invoke Modal token-based Model APIs** — they bypass the `$30` monthly compute credit.
5. Periodically verify no orphaned Modal Volumes remain (`modal volume list`).

---

## Setup & Deployment

### 1. Install Modal CLI & Authenticate

```bash
pip install modal
modal setup
```

### 2. Create the Gateway Bearer Secret

Generate a strong random secret (at least 24 characters; 64 hex chars recommended):

```bash
openssl rand -hex 32
```

Store it in Modal Secrets (never commit it to git):

```bash
modal secret create helios-gateway-secret \
  HELIOS_MODAL_GATEWAY_SECRET="<your-64-char-hex-secret>"
```

### 3. Deploy the ASGI Gateway

```bash
modal deploy infrastructure/modal/sandbox_gateway.py
```

Modal will print the HTTPS endpoint URL, e.g.:
`https://<your-workspace>--helios-sandbox-gateway-fastapi-app.modal.run`

### 4. Wire Into Helios (`FREE_ONLY`)

Upload the secrets to your Cloudflare Worker (`wrangler.free.jsonc`):

```bash
npx wrangler secret put HELIOS_MODAL_GATEWAY_SECRET --config wrangler.free.jsonc
npx wrangler secret put MODAL_SANDBOX_GATEWAY_URL --config wrangler.free.jsonc
```

Only **after** completing the Mandatory Zero-Spend Checklist above, set in `.dev.vars` or Worker vars:

```env
MODAL_VERIFIED_ZERO_SPEND="true"
MODAL_WORKSPACE_BUDGET_USD="28"
```

Run Helios preflight to confirm compliance:

```bash
bun run infrastructure/cloudflare/preflight.ts --config wrangler.free.jsonc
```

---

## API Reference (All `/v1/*` Routes Require `Authorization: Bearer <HELIOS_MODAL_GATEWAY_SECRET>`)

| Method & Path | Purpose |
|---|---|
| `GET /health` | Unauthenticated liveness & limit metadata probe |
| `POST /v1/sandboxes` | Spawn an ephemeral Linux sandbox (optional `preview_ports`, `git_repo_url`, `env`) |
| `GET /v1/sandboxes/{id}` | Inspect sandbox running/terminated status & live preview tunnels |
| `DELETE /v1/sandboxes/{id}` | Terminate sandbox immediately |
| `POST /v1/sandboxes/{id}/exec` | Execute command inside `/workspace` with hard timeout & bounded output |
| `POST /v1/sandboxes/{id}/files/read` | Read UTF-8 or base64 file confined to `/workspace` |
| `POST /v1/sandboxes/{id}/files/write` | Write UTF-8 or base64 file confined to `/workspace` |
| `POST /v1/sandboxes/{id}/files/list` | List workspace directory tree (prunes `.git`/`node_modules` by default) |
| `POST /v1/sandboxes/{id}/git` | Safe structured git ops (`status`, `diff`, `log`, `branch`, `checkout`, `commit`, `clone`, `pull`, `push`) |
| `POST /v1/sandboxes/{id}/snapshot` | Export bounded `tar.gz` workspace snapshot (base64) |
| `GET /v1/sandboxes/{id}/tunnels` | Retrieve live HTTPS preview tunnel URLs for Tier 2 previews |

---

## Security Boundaries

- **No platform secrets inside sandboxes**: `sandbox_gateway.py` rejects injecting `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `CLOUDFLARE_API_TOKEN`, `JWT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, etc. into sandbox `env`. Instead, pass a short-lived scoped `HELIOS_SANDBOX_TOKEN` pointing OpenCode at `https://<worker>.workers.dev/api/v1/openai`.
- **Workspace confinement**: All filesystem and `cwd` paths are normalized and strictly confined inside `/workspace`.
- **Ephemeral lifecycle**: Every sandbox has an explicit `timeout_sec` (default 10m, max 30m) and `idle_timeout_sec` (default 3m, max 10m).
