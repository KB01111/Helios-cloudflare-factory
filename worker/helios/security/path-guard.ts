export type PathGuardErrorCode =
	| 'EMPTY_PATH'
	| 'NULL_BYTE'
	| 'CONTROL_CHAR'
	| 'UNC_PATH'
	| 'WINDOWS_DRIVE_ESCAPE'
	| 'PATH_TRAVERSAL'
	| 'GIT_HOOK_TAMPERING'
	| 'GIT_CONFIG_TAMPERING'
	| 'SENSITIVE_SYSTEM_PATH'
	| 'OUTSIDE_WORKSPACE_ROOT'
	| 'PATH_TOO_LONG';

export interface PathGuardOptions {
	readonly workspaceRoot?: string;
	readonly blockAllGitInternals?: boolean;
	readonly blockedRelativePrefixes?: ReadonlyArray<string>;
	readonly maxPathLength?: number;
}

export interface PathValidationResult {
	readonly allowed: boolean;
	readonly normalizedPath?: string;
	readonly relativePath?: string;
	readonly reason?: string;
	readonly code?: PathGuardErrorCode;
}

export class PathGuardError extends Error {
	public readonly code: PathGuardErrorCode;
	public readonly rawPath: string;

	constructor(code: PathGuardErrorCode, message: string, rawPath: string) {
		super(message);
		this.name = 'PathGuardError';
		this.code = code;
		this.rawPath = rawPath;
	}
}

const SENSITIVE_ABSOLUTE_PREFIXES: ReadonlyArray<string> = [
	'/etc/passwd',
	'/etc/shadow',
	'/etc/sudoers',
	'/etc/ssh',
	'/proc',
	'/sys',
	'/dev',
	'/root/.ssh',
	'/var/run/docker.sock',
];

function normalizePosixRoot(root: string): string {
	const replaced = root.trim().replace(/\\/g, '/');
	const segments = replaced.split('/').filter((s) => s.length > 0 && s !== '.');
	if (segments.some((s) => s === '..')) {
		throw new PathGuardError(
			'PATH_TRAVERSAL',
			'Workspace root must not contain traversal segments',
			root,
		);
	}
	return `/${segments.join('/')}`;
}

function hasControlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) {
			return true;
		}
	}
	return false;
}

function containsEncodedTraversal(raw: string): boolean {
	// Detect URL-encoded null bytes, dots, or slashes used to evade naive guards
	return /%00|%2e%2e|%2f|%5c/i.test(raw);
}

export class PathGuard {
	public readonly workspaceRoot: string;
	private readonly blockAllGitInternals: boolean;
	private readonly blockedRelativePrefixes: ReadonlyArray<string>;
	private readonly maxPathLength: number;

	constructor(options?: PathGuardOptions) {
		this.workspaceRoot = normalizePosixRoot(options?.workspaceRoot ?? '/workspace');
		this.blockAllGitInternals = options?.blockAllGitInternals ?? false;
		this.blockedRelativePrefixes = (options?.blockedRelativePrefixes ?? []).map((p) =>
			p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase(),
		);
		this.maxPathLength = options?.maxPathLength ?? 4096;
	}

	public validate(rawPath: string): PathValidationResult {
		if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
			return {
				allowed: false,
				code: 'EMPTY_PATH',
				reason: 'Path must be a non-empty string.',
			};
		}

		if (rawPath.length > this.maxPathLength) {
			return {
				allowed: false,
				code: 'PATH_TOO_LONG',
				reason: `Path exceeds maximum length of ${this.maxPathLength} characters.`,
			};
		}

		if (rawPath.includes('\0') || /%00/i.test(rawPath)) {
			return {
				allowed: false,
				code: 'NULL_BYTE',
				reason: 'Path contains a null byte.',
			};
		}

		if (hasControlCharacters(rawPath)) {
			return {
				allowed: false,
				code: 'CONTROL_CHAR',
				reason: 'Path contains disallowed ASCII control characters.',
			};
		}

		const trimmed = rawPath.trim();

		// Block Windows extended-length device/UNC paths (\\server\share, //server/share, \\?\C:\..., \\.\...)
		if (/^(\\\\|\/\/)/.test(trimmed)) {
			return {
				allowed: false,
				code: 'UNC_PATH',
				reason: 'UNC and device namespace paths are forbidden.',
			};
		}

		// Block Windows drive letters (C:\..., C:/..., C:foo, /C:/...)
		if (/^\/?[A-Za-z]:/.test(trimmed)) {
			return {
				allowed: false,
				code: 'WINDOWS_DRIVE_ESCAPE',
				reason: 'Windows drive-qualified paths are forbidden inside confined workspaces.',
			};
		}

		// Block home tilde expansion escaping workspace
		if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
			return {
				allowed: false,
				code: 'OUTSIDE_WORKSPACE_ROOT',
				reason: 'Home directory tilde paths are forbidden.',
			};
		}

		if (containsEncodedTraversal(trimmed)) {
			return {
				allowed: false,
				code: 'PATH_TRAVERSAL',
				reason: 'URL-encoded path traversal or separator sequences are forbidden.',
			};
		}

		const posixInput = trimmed.replace(/\\/g, '/');
		const rawSegments = posixInput.split('/');

		// Reject any explicit '..' segment regardless of whether it stays inside root
		if (rawSegments.some((segment) => segment === '..')) {
			return {
				allowed: false,
				code: 'PATH_TRAVERSAL',
				reason: 'Parent directory traversal ("..") is forbidden.',
			};
		}

		const isAbsolute = posixInput.startsWith('/');
		const cleanSegments = rawSegments.filter(
			(segment) => segment.length > 0 && segment !== '.',
		);

		let normalizedPath: string;
		if (isAbsolute) {
			normalizedPath = `/${cleanSegments.join('/')}`;
		} else if (cleanSegments.length === 0) {
			normalizedPath = this.workspaceRoot;
		} else {
			normalizedPath =
				this.workspaceRoot === '/'
					? `/${cleanSegments.join('/')}`
					: `${this.workspaceRoot}/${cleanSegments.join('/')}`;
		}

		// Check sensitive system paths before root confinement for clearer diagnostics
		const lowerNormalized = normalizedPath.toLowerCase();
		for (const sensitive of SENSITIVE_ABSOLUTE_PREFIXES) {
			if (
				lowerNormalized === sensitive ||
				lowerNormalized.startsWith(`${sensitive}/`)
			) {
				return {
					allowed: false,
					code: 'SENSITIVE_SYSTEM_PATH',
					reason: `Access to sensitive system path "${sensitive}" is forbidden.`,
				};
			}
		}

		// Enforce workspace root confinement
		if (!this.isWithinRoot(normalizedPath)) {
			return {
				allowed: false,
				code: 'OUTSIDE_WORKSPACE_ROOT',
				reason: `Resolved path "${normalizedPath}" escapes workspace root "${this.workspaceRoot}".`,
			};
		}

		const relativePath =
			normalizedPath === this.workspaceRoot
				? ''
				: normalizedPath.slice(
						this.workspaceRoot === '/' ? 1 : this.workspaceRoot.length + 1,
					);

		const gitCheck = this.checkGitTampering(relativePath);
		if (gitCheck) {
			return gitCheck;
		}

		const lowerRelative = relativePath.toLowerCase();
		for (const blockedPrefix of this.blockedRelativePrefixes) {
			if (
				blockedPrefix.length > 0 &&
				(lowerRelative === blockedPrefix ||
					lowerRelative.startsWith(`${blockedPrefix}/`))
			) {
				return {
					allowed: false,
					code: 'OUTSIDE_WORKSPACE_ROOT',
					reason: `Access to restricted workspace subpath "${blockedPrefix}" is forbidden.`,
				};
			}
		}

		return {
			allowed: true,
			normalizedPath,
			relativePath,
		};
	}

	public assertSafePath(rawPath: string): string {
		const result = this.validate(rawPath);
		if (!result.allowed || !result.normalizedPath) {
			throw new PathGuardError(
				result.code ?? 'OUTSIDE_WORKSPACE_ROOT',
				result.reason ?? 'Path failed security validation.',
				rawPath,
			);
		}
		return result.normalizedPath;
	}

	public isWithinRoot(normalizedAbsolutePath: string): boolean {
		if (this.workspaceRoot === '/') {
			return normalizedAbsolutePath.startsWith('/');
		}
		return (
			normalizedAbsolutePath === this.workspaceRoot ||
			normalizedAbsolutePath.startsWith(`${this.workspaceRoot}/`)
		);
	}

	private checkGitTampering(relativePath: string): PathValidationResult | null {
		if (relativePath.length === 0) {
			return null;
		}
		const lowerSegments = relativePath.toLowerCase().split('/');
		const gitIndex = lowerSegments.indexOf('.git');
		if (gitIndex === -1) {
			return null;
		}

		const afterGit = lowerSegments.slice(gitIndex + 1);
		if (this.blockAllGitInternals) {
			return {
				allowed: false,
				code: 'GIT_CONFIG_TAMPERING',
				reason: 'Modifying or accessing .git internal metadata is forbidden.',
			};
		}

		// Block .git/hooks/* and .git/modules/*/hooks/*
		if (afterGit[0] === 'hooks' || afterGit.includes('hooks')) {
			return {
				allowed: false,
				code: 'GIT_HOOK_TAMPERING',
				reason: 'Modifying or accessing .git/hooks is forbidden.',
			};
		}

		// Block .git/config, .git/HEAD, .git/info/attributes, .git/modules/*/config
		if (
			afterGit[0] === 'config' ||
			afterGit[0] === 'head' ||
			afterGit[afterGit.length - 1] === 'config'
		) {
			return {
				allowed: false,
				code: 'GIT_CONFIG_TAMPERING',
				reason: 'Modifying or accessing .git/config or .git/HEAD is forbidden.',
			};
		}

		return null;
	}
}
