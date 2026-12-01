"""
Helios Ephemeral Linux Sandbox Gateway on Modal Starter ($0/mo + $30/mo credit).

Why a Modal HTTPS FastAPI Gateway?
  - The official JavaScript/TypeScript `modal` SDK uses `@grpc/grpc-js` (Node HTTP/2
    gRPC), which cannot run inside Cloudflare Workers V8 isolates.
  - Hosting this lightweight `@modal.asgi_app()` inside your Modal Starter workspace
    (billed out of the same $30/mo recurring compute credit) exposes a clean Bearer-
    authenticated HTTPS JSON API that Cloudflare Workers calls via standard `fetch()`.

MANDATORY ZERO-SPEND CONFIGURATION (Modal Dashboard -> Usage & Billing):
  1. Set Workspace Spend Limit = $0 (hard stop after $30/mo recurring credit).
  2. Set Workspace Budget <= $28 (early warning / safety margin).
  3. Never invoke Modal token-based Model APIs (they bypass the $30 credit).

Deploy:
  modal secret create helios-gateway-secret HELIOS_MODAL_GATEWAY_SECRET="<64-char-hex>"
  modal deploy infrastructure/modal/sandbox_gateway.py
"""

from __future__ import annotations

import base64
import hmac
import os
import posixpath
import shlex
import time
from typing import Any, Literal

import modal
from fastapi import Depends, FastAPI, Header, HTTPException, status
from pydantic import BaseModel, Field

# ---------------------------------------------------------------------------
# Hard server-side resource & budget guardrails (protect the $30/mo credit)
# ---------------------------------------------------------------------------
WORKSPACE_ROOT = "/workspace"
DEFAULT_CPU = 1.0
MAX_CPU = 2.0
DEFAULT_MEMORY_MIB = 1024
MAX_MEMORY_MIB = 2048
DEFAULT_TIMEOUT_SEC = 600  # 10 minutes
MAX_TIMEOUT_SEC = 1800  # 30 minutes hard ceiling
DEFAULT_IDLE_TIMEOUT_SEC = 180  # 3 minutes idle auto-termination
MAX_IDLE_TIMEOUT_SEC = 600  # 10 minutes max idle window
DEFAULT_EXEC_TIMEOUT_SEC = 60
MAX_EXEC_TIMEOUT_SEC = 300
MAX_FILE_BYTES = 2 * 1024 * 1024  # 2 MiB
MAX_OUTPUT_BYTES = 256 * 1024  # 256 KiB stdout/stderr cap
MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024  # 10 MiB tar.gz export cap
ALLOWED_PREVIEW_PORTS = {3000, 4173, 4321, 5173, 8000, 8080, 8787}

# Env vars that must NEVER be forwarded into untrusted sandboxes
FORBIDDEN_SANDBOX_ENV_KEYS = frozenset(
    {
        "HELIOS_MODAL_GATEWAY_SECRET",
        "MODAL_TOKEN_ID",
        "MODAL_TOKEN_SECRET",
        "CLOUDFLARE_API_TOKEN",
        "GROQ_API_KEY",
        "OPENROUTER_API_KEY",
        "GOOGLE_AI_STUDIO_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "NVIDIA_API_KEY",
        "GITHUB_APP_PRIVATE_KEY",
        "GITHUB_WEBHOOK_SECRET",
        "JWT_SECRET",
    }
)

app = modal.App("helios-sandbox-gateway")

# Lean ASGI gateway image (fast cold start, minimal credit footprint)
gateway_image = modal.Image.debian_slim(python_version="3.12").pip_install(
    "fastapi==0.115.6",
    "pydantic==2.10.4",
)

# Ephemeral developer sandbox image (Node 22 + Bun + Python + Git + ripgrep)
sandbox_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install(
        "bash",
        "ca-certificates",
        "curl",
        "git",
        "jq",
        "ripgrep",
        "tar",
        "unzip",
        "xz-utils",
    )
    .run_commands(
        "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
        "apt-get install -y nodejs",
        "curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash",
        "mkdir -p /workspace",
    )
)

gateway_secret = modal.Secret.from_name("helios-gateway-secret")

web_app = FastAPI(
    title="Helios Modal Sandbox Gateway",
    version="1.0.0",
    docs_url=None,
    redoc_url=None,
)


# ---------------------------------------------------------------------------
# Authentication & path safety helpers
# ---------------------------------------------------------------------------
def require_bearer_auth(authorization: str | None = Header(default=None)) -> None:
    expected = os.environ.get("HELIOS_MODAL_GATEWAY_SECRET", "").strip()
    if not expected or len(expected) < 24:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Gateway secret is not configured (minimum 24 chars required).",
        )
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Bearer token.",
        )
    provided = authorization.removeprefix("Bearer ").strip()
    if not hmac.compare_digest(provided, expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid Bearer token.",
        )


def resolve_workspace_path(rel_or_abs_path: str) -> str:
    if "\x00" in rel_or_abs_path:
        raise HTTPException(status_code=400, detail="Null byte in path is forbidden.")
    cleaned = rel_or_abs_path.strip()
    if not cleaned or cleaned == ".":
        return WORKSPACE_ROOT
    if cleaned.startswith("/"):
        normalized = posixpath.normpath(cleaned)
    else:
        normalized = posixpath.normpath(posixpath.join(WORKSPACE_ROOT, cleaned))

    if normalized != WORKSPACE_ROOT and not normalized.startswith(WORKSPACE_ROOT + "/"):
        raise HTTPException(
            status_code=400,
            detail=f"Path escapes workspace boundary ({WORKSPACE_ROOT}): {rel_or_abs_path}",
        )
    return normalized


def sanitize_sandbox_env(raw_env: dict[str, str] | None) -> dict[str, str]:
    safe_env: dict[str, str] = {
        "HOME": WORKSPACE_ROOT,
        "CI": "true",
        "TERM": "xterm-256color",
    }
    if not raw_env:
        return safe_env
    for key, value in raw_env.items():
        upper_key = key.upper()
        if upper_key in FORBIDDEN_SANDBOX_ENV_KEYS or upper_key.endswith("_PRIVATE_KEY"):
            raise HTTPException(
                status_code=400,
                detail=f"Forbidden credential env var cannot be injected into untrusted sandbox: {key}",
            )
        if not key.replace("_", "").isalnum():
            raise HTTPException(status_code=400, detail=f"Invalid env var name: {key}")
        safe_env[key] = str(value)
    return safe_env


def _truncate_text(text: str, limit: int = MAX_OUTPUT_BYTES) -> tuple[str, bool]:
    encoded = text.encode("utf-8", errors="replace")
    if len(encoded) <= limit:
        return text, False
    truncated = encoded[:limit].decode("utf-8", errors="ignore")
    return truncated, True


def _get_sandbox(sandbox_id: str) -> modal.Sandbox:
    try:
        return modal.Sandbox.from_id(sandbox_id)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Sandbox '{sandbox_id}' not found or already terminated: {exc}",
        ) from exc


def _collect_tunnels(sb: modal.Sandbox, timeout: int = 5) -> dict[str, str]:
    try:
        tunnels = sb.tunnels(timeout=timeout)
        return {str(port): tunnel.url for port, tunnel in tunnels.items()}
    except Exception:
        return {}


# ---------------------------------------------------------------------------
# Request / Response Models
# ---------------------------------------------------------------------------
class CreateSandboxRequest(BaseModel):
    cpu: float = Field(default=DEFAULT_CPU, gt=0.125, le=MAX_CPU)
    memory_mib: int = Field(default=DEFAULT_MEMORY_MIB, ge=256, le=MAX_MEMORY_MIB)
    timeout_sec: int = Field(default=DEFAULT_TIMEOUT_SEC, ge=30, le=MAX_TIMEOUT_SEC)
    idle_timeout_sec: int = Field(
        default=DEFAULT_IDLE_TIMEOUT_SEC, ge=30, le=MAX_IDLE_TIMEOUT_SEC
    )
    preview_ports: list[int] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    git_repo_url: str | None = None
    git_ref: str | None = None
    block_network: bool = False


class ExecRequest(BaseModel):
    command: str = Field(..., min_length=1, max_length=16_384)
    cwd: str = Field(default=WORKSPACE_ROOT)
    timeout_sec: int = Field(default=DEFAULT_EXEC_TIMEOUT_SEC, ge=1, le=MAX_EXEC_TIMEOUT_SEC)
    env: dict[str, str] = Field(default_factory=dict)


class ReadFileRequest(BaseModel):
    path: str = Field(..., min_length=1)
    encoding: Literal["utf-8", "base64"] = "utf-8"


class WriteFileRequest(BaseModel):
    path: str = Field(..., min_length=1)
    content: str
    encoding: Literal["utf-8", "base64"] = "utf-8"


class ListFilesRequest(BaseModel):
    path: str = Field(default=WORKSPACE_ROOT)
    max_depth: int = Field(default=4, ge=1, le=10)
    include_hidden: bool = False


class GitOpRequest(BaseModel):
    operation: Literal[
        "status",
        "diff",
        "log",
        "branch",
        "checkout",
        "commit",
        "clone",
        "pull",
        "push",
    ]
    repo_url: str | None = None
    ref: str | None = None
    message: str | None = None
    author_name: str = "Helios Agent"
    author_email: str = "helios-agent@users.noreply.github.com"
    remote: str = "origin"
    limit: int = Field(default=20, ge=1, le=200)


class SnapshotRequest(BaseModel):
    subpath: str = Field(default=WORKSPACE_ROOT)
    include_git: bool = False


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
@web_app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "service": "helios-modal-sandbox-gateway",
        "workspace_root": WORKSPACE_ROOT,
        "limits": {
            "max_cpu": MAX_CPU,
            "max_memory_mib": MAX_MEMORY_MIB,
            "max_timeout_sec": MAX_TIMEOUT_SEC,
            "max_idle_timeout_sec": MAX_IDLE_TIMEOUT_SEC,
            "max_exec_timeout_sec": MAX_EXEC_TIMEOUT_SEC,
            "allowed_preview_ports": sorted(ALLOWED_PREVIEW_PORTS),
        },
        "zero_spend_policy": "Requires Modal Workspace Spend Limit = $0 and Budget <= $28.",
    }


@web_app.post("/v1/sandboxes", dependencies=[Depends(require_bearer_auth)])
async def create_sandbox(req: CreateSandboxRequest) -> dict[str, Any]:
    invalid_ports = [p for p in req.preview_ports if p not in ALLOWED_PREVIEW_PORTS]
    if invalid_ports:
        raise HTTPException(
            status_code=400,
            detail=f"Disallowed preview ports {invalid_ports}. Allowed: {sorted(ALLOWED_PREVIEW_PORTS)}",
        )

    safe_env = sanitize_sandbox_env(req.env)
    sandbox_kwargs: dict[str, Any] = {
        "app": app,
        "image": sandbox_image,
        "cpu": req.cpu,
        "memory": req.memory_mib,
        "timeout": req.timeout_sec,
        "idle_timeout": req.idle_timeout_sec,
        "workdir": WORKSPACE_ROOT,
        "block_network": req.block_network,
        "env": safe_env,
    }
    if req.preview_ports:
        sandbox_kwargs["encrypted_ports"] = req.preview_ports

    sb = modal.Sandbox.create(**sandbox_kwargs)
    created_at = int(time.time())

    # Optional initial git clone
    clone_result: dict[str, Any] | None = None
    if req.git_repo_url:
        if req.block_network:
            sb.terminate()
            raise HTTPException(
                status_code=400,
                detail="Cannot clone git_repo_url when block_network=true.",
            )
        clone_cmd = ["git", "clone", "--depth", "1"]
        if req.git_ref:
            clone_cmd.extend(["--branch", req.git_ref])
        clone_cmd.extend([req.git_repo_url, WORKSPACE_ROOT])
        proc = sb.exec(*clone_cmd, timeout=120)
        stdout = proc.stdout.read()
        stderr = proc.stderr.read()
        exit_code = proc.wait()
        clone_result = {
            "exit_code": exit_code,
            "stdout": _truncate_text(stdout)[0],
            "stderr": _truncate_text(stderr)[0],
        }
        if exit_code != 0:
            sb.terminate()
            raise HTTPException(
                status_code=502,
                detail=f"Initial git clone failed (exit {exit_code}): {clone_result['stderr']}",
            )

    tunnels = _collect_tunnels(sb, timeout=5) if req.preview_ports else {}
    return {
        "sandbox_id": sb.object_id,
        "status": "running",
        "workspace_dir": WORKSPACE_ROOT,
        "created_at": created_at,
        "expires_at": created_at + req.timeout_sec,
        "idle_timeout_sec": req.idle_timeout_sec,
        "cpu": req.cpu,
        "memory_mib": req.memory_mib,
        "tunnels": tunnels,
        "clone": clone_result,
    }


@web_app.get("/v1/sandboxes/{sandbox_id}", dependencies=[Depends(require_bearer_auth)])
async def inspect_sandbox(sandbox_id: str) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)
    exit_code = sb.poll()
    return {
        "sandbox_id": sandbox_id,
        "status": "running" if exit_code is None else "terminated",
        "exit_code": exit_code,
        "tunnels": _collect_tunnels(sb, timeout=3) if exit_code is None else {},
    }


@web_app.delete("/v1/sandboxes/{sandbox_id}", dependencies=[Depends(require_bearer_auth)])
async def terminate_sandbox(sandbox_id: str) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)
    sb.terminate()
    return {"sandbox_id": sandbox_id, "terminated": True}


@web_app.post("/v1/sandboxes/{sandbox_id}/exec", dependencies=[Depends(require_bearer_auth)])
async def exec_command(sandbox_id: str, req: ExecRequest) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)
    target_cwd = resolve_workspace_path(req.cwd)
    extra_env = sanitize_sandbox_env(req.env) if req.env else {}

    started = time.monotonic()
    timed_out = False
    try:
        # Build explicit env prefix via `env` command so per-call env never leaks globally
        env_args = [f"{k}={v}" for k, v in extra_env.items()]
        shell_cmd = f"cd {shlex.quote(target_cwd)} && {req.command}"
        exec_argv = ["env", *env_args, "bash", "-lc", shell_cmd] if env_args else ["bash", "-lc", shell_cmd]
        proc = sb.exec(*exec_argv, timeout=req.timeout_sec)
        raw_stdout = proc.stdout.read()
        raw_stderr = proc.stderr.read()
        exit_code = proc.wait()
    except TimeoutError:
        timed_out = True
        raw_stdout = ""
        raw_stderr = f"Command exceeded timeout of {req.timeout_sec}s."
        exit_code = 124
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Command execution error: {exc}") from exc

    duration_ms = int((time.monotonic() - started) * 1000)
    stdout, stdout_truncated = _truncate_text(raw_stdout)
    stderr, stderr_truncated = _truncate_text(raw_stderr)

    return {
        "sandbox_id": sandbox_id,
        "exit_code": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "stdout_truncated": stdout_truncated,
        "stderr_truncated": stderr_truncated,
        "timed_out": timed_out,
        "duration_ms": duration_ms,
    }


@web_app.post("/v1/sandboxes/{sandbox_id}/files/read", dependencies=[Depends(require_bearer_auth)])
async def read_file(sandbox_id: str, req: ReadFileRequest) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)
    target_path = resolve_workspace_path(req.path)

    try:
        with sb.open(target_path, "rb") as fh:
            data = fh.read(MAX_FILE_BYTES + 1)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=f"File not found: {target_path}") from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to read file: {exc}") from exc

    if len(data) > MAX_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"File exceeds {MAX_FILE_BYTES} byte read limit.",
        )

    if req.encoding == "base64":
        content = base64.b64encode(data).decode("ascii")
    else:
        content = data.decode("utf-8", errors="replace")

    return {
        "path": target_path,
        "encoding": req.encoding,
        "size_bytes": len(data),
        "content": content,
    }


@web_app.post("/v1/sandboxes/{sandbox_id}/files/write", dependencies=[Depends(require_bearer_auth)])
async def write_file(sandbox_id: str, req: WriteFileRequest) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)
    target_path = resolve_workspace_path(req.path)

    if req.encoding == "base64":
        try:
            payload = base64.b64decode(req.content, validate=True)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid base64 payload: {exc}") from exc
    else:
        payload = req.content.encode("utf-8")

    if len(payload) > MAX_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"File exceeds {MAX_FILE_BYTES} byte write limit.",
        )

    parent_dir = posixpath.dirname(target_path)
    mkdir_proc = sb.exec("mkdir", "-p", parent_dir, timeout=15)
    mkdir_proc.wait()

    try:
        with sb.open(target_path, "wb") as fh:
            fh.write(payload)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to write file: {exc}") from exc

    return {
        "path": target_path,
        "size_bytes": len(payload),
        "written": True,
    }


@web_app.post("/v1/sandboxes/{sandbox_id}/files/list", dependencies=[Depends(require_bearer_auth)])
async def list_files(sandbox_id: str, req: ListFilesRequest) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)
    target_dir = resolve_workspace_path(req.path)

    prune_clause = (
        ""
        if req.include_hidden
        else r"\( -name .git -o -name node_modules -o -name .venv \) -prune -o"
    )
    cmd = (
        f"find {shlex.quote(target_dir)} -maxdepth {req.max_depth} "
        f"{prune_clause} -printf '%y\\t%s\\t%p\\n' | head -n 1000"
    )
    proc = sb.exec("bash", "-lc", cmd, timeout=20)
    stdout = proc.stdout.read()
    stderr = proc.stderr.read()
    exit_code = proc.wait()
    if exit_code != 0 and not stdout:
        raise HTTPException(status_code=400, detail=f"Failed to list directory: {stderr.strip()}")

    entries: list[dict[str, Any]] = []
    for line in stdout.splitlines():
        parts = line.split("\t", 2)
        if len(parts) != 3:
            continue
        entry_type, size_str, full_path = parts
        if full_path == target_dir:
            continue
        entries.append(
            {
                "path": full_path,
                "type": "directory" if entry_type == "d" else "file",
                "size_bytes": int(size_str) if size_str.isdigit() else 0,
            }
        )

    return {"root": target_dir, "count": len(entries), "entries": entries}


@web_app.post("/v1/sandboxes/{sandbox_id}/git", dependencies=[Depends(require_bearer_auth)])
async def git_operation(sandbox_id: str, req: GitOpRequest) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)

    argv: list[str]
    if req.operation == "status":
        argv = ["git", "-C", WORKSPACE_ROOT, "status", "--porcelain=v1", "-b"]
    elif req.operation == "diff":
        argv = ["git", "-C", WORKSPACE_ROOT, "diff", "--no-color"]
    elif req.operation == "log":
        argv = [
            "git",
            "-C",
            WORKSPACE_ROOT,
            "log",
            f"-n{req.limit}",
            "--pretty=format:%H%x09%an%x09%aI%x09%s",
        ]
    elif req.operation == "branch":
        argv = ["git", "-C", WORKSPACE_ROOT, "branch", "--list", "--all"]
    elif req.operation == "checkout":
        if not req.ref:
            raise HTTPException(status_code=400, detail="`ref` is required for checkout.")
        argv = ["git", "-C", WORKSPACE_ROOT, "checkout", req.ref]
    elif req.operation == "commit":
        if not req.message:
            raise HTTPException(status_code=400, detail="`message` is required for commit.")
        add_proc = sb.exec("git", "-C", WORKSPACE_ROOT, "add", "-A", timeout=30)
        add_proc.wait()
        argv = [
            "git",
            "-C",
            WORKSPACE_ROOT,
            "-c",
            f"user.name={req.author_name}",
            "-c",
            f"user.email={req.author_email}",
            "commit",
            "-m",
            req.message,
        ]
    elif req.operation == "clone":
        if not req.repo_url:
            raise HTTPException(status_code=400, detail="`repo_url` is required for clone.")
        argv = ["git", "clone", "--depth", "1"]
        if req.ref:
            argv.extend(["--branch", req.ref])
        argv.extend([req.repo_url, WORKSPACE_ROOT])
    elif req.operation == "pull":
        argv = ["git", "-C", WORKSPACE_ROOT, "pull", "--ff-only", req.remote]
        if req.ref:
            argv.append(req.ref)
    elif req.operation == "push":
        argv = ["git", "-C", WORKSPACE_ROOT, "push", req.remote]
        if req.ref:
            argv.append(req.ref)
    else:
        raise HTTPException(status_code=400, detail=f"Unsupported git op: {req.operation}")

    proc = sb.exec(*argv, timeout=90)
    stdout, stdout_truncated = _truncate_text(proc.stdout.read())
    stderr, stderr_truncated = _truncate_text(proc.stderr.read())
    exit_code = proc.wait()

    return {
        "operation": req.operation,
        "exit_code": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "stdout_truncated": stdout_truncated,
        "stderr_truncated": stderr_truncated,
    }


@web_app.post("/v1/sandboxes/{sandbox_id}/snapshot", dependencies=[Depends(require_bearer_auth)])
async def export_snapshot(sandbox_id: str, req: SnapshotRequest) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)
    target_dir = resolve_workspace_path(req.subpath)

    excludes = ["--exclude=node_modules", "--exclude=.venv", "--exclude=__pycache__"]
    if not req.include_git:
        excludes.append("--exclude=.git")

    snapshot_file = "/tmp/helios-snapshot.tar.gz"
    tar_argv = ["tar", "-czf", snapshot_file, *excludes, "-C", target_dir, "."]
    proc = sb.exec(*tar_argv, timeout=60)
    stderr = proc.stderr.read()
    exit_code = proc.wait()
    if exit_code != 0:
        raise HTTPException(status_code=500, detail=f"Snapshot archive failed: {stderr.strip()}")

    try:
        with sb.open(snapshot_file, "rb") as fh:
            archive_bytes = fh.read(MAX_SNAPSHOT_BYTES + 1)
    finally:
        cleanup = sb.exec("rm", "-f", snapshot_file, timeout=10)
        cleanup.wait()

    if len(archive_bytes) > MAX_SNAPSHOT_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"Workspace snapshot exceeds {MAX_SNAPSHOT_BYTES} byte cap.",
        )

    return {
        "sandbox_id": sandbox_id,
        "root": target_dir,
        "format": "tar.gz",
        "size_bytes": len(archive_bytes),
        "archive_base64": base64.b64encode(archive_bytes).decode("ascii"),
    }


@web_app.get("/v1/sandboxes/{sandbox_id}/tunnels", dependencies=[Depends(require_bearer_auth)])
async def get_tunnels(sandbox_id: str) -> dict[str, Any]:
    sb = _get_sandbox(sandbox_id)
    return {
        "sandbox_id": sandbox_id,
        "tunnels": _collect_tunnels(sb, timeout=10),
    }


@app.function(
    image=gateway_image,
    secrets=[gateway_secret],
    cpu=0.25,
    memory=256,
    scaledown_window=60,
    timeout=360,
)
@modal.asgi_app()
def fastapi_app() -> FastAPI:
    return web_app
