import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useAuth } from '@/contexts/auth-context';
import { queryKeys } from '@/lib/query-keys';
import {
	heliosApi,
	type AnalyzeCompatibilityInput,
	type CreateComputeWorkspaceInput,
	type CreateDeploymentInput,
	type CreateGitHubPrInput,
	type CreateHeliosAgentInput,
	type CreateHeliosProjectInput,
	type CreateHeliosTaskInput,
	type CreateHeliosTeamInput,
	type CreatePreviewInput,
	type RegisterMcpServerInput,
	type TaskActionType,
	type ToggleKillSwitchInput,
	type UpdateHeliosAgentInput,
	type UpdateHeliosSettingsInput,
	type UpdateMcpAllowlistInput,
} from '@/lib/helios-api';
import {
	DEMO_AUDIT,
	DEMO_BUILT_IN_AGENTS,
	DEMO_COMPUTE_STATUS,
	DEMO_DEPLOYMENTS,
	DEMO_FREE_TIER_STATUS,
	DEMO_GITHUB_STATUS,
	DEMO_INTELLIGENCE_STATUS,
	DEMO_MCP_SERVERS,
	DEMO_OVERVIEW,
	DEMO_PREVIEWS,
	DEMO_PROJECTS,
	DEMO_QUALITY_SUMMARY,
	DEMO_SETTINGS,
	DEMO_TASKS_RESPONSE,
	DEMO_TEAMS,
} from '@/lib/helios-demo-data';
import type { RoutingPolicy } from 'shared/helios';

// ============================================================================
// EXPLICIT DEV / DEMO PREVIEW MODE CONTEXT (OFF BY DEFAULT)
// ============================================================================

interface HeliosDemoContextValue {
	demoMode: boolean;
	setDemoMode: (enabled: boolean) => void;
	toggleDemoMode: () => void;
}

const HeliosDemoContext = createContext<HeliosDemoContextValue>({
	demoMode: false,
	setDemoMode: () => undefined,
	toggleDemoMode: () => undefined,
});

export function HeliosDemoProvider({ children }: { children: React.ReactNode }) {
	const [demoMode, setDemoModeState] = useState<boolean>(false);

	const setDemoMode = useCallback((enabled: boolean) => {
		setDemoModeState(enabled);
		if (enabled) {
			toast.info('Demo Preview Mode enabled — displaying simulated data (not live production).');
		} else {
			toast.info('Demo Preview Mode disabled — displaying live /api/helios/* data.');
		}
	}, []);

	const toggleDemoMode = useCallback(() => {
		setDemoMode(!demoMode);
	}, [demoMode, setDemoMode]);

	const value = useMemo(
		() => ({ demoMode, setDemoMode, toggleDemoMode }),
		[demoMode, setDemoMode, toggleDemoMode],
	);

	return React.createElement(HeliosDemoContext.Provider, { value }, children);
}

export function useHeliosDemoMode(): HeliosDemoContextValue {
	return useContext(HeliosDemoContext);
}

function getErrorMessage(error: unknown, fallback: string): string {
	return error instanceof Error ? error.message : fallback;
}

// ============================================================================
// OVERVIEW & PROJECTS
// ============================================================================

export function useHeliosOverview() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.overview(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_OVERVIEW;
			return heliosApi.getOverview();
		},
		staleTime: 10_000,
		retry: false,
	});
}

export function useHeliosProjects() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.projects(user?.id),
		queryFn: async () => {
			if (demoMode) return { projects: DEMO_PROJECTS };
			return heliosApi.listProjects();
		},
		staleTime: 15_000,
		retry: false,
	});
}

export function useCreateHeliosProject() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: CreateHeliosProjectInput) => heliosApi.createProject(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.projectsAll() });
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.all });
			toast.success('Helios project created');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to create project'));
		},
	});
}

export function useDeleteHeliosProject() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (projectId: string) => heliosApi.deleteProject(projectId),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.projectsAll() });
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.all });
			toast.success('Project removed');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to delete project'));
		},
	});
}

// ============================================================================
// TASKS & APPROVAL ACTIONS
// ============================================================================

export function useHeliosTasks(projectId?: string) {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: projectId
			? queryKeys.helios.projectTasks(projectId, user?.id)
			: queryKeys.helios.tasks(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_TASKS_RESPONSE;
			return projectId ? heliosApi.listProjectTasks(projectId) : heliosApi.listTasks();
		},
		staleTime: 10_000,
		retry: false,
	});
}

export function useCreateHeliosTask() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: ({
			projectId,
			input,
		}: {
			projectId: string;
			input: CreateHeliosTaskInput;
		}) => heliosApi.createProjectTask(projectId, input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.tasksAll() });
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.all });
			toast.success('Requirement task queued into Helios orchestrator');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to create task'));
		},
	});
}

export function useTaskAction() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: ({
			taskId,
			action,
			comment,
			reason,
		}: {
			taskId: string;
			action: TaskActionType;
			comment?: string;
			reason?: string;
		}) => heliosApi.taskAction(taskId, action, { comment, reason }),
		onSuccess: (_data, variables) => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.tasksAll() });
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.all });
			toast.success(`Task ${variables.action}d successfully`);
		},
		onError: (err, variables) => {
			toast.error(getErrorMessage(err, `Failed to ${variables.action} task`));
		},
	});
}

// ============================================================================
// AGENTS & TEAMS
// ============================================================================

export function useHeliosAgents() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.agents(user?.id),
		queryFn: async () => {
			if (demoMode) {
				return {
					agents: DEMO_BUILT_IN_AGENTS,
					builtInCount: DEMO_BUILT_IN_AGENTS.length,
					customCount: 0,
				};
			}
			return heliosApi.listAgents();
		},
		staleTime: 20_000,
		retry: false,
	});
}

export function useCreateHeliosAgent() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: CreateHeliosAgentInput) => heliosApi.createAgent(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.agentsAll() });
			toast.success('Custom engineering agent created');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to create agent'));
		},
	});
}

export function useUpdateHeliosAgent() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: ({ id, input }: { id: string; input: UpdateHeliosAgentInput }) =>
			heliosApi.updateAgent(id, input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.agentsAll() });
			toast.success('Agent configuration updated');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to update agent'));
		},
	});
}

export function useHeliosTeams() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.teams(user?.id),
		queryFn: async () => {
			if (demoMode) return { teams: DEMO_TEAMS, templates: DEMO_TEAMS };
			return heliosApi.listTeams();
		},
		staleTime: 20_000,
		retry: false,
	});
}

export function useCreateHeliosTeam() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: CreateHeliosTeamInput) => heliosApi.createTeam(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.teamsAll() });
			toast.success('Engineering team saved');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to create team'));
		},
	});
}

// ============================================================================
// INTELLIGENCE ROUTER
// ============================================================================

export function useIntelligenceStatus() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.intelligenceStatus(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_INTELLIGENCE_STATUS;
			return heliosApi.getIntelligenceStatus();
		},
		staleTime: 15_000,
		retry: false,
	});
}

export function useUpdateRoutingPolicy() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (policy: Partial<RoutingPolicy>) =>
			heliosApi.updateRoutingPolicy(policy),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: queryKeys.helios.intelligenceAll(),
			});
			toast.success('Intelligence routing policy updated');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to update routing policy'));
		},
	});
}

// ============================================================================
// FREE TIER & KILL SWITCHES
// ============================================================================

export function useFreeTierStatus() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.freeTierStatus(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_FREE_TIER_STATUS;
			return heliosApi.getFreeTierStatus();
		},
		staleTime: 10_000,
		retry: false,
	});
}

export function useToggleKillSwitch() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: ToggleKillSwitchInput) => heliosApi.toggleKillSwitch(input),
		onSuccess: (_data, variables) => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.freeTierAll() });
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.all });
			if (variables.scope === 'global') {
				toast.warning(
					variables.active
						? 'GLOBAL KILL SWITCH ENGAGED — All Helios inference & execution halted.'
						: 'Global Kill Switch cleared — Free-tier execution resumed.',
				);
			} else {
				toast.info(
					`${variables.providerId ?? 'Provider'} ${variables.active ? 'halted' : 're-enabled'}.`,
				);
			}
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to update kill switch'));
		},
	});
}

// ============================================================================
// COMPUTE MANAGER
// ============================================================================

export function useComputeStatus() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.computeStatus(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_COMPUTE_STATUS;
			return heliosApi.getComputeStatus();
		},
		staleTime: 15_000,
		retry: false,
	});
}

export function useCreateComputeWorkspace() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: CreateComputeWorkspaceInput) =>
			heliosApi.createComputeWorkspace(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.computeAll() });
			toast.success('Compute workspace provisioned');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to provision workspace'));
		},
	});
}

export function useDeleteComputeWorkspace() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (workspaceId: string) =>
			heliosApi.deleteComputeWorkspace(workspaceId),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.computeAll() });
			toast.success('Compute workspace terminated');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to terminate workspace'));
		},
	});
}

// ============================================================================
// QUALITY & GITHUB
// ============================================================================

export function useQualitySummary() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.qualitySummary(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_QUALITY_SUMMARY;
			return heliosApi.getQualitySummary();
		},
		staleTime: 15_000,
		retry: false,
	});
}

export function useGitHubStatus() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.githubStatus(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_GITHUB_STATUS;
			return heliosApi.getGitHubStatus();
		},
		staleTime: 20_000,
		retry: false,
	});
}

export function useCreateGitHubPr() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: CreateGitHubPrInput) => heliosApi.createGitHubPr(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.githubAll() });
			toast.success('Pull request created on isolated task branch');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to create pull request'));
		},
	});
}

// ============================================================================
// DEPLOYMENTS & PREVIEWS
// ============================================================================

export function useDeployments() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.deployments(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_DEPLOYMENTS;
			return heliosApi.listDeployments();
		},
		staleTime: 15_000,
		retry: false,
	});
}

export function useAnalyzeCompatibility() {
	return useMutation({
		mutationFn: (input: AnalyzeCompatibilityInput) =>
			heliosApi.analyzeCompatibility(input),
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Compatibility analysis failed'));
		},
	});
}

export function useCreateDeployment() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: CreateDeploymentInput) => heliosApi.createDeployment(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: queryKeys.helios.deploymentsAll(),
			});
			toast.success('Deployment requested (subject to compatibility & approval gates)');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to create deployment'));
		},
	});
}

export function useApproveDeployment() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: ({ id, comment }: { id: string; comment?: string }) =>
			heliosApi.approveDeployment(id, comment),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: queryKeys.helios.deploymentsAll(),
			});
			toast.success('Deployment approved');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to approve deployment'));
		},
	});
}

export function useRollbackDeployment() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: ({ id, reason }: { id: string; reason?: string }) =>
			heliosApi.rollbackDeployment(id, reason),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: queryKeys.helios.deploymentsAll(),
			});
			toast.warning('Deployment rolled back');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to roll back deployment'));
		},
	});
}

export function usePreviews() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.previews(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_PREVIEWS;
			return heliosApi.listPreviews();
		},
		staleTime: 15_000,
		retry: false,
	});
}

export function useCreatePreview() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: CreatePreviewInput) => heliosApi.createPreview(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: queryKeys.helios.previewsAll(),
			});
			toast.success('Tiered preview session started');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to start preview'));
		},
	});
}

export function useDeletePreview() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (previewId: string) => heliosApi.deletePreview(previewId),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: queryKeys.helios.previewsAll(),
			});
			toast.success('Preview session stopped');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to stop preview'));
		},
	});
}

// ============================================================================
// MCP INTEGRATIONS, SETTINGS & AUDIT
// ============================================================================

export function useMcpServers() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.mcpServers(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_MCP_SERVERS;
			return heliosApi.listMcpServers();
		},
		staleTime: 20_000,
		retry: false,
	});
}

export function useRegisterMcpServer() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: RegisterMcpServerInput) =>
			heliosApi.registerMcpServer(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.mcpAll() });
			toast.success('MCP server registered');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to register MCP server'));
		},
	});
}

export function useUpdateMcpAllowlist() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: ({ id, input }: { id: string; input: UpdateMcpAllowlistInput }) =>
			heliosApi.updateMcpAllowlist(id, input),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.mcpAll() });
			toast.success('MCP agent tool allowlist updated');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to update allowlist'));
		},
	});
}

export function useDiscoverMcpCapabilities() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (id: string) => heliosApi.discoverMcpCapabilities(id),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.helios.mcpAll() });
			toast.success('MCP capabilities discovered');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Capability discovery failed'));
		},
	});
}

export function useHeliosSettings() {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.settings(user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_SETTINGS;
			return heliosApi.getSettings();
		},
		staleTime: 20_000,
		retry: false,
	});
}

export function useUpdateHeliosSettings() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (input: UpdateHeliosSettingsInput) =>
			heliosApi.updateSettings(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: queryKeys.helios.settingsAll(),
			});
			void queryClient.invalidateQueries({
				queryKey: queryKeys.helios.freeTierAll(),
			});
			toast.success('Helios settings saved');
		},
		onError: (err) => {
			toast.error(getErrorMessage(err, 'Failed to save settings'));
		},
	});
}

export function useHeliosAudit(limit = 50) {
	const { user } = useAuth();
	const { demoMode } = useHeliosDemoMode();

	return useQuery({
		queryKey: queryKeys.helios.audit(limit, user?.id),
		queryFn: async () => {
			if (demoMode) return DEMO_AUDIT;
			return heliosApi.listAudit(limit);
		},
		staleTime: 15_000,
		retry: false,
	});
}
