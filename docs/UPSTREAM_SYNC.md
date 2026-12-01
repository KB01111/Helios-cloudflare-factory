# Upstream Synchronization Strategy (`cloudflare/vibesdk`)

Helios is built as a clean downstream fork of [Cloudflare VibeSDK](https://github.com/cloudflare/vibesdk), preserving its full git history, MIT `LICENSE`, and copyright attribution (`Copyright (c) 2025 Cloudflare`).

## Baseline Upstream Pin

| Property | Value |
|---|---|
| Upstream Repository | `https://github.com/cloudflare/vibesdk.git` |
| Upstream Remote Name | `upstream` |
| Tracked Branch | `main` |
| Imported Baseline Commit | `32c9e429cd2712ea5959a89f65ae434162b89229` (`Merge pull request #460 from cloudflare/staging`) |
| Upstream License | MIT License (`Copyright (c) 2025 Cloudflare`) — preserved verbatim in [`LICENSE`](../LICENSE) |

## Local Remote Configuration

Verify or configure the `upstream` remote in any clone:

```bash
git remote add upstream https://github.com/cloudflare/vibesdk.git
git remote set-url --push upstream DISABLED
git fetch upstream main
```

Setting the push URL to `DISABLED` prevents accidental pushes to Cloudflare's upstream repository.

## Synchronization Procedure

To pull new upstream changes without clobbering Helios customizations:

1. **Fetch upstream**:
   ```bash
   git fetch upstream main
   ```
2. **Inspect incoming commits and binding/wrangler diffs**:
   ```bash
   git log --oneline HEAD..upstream/main
   git diff HEAD...upstream/main -- wrangler.jsonc package.json
   ```
3. **Merge on a dedicated sync branch** (never rebase shared history):
   ```bash
   git checkout -b sync/vibesdk-$(git rev-parse --short upstream/main)
   git merge --no-ff upstream/main
   ```
4. **Verify Helios invariants after resolving conflicts**:
   - `LICENSE` remains intact with Cloudflare's MIT copyright notice.
   - `assets/` remains intact.
   - Helios `FREE_ONLY` profile and wrangler config remain free of paid-only bindings (Dynamic Workers, Containers, Artifacts, Workers for Platforms dispatch namespaces, paid observability/domains).
   - Run `bun run typecheck`, `bun run lint`, and `bun run test`.
5. **Update this file** with the newly merged upstream commit SHA and open a PR/merge into `master`.

## Windows 11 Git Settings

When developing on Windows 11, enable long paths in the local repository config:

```bash
git config core.longpaths true
```
