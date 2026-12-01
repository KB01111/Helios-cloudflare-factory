export type CommandDecision = 'allow' | 'requires_approval' | 'block';
export type CommandRiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface CommandPatternRule {
	readonly id: string;
	readonly pattern: RegExp;
	readonly reason: string;
	readonly riskLevel: CommandRiskLevel;
}

export interface CommandValidatorOptions {
	readonly allowlistCommands?: ReadonlyArray<string>;
	readonly enforceAllowlist?: boolean;
	readonly extraBlockedRules?: ReadonlyArray<CommandPatternRule>;
	readonly extraApprovalRules?: ReadonlyArray<CommandPatternRule>;
}

export interface CommandValidationResult {
	readonly decision: CommandDecision;
	readonly allowed: boolean;
	readonly requiresApproval: boolean;
	readonly riskLevel: CommandRiskLevel;
	readonly reasons: string[];
	readonly matchedRules: string[];
	readonly normalizedCommand: string;
}

export const DEFAULT_SAFE_COMMAND_ALLOWLIST: ReadonlyArray<string> = [
	'bun',
	'bunx',
	'npm',
	'npx',
	'pnpm',
	'yarn',
	'node',
	'tsx',
	'tsc',
	'vitest',
	'jest',
	'eslint',
	'prettier',
	'biome',
	'python',
	'python3',
	'pytest',
	'uv',
	'pip',
	'ruff',
	'mypy',
	'cargo',
	'rustc',
	'go',
	'dotnet',
	'swift',
	'xcodegen',
	'tuist',
	'git',
	'gh',
	'wrangler',
	'ls',
	'pwd',
	'cat',
	'head',
	'tail',
	'wc',
	'grep',
	'rg',
	'find',
	'mkdir',
	'cp',
	'mv',
	'touch',
	'echo',
	'printf',
	'which',
	'sort',
	'uniq',
	'cut',
	'tr',
	'diff',
	'jq',
	'true',
	'false',
];

const BLOCKED_COMMAND_RULES: ReadonlyArray<CommandPatternRule> = [
	{
		id: 'destructive_rm_root',
		pattern:
			/\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(?:--no-preserve-root\b|\/\s*$|\/\*|\/\s+[;&|]|~\/?\s*$|\$HOME\/?\s*$)/i,
		reason: 'Destructive recursive deletion of root or home filesystem is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'destructive_rm_no_preserve_root',
		pattern: /\brm\b[^;&|\n]*--no-preserve-root\b/i,
		reason: 'rm --no-preserve-root is strictly forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'disk_format_or_raw_write',
		pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted)\b|\bdd\b[^;&|\n]*\bof=\/dev\/[a-z0-9]+/i,
		reason: 'Direct disk formatting or raw block device writes are forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'curl_or_wget_pipe_shell',
		pattern:
			/\b(?:curl|wget|fetch)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|c|fi)?sh\b/i,
		reason: 'Piping remote downloads directly into a shell interpreter is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'shell_process_substitution_remote',
		pattern: /\b(?:ba|z|da)?sh\s+<\(\s*(?:curl|wget)\b/i,
		reason: 'Executing remote scripts via process substitution is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'reverse_shell_dev_tcp',
		pattern: /\/dev\/(?:tcp|udp)\/[^\s;&|]+/i,
		reason: 'Network socket redirection via /dev/tcp or /dev/udp (reverse shell) is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'reverse_shell_netcat_socat',
		pattern:
			/\b(?:nc|ncat|netcat)\b[^;&|\n]*(?:\s-[a-zA-Z]*e\b|\s--exec\b|\s-c\b)|\bsocat\b[^;&|\n]*\bexec:/i,
		reason: 'Reverse shell invocation via netcat/socat is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'reverse_shell_interpreter',
		pattern:
			/\b(?:python3?|perl|ruby|php)\b[^;&|\n]*(?:socket\.socket|IO::Socket|TCPSocket|fsockopen)[^;&|\n]*(?:subprocess|exec|pty\.spawn|\/bin\/(?:ba)?sh)/i,
		reason: 'Scripting interpreter reverse shell pattern detected.',
		riskLevel: 'critical',
	},
	{
		id: 'fork_bomb',
		pattern:
			/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:|([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}\s*;\s*\1/,
		reason: 'Shell fork bomb detected.',
		riskLevel: 'critical',
	},
	{
		id: 'chmod_777_root',
		pattern: /\bchmod\b[^;&|\n]*\b0?777\b[^;&|\n]*\s+\/(?:\s|$|[;&|*]|\b(?:etc|usr|bin|var|lib)\b)/i,
		reason: 'Setting world-writable 777 permissions on root or system directories is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'env_secret_exfiltration_pipe',
		pattern:
			/\b(?:env|printenv|set|cat\s+[^|\n]*\.env[^\s|]*|cat\s+\/etc\/shadow|cat\s+~\/\.ssh\/id_[a-z0-9_]+)\b[^|\n]*\|\s*(?:curl|wget|nc|ncat|netcat|base64\s*\|\s*curl)\b/i,
		reason: 'Exfiltrating environment variables, .env files, or SSH keys over the network is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'secret_var_network_exfiltration',
		pattern:
			/\b(?:curl|wget|nc|ncat|netcat)\b[^;&|\n]*(?:\$\{?(?:GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY|GROQ_API_KEY|OPENROUTER_API_KEY|GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|MODAL_TOKEN_SECRET|AWS_SECRET_ACCESS_KEY|HELIOS_MODAL_GATEWAY_SECRET|JWT_SECRET|SECRETS_ENCRYPTION_KEY)\}?\b|\$\(\s*(?:env|printenv)\s*\))/i,
		reason: 'Sending secret environment variables to external network endpoints is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'sensitive_system_file_read',
		pattern: /\b(?:cat|head|tail|less|more|cp|scp)\b[^;&|\n]*(?:\/etc\/shadow|~\/\.ssh\/id_rsa|\/root\/\.ssh\/)/i,
		reason: 'Reading system password shadows or private SSH keys is forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'git_force_push_protected_branch',
		pattern:
			/\bgit\s+push\b[^;&|\n]*(?:(?:--force|-f|--force-with-lease)\b[^;&|\n]*\b(?:main|master|production|prod)\b|\b(?:origin|upstream)\s+\+(?:main|master|production|prod)\b)/i,
		reason: 'Force-pushing to protected main/master/production branches is strictly forbidden.',
		riskLevel: 'critical',
	},
	{
		id: 'privilege_escalation_or_shutdown',
		pattern: /\b(?:sudo\s+su|su\s+-|shutdown|reboot|poweroff|halt|insmod|rmmod|iptables)\b/i,
		reason: 'Privilege escalation and host lifecycle commands are forbidden.',
		riskLevel: 'critical',
	},
];

const APPROVAL_COMMAND_RULES: ReadonlyArray<CommandPatternRule> = [
	{
		id: 'git_destructive_history',
		pattern:
			/\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f|branch\s+-D|push\s+(?:--force|-f|--force-with-lease))\b/i,
		reason: 'Destructive Git history or force-push operation requires explicit user approval.',
		riskLevel: 'high',
	},
	{
		id: 'git_remote_push',
		pattern: /\bgit\s+push\b/i,
		reason: 'Pushing commits to a remote Git repository requires user approval.',
		riskLevel: 'medium',
	},
	{
		id: 'deployment_command',
		pattern:
			/\b(?:wrangler\s+(?:deploy|pages\s+deploy)|modal\s+deploy|(?:bun|npm|pnpm|yarn)\s+run\s+deploy(?::[a-z0-9_-]+)?|gh\s+release\s+create)\b/i,
		reason: 'Deploying artifacts or creating releases requires explicit user approval.',
		riskLevel: 'high',
	},
	{
		id: 'remote_database_or_ddl',
		pattern:
			/\bwrangler\s+d1\s+execute\b[^;&|\n]*--remote\b|\b(?:DROP\s+TABLE|DROP\s+DATABASE|TRUNCATE\s+TABLE)\b/i,
		reason: 'Remote database execution or destructive DDL requires explicit user approval.',
		riskLevel: 'high',
	},
	{
		id: 'secret_management_mutation',
		pattern: /\b(?:wrangler\s+secret\s+(?:put|delete|bulk)|gh\s+secret\s+(?:set|remove|delete))\b/i,
		reason: 'Modifying remote secret stores requires explicit user approval.',
		riskLevel: 'high',
	},
	{
		id: 'package_publish',
		pattern: /\b(?:npm|bun|pnpm|yarn|cargo)\s+publish\b|\btwine\s+upload\b/i,
		reason: 'Publishing packages to external registries requires explicit user approval.',
		riskLevel: 'high',
	},
	{
		id: 'recursive_delete_workspace',
		pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/i,
		reason: 'Recursive force deletion inside the workspace requires explicit user approval.',
		riskLevel: 'high',
	},
	{
		id: 'recursive_permission_change',
		pattern: /\b(?:chmod|chown)\s+-[a-zA-Z]*R\b/i,
		reason: 'Recursive permission/ownership changes require approval.',
		riskLevel: 'medium',
	},
];

function extractSegmentExecutables(command: string): string[] {
	// Split on shell control operators while keeping simple segments
	const segments = command
		.split(/&&|\|\||;|\||\n/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);

	const executables: string[] = [];
	for (const segment of segments) {
		const tokens = segment.split(/\s+/);
		let index = 0;
		// Skip leading KEY=VALUE env assignments
		while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
			index += 1;
		}
		if (index < tokens.length) {
			const rawExec = tokens[index].replace(/^['"]|['"]$/g, '');
			const baseExec = rawExec.includes('/')
				? rawExec.slice(rawExec.lastIndexOf('/') + 1)
				: rawExec;
			if (baseExec.length > 0) {
				executables.push(baseExec);
			}
		}
	}
	return executables;
}

export class CommandValidator {
	private readonly allowlist: ReadonlySet<string>;
	private readonly enforceAllowlist: boolean;
	private readonly blockedRules: ReadonlyArray<CommandPatternRule>;
	private readonly approvalRules: ReadonlyArray<CommandPatternRule>;

	constructor(options?: CommandValidatorOptions) {
		this.allowlist = new Set(
			options?.allowlistCommands ?? DEFAULT_SAFE_COMMAND_ALLOWLIST,
		);
		this.enforceAllowlist = options?.enforceAllowlist ?? false;
		this.blockedRules = [
			...BLOCKED_COMMAND_RULES,
			...(options?.extraBlockedRules ?? []),
		];
		this.approvalRules = [
			...APPROVAL_COMMAND_RULES,
			...(options?.extraApprovalRules ?? []),
		];
	}

	public validate(rawCommand: string): CommandValidationResult {
		const normalizedCommand = typeof rawCommand === 'string' ? rawCommand.trim() : '';
		if (normalizedCommand.length === 0) {
			return {
				decision: 'block',
				allowed: false,
				requiresApproval: false,
				riskLevel: 'medium',
				reasons: ['Command must be a non-empty string.'],
				matchedRules: ['empty_command'],
				normalizedCommand,
			};
		}

		if (normalizedCommand.includes('\0')) {
			return {
				decision: 'block',
				allowed: false,
				requiresApproval: false,
				riskLevel: 'critical',
				reasons: ['Command contains null bytes.'],
				matchedRules: ['null_byte_command'],
				normalizedCommand,
			};
		}

		const blockedReasons: string[] = [];
		const blockedRuleIds: string[] = [];
		for (const rule of this.blockedRules) {
			if (rule.pattern.test(normalizedCommand)) {
				blockedReasons.push(rule.reason);
				blockedRuleIds.push(rule.id);
			}
		}

		if (blockedRuleIds.length > 0) {
			return {
				decision: 'block',
				allowed: false,
				requiresApproval: false,
				riskLevel: 'critical',
				reasons: blockedReasons,
				matchedRules: blockedRuleIds,
				normalizedCommand,
			};
		}

		const approvalReasons: string[] = [];
		const approvalRuleIds: string[] = [];
		let highestRisk: CommandRiskLevel = 'low';

		for (const rule of this.approvalRules) {
			if (rule.pattern.test(normalizedCommand)) {
				approvalReasons.push(rule.reason);
				approvalRuleIds.push(rule.id);
				if (rule.riskLevel === 'high' || highestRisk === 'low') {
					highestRisk = rule.riskLevel;
				}
			}
		}

		if (this.enforceAllowlist) {
			const executables = extractSegmentExecutables(normalizedCommand);
			const unapproved = executables.filter((exec) => !this.allowlist.has(exec));
			if (unapproved.length > 0) {
				approvalReasons.push(
					`Command executable(s) not in safe allowlist: ${unapproved.join(', ')}.`,
				);
				approvalRuleIds.push('not_in_allowlist');
				if (highestRisk === 'low') {
					highestRisk = 'medium';
				}
			}
		}

		if (approvalRuleIds.length > 0) {
			return {
				decision: 'requires_approval',
				allowed: false,
				requiresApproval: true,
				riskLevel: highestRisk,
				reasons: approvalReasons,
				matchedRules: approvalRuleIds,
				normalizedCommand,
			};
		}

		return {
			decision: 'allow',
			allowed: true,
			requiresApproval: false,
			riskLevel: 'low',
			reasons: [],
			matchedRules: [],
			normalizedCommand,
		};
	}
}
