# Windows 11 & WSL2 Local Development Setup

> **Cloud Independence Guarantee**: Once Helios is deployed to Cloudflare Workers Free (`*.workers.dev`), Modal Starter, and GitHub, the platform runs **100% in the cloud**. It **never** depends on your Windows 11 laptop/workstation staying powered on or connected to the internet. Windows 11 / WSL2 is used solely for local development, running tests, and executing `wrangler` deployments.

---

## 1. Verified Local Toolchain Baseline (`2026-12-01`)

The Helios foundation was verified locally on Windows 11 with the following toolchain versions:

| Tool | Verified Version | Purpose |
|---|---|---|
| **Bun** | `1.3.14` | Primary package manager & script runner (`bun.lock`, `workspace:*` for `space/`) |
| **Node.js** | `v24.15.0` | Runtime compatibility & tooling (`engines: >= 22`) |
| **Git for Windows** | `2.54.0.windows.1` | Source control (`core.longpaths=true`) |
| **Wrangler** | `4.90.0` (repo local) / `4.169.1` (latest verified) | Local Workers dev, D1 migrations, secrets, `wrangler.free.jsonc` deploy |
| **WSL2 (Ubuntu)** | Ubuntu on WSL2 | **Recommended** for running full `vitest-pool-workers` Durable Object SQLite test suites |

---

## 2. Git Configuration on Windows 11

Before cloning or working on Windows 11, enable long path support in the repository config so deep `node_modules` and nested paths do not fail:

```powershell
git config core.longpaths true
```

Notes verified against the upstream `cloudflare/vibesdk` baseline (`32c9e42`):
- **Symlinks**: Zero symlinks exist in the repository, so `core.symlinks=false` (Windows default) is safe.
- **Line Endings**: If `core.autocrlf=true` is set globally on Windows, watch for CRLF warnings on shell scripts or `.github/workflows/*.yml`; `.editorconfig` and LF endings are recommended inside WSL2.

---

## 3. Installing Dependencies on Windows 11 (Verified Bun Workaround)

### Known Windows Issue: Bun Workspace `prepare` Lock Race

Running plain `bun install` on Windows 11 fails during the `@space-do/space` workspace package's `prepare` lifecycle script (`esbuild` reports `The process cannot access "../node_modules"` because Bun still holds the NTFS directory handle).

### Verified Workaround

Always install on native Windows using `--ignore-scripts`, then explicitly build the `space` workspace package:

```powershell
bun install --ignore-scripts
bun run --cwd space build
```

Verify that `space/dist/index.js` builds cleanly (~83.3 kB). If `bun install` touched `bun.lock` unexpectedly and you did not intend to modify dependencies, restore it with `git checkout -- bun.lock`.

---

## 4. POSIX Script Compatibility & Windows Defender Performance

### POSIX Inline Environment Variables

Several `package.json` scripts use POSIX inline environment variables (for example `DEV_MODE=true vite`, `CI=true wrangler ...`, `VIBESDK_RUN_INTEGRATION_TESTS=1 vitest ...`, and `rm -rf ./dist` inside `sdk/package.json`).

- **Always invoke scripts via `bun run <script>`** (Bun provides a cross-platform shell for `package.json` scripts) or run inside **WSL2 Ubuntu**.
- Avoid pasting POSIX `KEY=val cmd` syntax directly into Windows PowerShell.

### Windows Defender NTFS Latency

Real-time NTFS scanning by Windows Defender noticeably slows cold `bun install` (~3 min) and cold `tsc -b` (~3 min) on `C:\`. Incremental typechecks and builds are fast once warm. For the fastest local feedback loop, keep your active working copy inside the **WSL2 Linux ext4 filesystem** (`~/projects/helios`), **not** under `/mnt/c/...`.

---

## 5. Running Tests: `vitest-pool-workers` SQLite `MAX_PATH` / `EBUSY` on Windows

### Root Cause on Native Windows

When running `bun run test` on native Windows, Miniflare persists Durable Object SQLite files under:

```text
%TEMP%\miniflare-<hash>\do\vitest-pool-workers-runner--__VITEST_POOL_WORKERS_USER_OBJECT<Class>\...
```

With a standard Windows `%TEMP%` path (e.g., `C:\Users\<username>\AppData\Local\Temp`), `workerd`'s embedded SQLite C++ driver can exceed Windows' 260-character `MAX_PATH` limit (`SQLITE_CANTOPEN`), and teardown can hit `EBUSY` on directory removal. Pure logic unit tests pass on native Windows, while DO-SQLite tests require WSL2 (or a short `TEMP` path + Windows LongPathsEnabled).

### Recommended WSL2 Ubuntu Workflow (Full Suite)

1. Open **Ubuntu (WSL2)** and clone the repo into native Linux ext4 storage:
   ```bash
   mkdir -p ~/projects && cd ~/projects
   git clone <your-helios-repo-url> helios
   cd helios
   ```
2. Install Bun in WSL2 if not already present:
   ```bash
   curl -fsSL https://bun.sh/install | bash
   ```
3. Install dependencies and build `space`:
   ```bash
   bun install
   bun run --cwd space build
   ```
4. Run the full verification suite:
   ```bash
   bun run preflight
   bun run typecheck
   bun run --cwd space typecheck
   bun run lint
   bun run test
   bun run build
   ```

> **Native Windows Short-`TEMP` Alternative (Quick Pure/Focused Tests)**:
> ```powershell
> mkdir C:\t -Force | Out-Null
> $env:TEMP = "C:\t"
> $env:TMP = "C:\t"
> bunx vitest run worker/helios/__tests__/preflight.test.ts
> ```

---

## 6. Local `.dev.vars` Configuration & Running the Dev Server

1. **Create `.dev.vars`** from the zero-cost example template (never commit `.dev.vars*`):
   ```bash
   cp .dev.vars.free.example .dev.vars
   ```
2. **Fill in local zero-cost keys** in `.dev.vars`:
   - `JWT_SECRET` (random 32+ byte hex string for local sessions)
   - `GROQ_API_KEY` (free Groq key — no card required)
   - `OPENROUTER_API_KEY` (free OpenRouter key with **$0 balance**)
   - Optional: `HELIOS_MODAL_GATEWAY_URL` & `HELIOS_MODAL_GATEWAY_SECRET` (only after setting Modal Spend Limit = `$0` and `MODAL_VERIFIED_ZERO_SPEND=true`)
   - Verify zero-cost guard flags remain set:
     ```env
     FREE_ONLY=true
     ALLOW_PAID_MODELS=false
     ALLOW_PAID_FALLBACK=false
     ALLOW_AUTOMATIC_UPGRADES=false
     MAX_OUT_OF_POCKET_SPEND_USD=0
     GEMINI_FREE_ENABLED=false
     ALLOW_PROTOTYPING_PROVIDERS=false
     ```
3. **Apply local D1 migrations**:
   ```bash
   bun run db:migrate:local
   ```
4. **Start the local React + Worker dev server**:
   ```bash
   bun run dev
   ```
   `@cloudflare/vite-plugin` starts both the React frontend and the Cloudflare Worker together at `http://localhost:5173`.
5. **Optional local browser console sidecar** (for ThinkAgent's browser-console tool; absence only logs a warning):
   ```bash
   bun run dev:browser
   ```

> **Local Workers AI Quota Note**: Even local `wrangler dev` invocations that call remote `env.AI` count against Cloudflare's **10,000 Neurons/day** free allowance. Keep Groq / OpenRouter `:free` (or local Ollama) as your primary dev models.
