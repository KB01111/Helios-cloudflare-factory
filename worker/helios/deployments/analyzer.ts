import {
	DEFAULT_FREE_ONLY_COST_POLICY,
	DeploymentCompatibilityReportSchema,
	type CostPolicyConfig,
	type DeploymentCompatibilityReport,
	type DeploymentTarget,
	type ProjectType,
} from 'shared/helios';

/**
 * Helios Project Compatibility Analyzer
 *
 * Detects all supported & extensible ProjectTypes (`static`, `react_vite`,
 * `cloudflare_worker`, `cloudflare_fullstack`, `node`, `python`, `nextjs`,
 * `rust`, `dotnet`, `tauri`, `electron`, `swift_ios`, `existing_github`) and
 * produces a strict zero-cost DeploymentCompatibilityReport.
 *
 * Honesty & Zero-Cost Invariants:
 * - Blocks arbitrary Node HTTP servers, persistent background processes, Python
 *   backends, Rust native binaries, .NET services, and native desktop/mobile
 *   apps from deploying to Cloudflare Workers.
 * - For Swift / iOS apps, recommends XcodeGen (`project.yml`) or Tuist
 *   (`Project.swift`) + GitHub Actions `macos-15` CI without touching fragile
 *   raw `.pbxproj` files, and highlights the 10x private macOS minute multiplier.
 * - Outputs `source_export_blocked` when no eligible free hosting target exists
 *   instead of silently selecting or upgrading to paid hosting.
 */

const PAID_WRANGLER_BINDING_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
	{ name: 'worker_loaders (Dynamic Workers)', pattern: /["']?worker_loaders["']?\s*[:=]/ },
	{ name: 'containers (Cloudflare Containers)', pattern: /["']?containers["']?\s*[:=]/ },
	{ name: 'artifacts (Cloudflare Artifacts)', pattern: /["']?artifacts["']?\s*[:=]/ },
	{ name: 'dispatch_namespaces (Workers for Platforms)', pattern: /["']?dispatch_namespaces["']?\s*[:=]/ },
	{ name: 'tail_consumers (Tail Workers)', pattern: /["']?tail_consumers["']?\s*[:=]/ },
	{ name: 'new_classes (Legacy KV Durable Objects)', pattern: /["']?new_classes["']?\s*[:=]/ },
];

export interface ProjectInspectionInput {
	files: string[];
	fileContents?: Record<string, string>;
	explicitProjectType?: ProjectType;
	requestedTarget?: DeploymentTarget;
	hasPersistentBackgroundProcess?: boolean;
	costPolicy?: CostPolicyConfig;
}

export interface ProjectTypeDetector {
	readonly id: string;
	readonly priority: number;
	detect(context: ProjectDetectionContext): ProjectType | null;
}

export interface ProjectDetectionContext {
	readonly normalizedFiles: readonly string[];
	readonly fileSet: ReadonlySet<string>;
	readonly packageJson: ParsedPackageJson | null;
	getFileContent(path: string): string | undefined;
}

interface ParsedPackageJson {
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	scripts?: Record<string, string>;
}

export interface ProjectAnalysisResult {
	projectType: ProjectType;
	report: DeploymentCompatibilityReport;
	detectedSignals: string[];
	ciRecommendations: string[];
	xcodeGenOrTuistRecommended: boolean;
}

function normalizePath(filePath: string): string {
	return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function parsePackageJson(raw: string | undefined): ParsedPackageJson | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return null;
		}
		return parsed as ParsedPackageJson;
	} catch {
		return null;
	}
}

function hasPkgDep(pkg: ParsedPackageJson | null, depName: string): boolean {
	if (!pkg) return false;
	return Boolean(pkg.dependencies?.[depName] || pkg.devDependencies?.[depName]);
}

function findWranglerConfig(files: readonly string[]): string | undefined {
	return (
		files.find((f) => f === 'wrangler.free.jsonc') ??
		files.find((f) => f === 'wrangler.jsonc') ??
		files.find((f) => f === 'wrangler.json') ??
		files.find((f) => f === 'wrangler.toml')
	);
}

function detectPaidWranglerBindings(content: string | undefined): string[] {
	if (!content) return [];
	const found: string[] = [];
	for (const entry of PAID_WRANGLER_BINDING_PATTERNS) {
		if (entry.pattern.test(content)) {
			found.push(entry.name);
		}
	}
	return found;
}

function isNextStaticExport(context: ProjectDetectionContext): boolean {
	const configFile = context.normalizedFiles.find((f) =>
		/^next\.config\.(js|mjs|cjs|ts)$/.test(f),
	);
	const content = configFile ? context.getFileContent(configFile) : undefined;
	if (!content) return false;
	return /output\s*:\s*['"]export['"]/.test(content);
}

function isRustWorkerCrate(context: ProjectDetectionContext): boolean {
	const cargo = context.getFileContent('Cargo.toml');
	if (!cargo) return false;
	return /\bworker\s*=/.test(cargo) && Boolean(findWranglerConfig(context.normalizedFiles));
}

function createBuiltInDetectors(): ProjectTypeDetector[] {
	return [
		{
			id: 'swift_ios',
			priority: 100,
			detect: (ctx) => {
				const hasXcodeGen = ctx.fileSet.has('project.yml') || ctx.fileSet.has('project.yaml');
				const hasTuist =
					ctx.fileSet.has('Project.swift') ||
					ctx.normalizedFiles.some((f) => f.startsWith('Tuist/'));
				const hasXcodeProj = ctx.normalizedFiles.some(
					(f) => f.includes('.xcodeproj/') || f.endsWith('.xcodeproj') || f.endsWith('.xcworkspace'),
				);
				const hasPackageSwift = ctx.fileSet.has('Package.swift');
				const hasSwiftFiles = ctx.normalizedFiles.some((f) => f.endsWith('.swift'));
				if (hasXcodeGen || hasTuist || hasXcodeProj || (hasPackageSwift && hasSwiftFiles)) {
					return 'swift_ios';
				}
				return null;
			},
		},
		{
			id: 'tauri',
			priority: 95,
			detect: (ctx) => {
				if (
					ctx.fileSet.has('src-tauri/tauri.conf.json') ||
					ctx.fileSet.has('src-tauri/Cargo.toml') ||
					hasPkgDep(ctx.packageJson, '@tauri-apps/api') ||
					hasPkgDep(ctx.packageJson, '@tauri-apps/cli')
				) {
					return 'tauri';
				}
				return null;
			},
		},
		{
			id: 'electron',
			priority: 90,
			detect: (ctx) => {
				if (
					hasPkgDep(ctx.packageJson, 'electron') ||
					hasPkgDep(ctx.packageJson, 'electron-builder') ||
					hasPkgDep(ctx.packageJson, '@electron-forge/cli')
				) {
					return 'electron';
				}
				return null;
			},
		},
		{
			id: 'cloudflare_fullstack',
			priority: 85,
			detect: (ctx) => {
				const wrangler = findWranglerConfig(ctx.normalizedFiles);
				if (!wrangler) return null;
				const hasFrontend =
					ctx.normalizedFiles.some((f) => /^vite\.config\.(ts|js|mjs|mts)$/.test(f)) ||
					hasPkgDep(ctx.packageJson, 'react') ||
					hasPkgDep(ctx.packageJson, 'vite');
				const wranglerContent = ctx.getFileContent(wrangler) ?? '';
				const hasAssetsConfig = /["']?assets["']?\s*[:=]/.test(wranglerContent);
				if (hasFrontend && (hasAssetsConfig || ctx.fileSet.has('index.html'))) {
					return 'cloudflare_fullstack';
				}
				return null;
			},
		},
		{
			id: 'cloudflare_worker',
			priority: 80,
			detect: (ctx) => {
				if (
					findWranglerConfig(ctx.normalizedFiles) ||
					hasPkgDep(ctx.packageJson, '@cloudflare/workers-types')
				) {
					return 'cloudflare_worker';
				}
				return null;
			},
		},
		{
			id: 'nextjs',
			priority: 75,
			detect: (ctx) => {
				if (
					hasPkgDep(ctx.packageJson, 'next') ||
					ctx.normalizedFiles.some((f) => /^next\.config\.(js|mjs|cjs|ts)$/.test(f))
				) {
					return 'nextjs';
				}
				return null;
			},
		},
		{
			id: 'react_vite',
			priority: 70,
			detect: (ctx) => {
				if (
					ctx.normalizedFiles.some((f) => /^vite\.config\.(ts|js|mjs|mts)$/.test(f)) ||
					(hasPkgDep(ctx.packageJson, 'vite') && hasPkgDep(ctx.packageJson, 'react'))
				) {
					return 'react_vite';
				}
				return null;
			},
		},
		{
			id: 'rust',
			priority: 65,
			detect: (ctx) => (ctx.fileSet.has('Cargo.toml') ? 'rust' : null),
		},
		{
			id: 'dotnet',
			priority: 60,
			detect: (ctx) =>
				ctx.normalizedFiles.some((f) => f.endsWith('.csproj') || f.endsWith('.sln'))
					? 'dotnet'
					: null,
		},
		{
			id: 'python',
			priority: 55,
			detect: (ctx) =>
				ctx.fileSet.has('pyproject.toml') ||
				ctx.fileSet.has('requirements.txt') ||
				ctx.fileSet.has('setup.py') ||
				ctx.fileSet.has('manage.py') ||
				ctx.normalizedFiles.some((f) => f.endsWith('.py'))
					? 'python'
					: null,
		},
		{
			id: 'node',
			priority: 50,
			detect: (ctx) => {
				if (!ctx.fileSet.has('package.json')) return null;
				const hasNodeServerDep =
					hasPkgDep(ctx.packageJson, 'express') ||
					hasPkgDep(ctx.packageJson, 'fastify') ||
					hasPkgDep(ctx.packageJson, 'koa') ||
					hasPkgDep(ctx.packageJson, '@nestjs/core') ||
					hasPkgDep(ctx.packageJson, 'ws') ||
					hasPkgDep(ctx.packageJson, 'socket.io');
				if (hasNodeServerDep || ctx.packageJson?.scripts?.start) {
					return 'node';
				}
				return null;
			},
		},
		{
			id: 'static',
			priority: 40,
			detect: (ctx) => (ctx.fileSet.has('index.html') ? 'static' : null),
		},
	];
}

export class ProjectCompatibilityAnalyzer {
	private readonly detectors: ProjectTypeDetector[];
	private readonly now: () => Date;

	constructor(options?: { extraDetectors?: ProjectTypeDetector[]; now?: () => Date }) {
		this.detectors = [...createBuiltInDetectors(), ...(options?.extraDetectors ?? [])].sort(
			(a, b) => b.priority - a.priority,
		);
		this.now = options?.now ?? (() => new Date());
	}

	registerDetector(detector: ProjectTypeDetector): void {
		this.detectors.push(detector);
		this.detectors.sort((a, b) => b.priority - a.priority);
	}

	analyze(input: ProjectInspectionInput): ProjectAnalysisResult {
		const costPolicy: CostPolicyConfig = input.costPolicy ?? DEFAULT_FREE_ONLY_COST_POLICY;
		const normalizedFiles = input.files.map(normalizePath);
		const fileSet = new Set(normalizedFiles);

		const normalizedContents = new Map<string, string>();
		for (const [k, v] of Object.entries(input.fileContents ?? {})) {
			normalizedContents.set(normalizePath(k), v);
		}

		const context: ProjectDetectionContext = {
			normalizedFiles,
			fileSet,
			packageJson: parsePackageJson(normalizedContents.get('package.json')),
			getFileContent: (p) => normalizedContents.get(normalizePath(p)),
		};

		const detectedSignals: string[] = [];
		let projectType: ProjectType = input.explicitProjectType ?? 'existing_github';

		if (!input.explicitProjectType) {
			for (const detector of this.detectors) {
				const match = detector.detect(context);
				if (match) {
					projectType = match;
					detectedSignals.push(`detector:${detector.id}`);
					break;
				}
			}
		} else {
			detectedSignals.push(`explicit:${input.explicitProjectType}`);
		}

		const evaluatedAt = this.now().toISOString();
		const wranglerPath = findWranglerConfig(normalizedFiles);
		const wranglerContent = wranglerPath ? context.getFileContent(wranglerPath) : undefined;
		const paidBindings = detectPaidWranglerBindings(wranglerContent);

		const blockingReasons: string[] = [];
		const warnings: string[] = [];
		const ciRecommendations: string[] = [];
		let supportedFreeTargets: DeploymentTarget[] = [];
		let recommendedTarget: DeploymentTarget = 'source_export_blocked';
		let requiredBuildCommand: string | undefined;
		let outputDirectory: string | undefined;
		let xcodeGenOrTuistRecommended = false;

		// Persistent background daemons cannot run on Cloudflare Workers Free
		if (input.hasPersistentBackgroundProcess) {
			blockingReasons.push(
				'Persistent background processes/daemons cannot run on Cloudflare Workers (stateless request-driven isolates with 10ms CPU limit on Free).',
			);
		}

		switch (projectType) {
			case 'static': {
				supportedFreeTargets = [
					'cloudflare_workers_assets',
					'cloudflare_pages',
					'github_pages',
				];
				recommendedTarget = 'cloudflare_workers_assets';
				outputDirectory = '.';
				break;
			}

			case 'react_vite': {
				supportedFreeTargets = [
					'cloudflare_workers_assets',
					'cloudflare_pages',
					'github_pages',
				];
				recommendedTarget = 'cloudflare_workers_assets';
				requiredBuildCommand = 'bun run build';
				outputDirectory = 'dist';
				break;
			}

			case 'cloudflare_worker':
			case 'cloudflare_fullstack': {
				if (costPolicy.FREE_ONLY && paidBindings.length > 0) {
					blockingReasons.push(
						`Wrangler config '${wranglerPath}' contains paid-only Cloudflare bindings forbidden in FREE_ONLY: ${paidBindings.join(', ')}.`,
					);
					supportedFreeTargets = ['source_export_blocked'];
					recommendedTarget = 'source_export_blocked';
				} else if (!input.hasPersistentBackgroundProcess) {
					supportedFreeTargets = ['cloudflare_workers_assets'];
					recommendedTarget = 'cloudflare_workers_assets';
					requiredBuildCommand =
						projectType === 'cloudflare_fullstack' ? 'bun run build' : undefined;
					outputDirectory =
						projectType === 'cloudflare_fullstack' ? 'dist/client' : undefined;
				}
				break;
			}

			case 'nextjs': {
				if (isNextStaticExport(context) && !input.hasPersistentBackgroundProcess) {
					detectedSignals.push('nextjs:static_export');
					supportedFreeTargets = [
						'cloudflare_workers_assets',
						'cloudflare_pages',
						'github_pages',
					];
					recommendedTarget = 'cloudflare_workers_assets';
					requiredBuildCommand = 'npm run build';
					outputDirectory = 'out';
				} else {
					blockingReasons.push(
						'Next.js SSR / Node API server builds are not directly compatible with zero-cost static Cloudflare Workers without configuring `output: "export"` or an explicit Workers-compatible free adapter.',
					);
					supportedFreeTargets = ['source_export_blocked'];
					recommendedTarget = 'source_export_blocked';
					warnings.push(
						'Set `output: "export"` in next.config to deploy statically to Cloudflare Workers Static Assets, Cloudflare Pages, or GitHub Pages at $0.',
					);
				}
				break;
			}

			case 'node': {
				blockingReasons.push(
					'Arbitrary Node.js HTTP servers and persistent Node processes cannot be deployed to Cloudflare Workers V8 isolates. Helios will NOT silently select paid Node hosting in FREE_ONLY mode.',
				);
				supportedFreeTargets = ['source_export_blocked'];
				recommendedTarget = 'source_export_blocked';
				ciRecommendations.push(
					'Build and test inside Modal Linux Sandbox or GitHub Actions ubuntu-latest, and export source code or refactor HTTP endpoints into Cloudflare Workers (Hono).',
				);
				break;
			}

			case 'python': {
				blockingReasons.push(
					'General-purpose Python backend servers (FastAPI/Django/Flask/persistent workers) are incompatible with Cloudflare Workers Free hosting. Source export is provided without paid hosting fallback.',
				);
				supportedFreeTargets = ['source_export_blocked'];
				recommendedTarget = 'source_export_blocked';
				ciRecommendations.push(
					'Develop & test in Modal Linux Sandbox or GitHub Actions ubuntu-latest; export source code for user-controlled deployment.',
				);
				break;
			}

			case 'rust': {
				if (isRustWorkerCrate(context) && paidBindings.length === 0 && !input.hasPersistentBackgroundProcess) {
					detectedSignals.push('rust:cloudflare_worker_wasm');
					supportedFreeTargets = ['cloudflare_workers_assets'];
					recommendedTarget = 'cloudflare_workers_assets';
					requiredBuildCommand = 'worker-build --release';
				} else {
					blockingReasons.push(
						'Native Rust binaries/servers cannot deploy to Cloudflare Workers Free (only wasm32 Cloudflare `worker` crate targets are eligible). Refusing silent paid hosting.',
					);
					supportedFreeTargets = ['source_export_blocked'];
					recommendedTarget = 'source_export_blocked';
					ciRecommendations.push(
						'Compile and test in Modal Linux Sandbox or GitHub Actions CI, and distribute artifacts via GitHub Releases / source export.',
					);
				}
				break;
			}

			case 'dotnet': {
				blockingReasons.push(
					'.NET server and desktop workloads cannot deploy to Cloudflare Workers Free. Source export and CI builds remain available.',
				);
				supportedFreeTargets = ['source_export_blocked'];
				recommendedTarget = 'source_export_blocked';
				ciRecommendations.push('Run `dotnet build` and `dotnet test` in GitHub Actions CI.');
				break;
			}

			case 'tauri':
			case 'electron': {
				blockingReasons.push(
					`Native desktop application (${projectType}) cannot deploy to Cloudflare Workers or Pages. Use GitHub Actions matrix builds and source export / GitHub Releases.`,
				);
				supportedFreeTargets = ['source_export_blocked'];
				recommendedTarget = 'source_export_blocked';
				ciRecommendations.push(
					`Build ${projectType} bundles via GitHub Actions CI (note: private repo Windows = 2x, macOS = 10x billed minute multipliers).`,
				);
				break;
			}

			case 'swift_ios': {
				xcodeGenOrTuistRecommended = true;
				blockingReasons.push(
					'Swift / iOS native applications require macOS + Xcode toolchains and cannot deploy to Cloudflare Workers/Pages or build on Linux sandboxes.',
				);
				supportedFreeTargets = ['source_export_blocked'];
				recommendedTarget = 'source_export_blocked';
				ciRecommendations.push(
					'Use XcodeGen (`project.yml`) or Tuist (`Project.swift`) with `.github/workflows/ios-xcodegen.yml` on standard `macos-15` GitHub Actions runners (avoid directly editing fragile raw `.pbxproj` files).',
				);
				ciRecommendations.push(
					'Public repos get unlimited free standard macos-15 minutes; private Free repos apply a 10x macOS multiplier (max 200 wall-clock min/month out of 2,000 billed min).',
				);

				const hasRawPbxproj = normalizedFiles.some((f) => f.endsWith('project.pbxproj'));
				const hasDeclarativeSpec =
					fileSet.has('project.yml') ||
					fileSet.has('project.yaml') ||
					fileSet.has('Project.swift');
				if (hasRawPbxproj && !hasDeclarativeSpec) {
					warnings.push(
						'Raw `.xcodeproj/project.pbxproj` detected without XcodeGen (`project.yml`) or Tuist (`Project.swift`). Helios refuses fragile hand-edits to `.pbxproj`; migrate to XcodeGen or Tuist.',
					);
				}
				break;
			}

			case 'existing_github': {
				blockingReasons.push(
					'Repository runtime could not be verified as a zero-cost Cloudflare Workers/Pages/GitHub Pages target; blocking automatic deployment (`source_export_blocked`).',
				);
				supportedFreeTargets = ['source_export_blocked'];
				recommendedTarget = 'source_export_blocked';
				break;
			}
		}

		// Override if persistent background process was flagged on otherwise compatible types
		if (input.hasPersistentBackgroundProcess) {
			supportedFreeTargets = ['source_export_blocked'];
			recommendedTarget = 'source_export_blocked';
		}

		// Check if caller requested a specific target that isn't supported
		const requestedTarget = input.requestedTarget;
		if (
			requestedTarget &&
			requestedTarget !== 'source_export_blocked' &&
			!supportedFreeTargets.includes(requestedTarget)
		) {
			blockingReasons.push(
				`Requested deployment target '${requestedTarget}' is incompatible with project type '${projectType}' under FREE_ONLY policy. Eligible targets: [${supportedFreeTargets.join(', ')}].`,
			);
		}

		const hasDirectFreeHost = supportedFreeTargets.some(
			(t) => t !== 'source_export_blocked',
		);
		const compatible =
			hasDirectFreeHost &&
			blockingReasons.length === 0 &&
			(!requestedTarget || supportedFreeTargets.includes(requestedTarget));

		const report = DeploymentCompatibilityReportSchema.parse({
			projectType,
			requestedTarget,
			recommendedTarget: compatible ? (requestedTarget ?? recommendedTarget) : 'source_export_blocked',
			supportedFreeTargets,
			compatible,
			freeOnlyEligible: hasDirectFreeHost && blockingReasons.length === 0,
			blockingReasons,
			warnings,
			requiredBuildCommand,
			outputDirectory,
			wranglerConfigPath: wranglerPath,
			evaluatedAt,
		});

		return {
			projectType,
			report,
			detectedSignals,
			ciRecommendations,
			xcodeGenOrTuistRecommended,
		};
	}
}
