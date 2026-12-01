export type SsrfErrorCode =
	| 'INVALID_URL'
	| 'DISALLOWED_PROTOCOL'
	| 'CREDENTIALS_IN_URL'
	| 'METADATA_ENDPOINT'
	| 'LOCALHOST_BLOCKED'
	| 'PRIVATE_IPV4'
	| 'PRIVATE_IPV6'
	| 'OBFUSCATED_IP'
	| 'DOMAIN_BLOCKED'
	| 'DOMAIN_NOT_ALLOWLISTED'
	| 'PORT_BLOCKED';

export interface SsrfGuardOptions {
	/**
	 * Explicitly permit local development HTTP requests to http://127.0.0.1 ONLY.
	 * Defaults to false.
	 */
	readonly allowLocalDevHttp?: boolean;
	/**
	 * Optional per-project egress domain allowlist.
	 * Supports exact domains ("docs.mcp.cloudflare.com") and wildcard subdomains ("*.cloudflare.com").
	 */
	readonly allowedDomains?: ReadonlyArray<string>;
	/**
	 * Optional explicitly blocked domains.
	 */
	readonly blockedDomains?: ReadonlyArray<string>;
	/**
	 * Optional list of permitted ports. Defaults to allowing standard HTTPS (443) or local dev ports when allowLocalDevHttp is enabled.
	 */
	readonly allowedPorts?: ReadonlyArray<number>;
}

export interface SsrfValidationResult {
	readonly allowed: boolean;
	readonly normalizedUrl?: string;
	readonly hostname?: string;
	readonly protocol?: string;
	readonly reason?: string;
	readonly code?: SsrfErrorCode;
}

export class SsrfGuardError extends Error {
	public readonly code: SsrfErrorCode;
	public readonly targetUrl: string;

	constructor(code: SsrfErrorCode, message: string, targetUrl: string) {
		super(message);
		this.name = 'SsrfGuardError';
		this.code = code;
		this.targetUrl = targetUrl;
	}
}

const CLOUD_METADATA_HOSTNAMES = new Set<string>([
	'169.254.169.254',
	'169.254.170.2',
	'100.100.100.200',
	'metadata.google.internal',
	'metadata.goog',
	'metadata.azure.internal',
	'metadata',
	'fd00:ec2::254',
]);

const LOCALHOST_HOSTNAMES = new Set<string>([
	'localhost',
	'localhost.localdomain',
	'ip6-localhost',
	'ip6-loopback',
	'0.0.0.0',
]);

function stripBrackets(hostname: string): string {
	if (hostname.startsWith('[') && hostname.endsWith(']')) {
		return hostname.slice(1, -1);
	}
	return hostname;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
	const parts = host.split('.');
	if (parts.length !== 4) {
		return null;
	}
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) {
			return null;
		}
		// Reject leading zeros (octal ambiguity)
		if (part.length > 1 && part.startsWith('0')) {
			return null;
		}
		const num = Number(part);
		if (!Number.isInteger(num) || num < 0 || num > 255) {
			return null;
		}
		octets.push(num);
	}
	return [octets[0], octets[1], octets[2], octets[3]];
}

function isObfuscatedNumericIp(host: string): boolean {
	// Single integer IP (e.g. 2130706433), hex IP (0x7f000001), or octal dotted IP (0177.0.0.1)
	if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
		return true;
	}
	const parts = host.split('.');
	if (parts.length >= 2 && parts.length <= 4) {
		const allNumericLike = parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p));
		if (allNumericLike) {
			// Either shorthand (< 4 octets) or hex/octal notation
			if (parts.length < 4) {
				return true;
			}
			if (parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))) {
				return true;
			}
		}
	}
	return false;
}

function isPrivateOrReservedIpv4(octets: readonly [number, number, number, number]): {
	blocked: boolean;
	isMetadata: boolean;
	range?: string;
} {
	const [a, b, c, d] = octets;

	// Cloud metadata IPv4 endpoints
	if (a === 169 && b === 254 && c === 169 && d === 254) {
		return { blocked: true, isMetadata: true, range: '169.254.169.254 (cloud metadata)' };
	}
	if (a === 169 && b === 254 && c === 170 && d === 2) {
		return { blocked: true, isMetadata: true, range: '169.254.170.2 (ECS metadata)' };
	}
	if (a === 100 && b === 100 && c === 100 && d === 200) {
		return { blocked: true, isMetadata: true, range: '100.100.100.200 (cloud metadata)' };
	}

	// 0.0.0.0/8
	if (a === 0) {
		return { blocked: true, isMetadata: false, range: '0.0.0.0/8' };
	}
	// 10.0.0.0/8
	if (a === 10) {
		return { blocked: true, isMetadata: false, range: '10.0.0.0/8' };
	}
	// 100.64.0.0/10 (Carrier-Grade NAT)
	if (a === 100 && b >= 64 && b <= 127) {
		return { blocked: true, isMetadata: false, range: '100.64.0.0/10' };
	}
	// 127.0.0.0/8 (Loopback)
	if (a === 127) {
		return { blocked: true, isMetadata: false, range: '127.0.0.0/8' };
	}
	// 169.254.0.0/16 (Link-local)
	if (a === 169 && b === 254) {
		return { blocked: true, isMetadata: false, range: '169.254.0.0/16' };
	}
	// 172.16.0.0/12
	if (a === 172 && b >= 16 && b <= 31) {
		return { blocked: true, isMetadata: false, range: '172.16.0.0/12' };
	}
	// 192.168.0.0/16
	if (a === 192 && b === 168) {
		return { blocked: true, isMetadata: false, range: '192.168.0.0/16' };
	}
	// 192.0.0.0/24 (IETF protocol assignments)
	if (a === 192 && b === 0 && c === 0) {
		return { blocked: true, isMetadata: false, range: '192.0.0.0/24' };
	}
	// 198.18.0.0/15 (Benchmarking)
	if (a === 198 && (b === 18 || b === 19)) {
		return { blocked: true, isMetadata: false, range: '198.18.0.0/15' };
	}
	// 224.0.0.0/4 (Multicast) & 240.0.0.0/4 (Reserved / Broadcast)
	if (a >= 224) {
		return { blocked: true, isMetadata: false, range: '224.0.0.0/3' };
	}

	return { blocked: false, isMetadata: false };
}

function parseIpv6Hextets(raw: string): number[] | null {
	const cleaned = stripBrackets(raw).toLowerCase();
	// Strip zone index if present (e.g. fe80::1%eth0)
	const zoneSplit = cleaned.split('%')[0];
	if (!zoneSplit.includes(':')) {
		return null;
	}

	// Expand IPv4-embedded suffix (e.g. ::ffff:127.0.0.1)
	let normalized = zoneSplit;
	const lastColon = normalized.lastIndexOf(':');
	const tail = normalized.slice(lastColon + 1);
	if (tail.includes('.')) {
		const ipv4 = parseIpv4Octets(tail);
		if (!ipv4) {
			return null;
		}
		const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
	}

	const doubleColonParts = normalized.split('::');
	if (doubleColonParts.length > 2) {
		return null;
	}

	const left = doubleColonParts[0]
		? doubleColonParts[0].split(':').filter((p) => p.length > 0)
		: [];
	const right =
		doubleColonParts.length === 2 && doubleColonParts[1]
			? doubleColonParts[1].split(':').filter((p) => p.length > 0)
			: [];

	let groups: string[];
	if (doubleColonParts.length === 2) {
		const missing = 8 - (left.length + right.length);
		if (missing < 0) {
			return null;
		}
		groups = [...left, ...Array<string>(missing).fill('0'), ...right];
	} else {
		if (left.length !== 8) {
			return null;
		}
		groups = left;
	}

	const hextets: number[] = [];
	for (const group of groups) {
		if (!/^[0-9a-f]{1,4}$/.test(group)) {
			return null;
		}
		hextets.push(Number.parseInt(group, 16));
	}
	return hextets;
}

function isPrivateOrReservedIpv6(hextets: readonly number[]): {
	blocked: boolean;
	isMetadata: boolean;
	range?: string;
} {
	const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;

	// AWS IPv6 IMDS: fd00:ec2::254
	if (
		h0 === 0xfd00 &&
		h1 === 0x0ec2 &&
		h2 === 0 &&
		h3 === 0 &&
		h4 === 0 &&
		h5 === 0 &&
		h6 === 0 &&
		h7 === 0x0254
	) {
		return { blocked: true, isMetadata: true, range: 'fd00:ec2::254 (AWS IPv6 metadata)' };
	}

	// Unspecified ::/128
	if (hextets.every((h) => h === 0)) {
		return { blocked: true, isMetadata: false, range: '::/128' };
	}

	// Loopback ::1/128
	if (
		h0 === 0 &&
		h1 === 0 &&
		h2 === 0 &&
		h3 === 0 &&
		h4 === 0 &&
		h5 === 0 &&
		h6 === 0 &&
		h7 === 1
	) {
		return { blocked: true, isMetadata: false, range: '::1/128' };
	}

	// IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
	const isIpv4Mapped =
		h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff;
	const isNat64 =
		h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
	if (isIpv4Mapped || isNat64) {
		const embeddedIpv4: [number, number, number, number] = [
			(h6 >> 8) & 0xff,
			h6 & 0xff,
			(h7 >> 8) & 0xff,
			h7 & 0xff,
		];
		const v4Check = isPrivateOrReservedIpv4(embeddedIpv4);
		if (v4Check.blocked) {
			return {
				blocked: true,
				isMetadata: v4Check.isMetadata,
				range: `IPv6-mapped ${v4Check.range ?? 'private IPv4'}`,
			};
		}
	}

	// Unique Local Address fc00::/7 (0xfc00 - 0xfdff)
	if ((h0 & 0xfe00) === 0xfc00) {
		return { blocked: true, isMetadata: false, range: 'fc00::/7' };
	}

	// Link-local fe80::/10 (0xfe80 - 0xfebf)
	if ((h0 & 0xffc0) === 0xfe80) {
		return { blocked: true, isMetadata: false, range: 'fe80::/10' };
	}

	// Site-local deprecated fec0::/10
	if ((h0 & 0xffc0) === 0xfec0) {
		return { blocked: true, isMetadata: false, range: 'fec0::/10' };
	}

	// Multicast ff00::/8
	if ((h0 & 0xff00) === 0xff00) {
		return { blocked: true, isMetadata: false, range: 'ff00::/8' };
	}

	return { blocked: false, isMetadata: false };
}

function matchesDomainPattern(hostname: string, pattern: string): boolean {
	const normalizedHost = hostname.toLowerCase().replace(/\.$/, '');
	const normalizedPattern = pattern.trim().toLowerCase().replace(/\.$/, '');
	if (normalizedPattern.length === 0) {
		return false;
	}
	if (normalizedPattern.startsWith('*.')) {
		const baseDomain = normalizedPattern.slice(2);
		return (
			normalizedHost.length > baseDomain.length + 1 &&
			normalizedHost.endsWith(`.${baseDomain}`)
		);
	}
	return normalizedHost === normalizedPattern;
}

export class SsrfGuard {
	private readonly allowLocalDevHttp: boolean;
	private readonly allowedDomains: ReadonlyArray<string>;
	private readonly blockedDomains: ReadonlyArray<string>;
	private readonly allowedPorts?: ReadonlySet<number>;

	constructor(options?: SsrfGuardOptions) {
		this.allowLocalDevHttp = options?.allowLocalDevHttp ?? false;
		this.allowedDomains = options?.allowedDomains ?? [];
		this.blockedDomains = options?.blockedDomains ?? [];
		this.allowedPorts = options?.allowedPorts
			? new Set(options.allowedPorts)
			: undefined;
	}

	public validate(rawUrl: string): SsrfValidationResult {
		if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
			return {
				allowed: false,
				code: 'INVALID_URL',
				reason: 'URL must be a non-empty string.',
			};
		}

		// Reject obfuscated IP literals before WHATWG URL normalizes them to dotted decimal
		const rawHostMatch = rawUrl.trim().match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/);
		if (rawHostMatch) {
			const rawAuthority = rawHostMatch[1];
			const hostPort = rawAuthority.includes('@')
				? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1)
				: rawAuthority;
			const rawHost = hostPort.startsWith('[')
				? hostPort.slice(0, hostPort.indexOf(']') + 1)
				: hostPort.split(':')[0];
			if (!rawHost.startsWith('[') && isObfuscatedNumericIp(rawHost)) {
				return {
					allowed: false,
					code: 'OBFUSCATED_IP',
					reason: `Obfuscated numeric IP host "${rawHost}" is forbidden.`,
				};
			}
		}

		let parsed: URL;
		try {
			parsed = new URL(rawUrl.trim());
		} catch {
			return {
				allowed: false,
				code: 'INVALID_URL',
				reason: 'Malformed URL.',
			};
		}

		if (parsed.username.length > 0 || parsed.password.length > 0) {
			return {
				allowed: false,
				code: 'CREDENTIALS_IN_URL',
				reason: 'Embedded URL credentials are forbidden.',
			};
		}

		const protocol = parsed.protocol.toLowerCase();
		const hostname = stripBrackets(parsed.hostname.toLowerCase()).replace(/\.$/, '');
		const isExplicitLocalDevLoopback =
			this.allowLocalDevHttp && protocol === 'http:' && hostname === '127.0.0.1';

		if (protocol !== 'https:' && !isExplicitLocalDevLoopback) {
			return {
				allowed: false,
				code: 'DISALLOWED_PROTOCOL',
				protocol,
				hostname,
				reason:
					protocol === 'http:'
						? 'Plain HTTP is forbidden; HTTPS is required (or opt-in local dev http://127.0.0.1).'
						: `Protocol "${protocol}" is forbidden; only HTTPS is permitted.`,
			};
		}

		if (this.allowedPorts && parsed.port.length > 0) {
			const portNum = Number(parsed.port);
			if (!this.allowedPorts.has(portNum)) {
				return {
					allowed: false,
					code: 'PORT_BLOCKED',
					protocol,
					hostname,
					reason: `Port ${portNum} is not in the allowed ports list.`,
				};
			}
		}

		// Explicitly allowed local dev http://127.0.0.1 skips private IP check but still enforces blockedDomains
		if (!isExplicitLocalDevLoopback) {
			const hostCheck = this.validateHost(hostname, protocol);
			if (!hostCheck.allowed) {
				return hostCheck;
			}
		}

		if (this.blockedDomains.some((pattern) => matchesDomainPattern(hostname, pattern))) {
			return {
				allowed: false,
				code: 'DOMAIN_BLOCKED',
				protocol,
				hostname,
				reason: `Host "${hostname}" is explicitly blocked by egress policy.`,
			};
		}

		if (
			this.allowedDomains.length > 0 &&
			!isExplicitLocalDevLoopback &&
			!this.allowedDomains.some((pattern) => matchesDomainPattern(hostname, pattern))
		) {
			return {
				allowed: false,
				code: 'DOMAIN_NOT_ALLOWLISTED',
				protocol,
				hostname,
				reason: `Host "${hostname}" is not in the project egress domain allowlist.`,
			};
		}

		return {
			allowed: true,
			normalizedUrl: parsed.toString(),
			hostname,
			protocol,
		};
	}

	public validateResolvedIp(ip: string): SsrfValidationResult {
		return this.validateHost(stripBrackets(ip.trim().toLowerCase()), 'https:');
	}

	public assertSafeUrl(rawUrl: string): URL {
		const result = this.validate(rawUrl);
		if (!result.allowed || !result.normalizedUrl) {
			throw new SsrfGuardError(
				result.code ?? 'INVALID_URL',
				result.reason ?? 'URL blocked by SSRF guard.',
				rawUrl,
			);
		}
		return new URL(result.normalizedUrl);
	}

	private validateHost(hostname: string, protocol: string): SsrfValidationResult {
		if (hostname.length === 0) {
			return {
				allowed: false,
				code: 'INVALID_URL',
				protocol,
				reason: 'URL hostname is empty.',
			};
		}

		if (
			CLOUD_METADATA_HOSTNAMES.has(hostname) ||
			hostname.endsWith('.metadata.google.internal') ||
			hostname.endsWith('.internal')
		) {
			return {
				allowed: false,
				code: 'METADATA_ENDPOINT',
				protocol,
				hostname,
				reason: `Cloud metadata or internal host "${hostname}" is forbidden.`,
			};
		}

		if (LOCALHOST_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
			return {
				allowed: false,
				code: 'LOCALHOST_BLOCKED',
				protocol,
				hostname,
				reason: `Loopback/localhost host "${hostname}" is forbidden.`,
			};
		}

		const ipv4 = parseIpv4Octets(hostname);
		if (ipv4) {
			const check = isPrivateOrReservedIpv4(ipv4);
			if (check.blocked) {
				return {
					allowed: false,
					code: check.isMetadata ? 'METADATA_ENDPOINT' : 'PRIVATE_IPV4',
					protocol,
					hostname,
					reason: `IPv4 address "${hostname}" falls in blocked range ${check.range}.`,
				};
			}
			return { allowed: true, hostname, protocol };
		}

		const ipv6 = parseIpv6Hextets(hostname);
		if (ipv6) {
			const check = isPrivateOrReservedIpv6(ipv6);
			if (check.blocked) {
				return {
					allowed: false,
					code: check.isMetadata ? 'METADATA_ENDPOINT' : 'PRIVATE_IPV6',
					protocol,
					hostname,
					reason: `IPv6 address "${hostname}" falls in blocked range ${check.range}.`,
				};
			}
			return { allowed: true, hostname, protocol };
		}

		if (isObfuscatedNumericIp(hostname)) {
			return {
				allowed: false,
				code: 'OBFUSCATED_IP',
				protocol,
				hostname,
				reason: `Obfuscated IP literal "${hostname}" is forbidden.`,
			};
		}

		return { allowed: true, hostname, protocol };
	}
}
