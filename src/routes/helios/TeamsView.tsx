import React, { useState } from 'react';
import {
	PlusIcon,
	StarIcon,
	UsersThreeIcon,
} from '@phosphor-icons/react';
import {
	BUILT_IN_AGENT_ROLES,
	type AgentRoleId,
	type HarnessType,
	type TeamCoordinationMode,
} from 'shared/helios';
import {
	useCreateHeliosTeam,
	useHeliosAgents,
	useHeliosTeams,
} from '@/hooks/use-helios';
import {
	ApiErrorBanner,
	EmptyState,
	HeliosButton,
	HeliosModal,
	PageHeader,
	SectionCard,
	StatusBadge,
} from '@/components/helios/HeliosPrimitives';

const COORDINATION_MODES: TeamCoordinationMode[] = [
	'dag_parallel',
	'sequential',
	'hierarchical',
	'review_loop',
];

export function TeamsView() {
	const teamsQuery = useHeliosTeams();
	const agentsQuery = useHeliosAgents();
	const createTeam = useCreateHeliosTeam();

	const [modalOpen, setModalOpen] = useState(false);
	const [name, setName] = useState('');
	const [description, setDescription] = useState('');
	const [coordinationMode, setCoordinationMode] =
		useState<TeamCoordinationMode>('dag_parallel');
	const [defaultHarness, setDefaultHarness] = useState<HarnessType>('pi_durable');
	const [maxConcurrentAgents, setMaxConcurrentAgents] = useState(4);
	const [selectedRoles, setSelectedRoles] = useState<AgentRoleId[]>([
		'software_architect',
		'backend_engineer',
		'code_reviewer',
	]);

	const teams = teamsQuery.data?.teams ?? [];
	const templates = teamsQuery.data?.templates ?? [];
	const availableAgents = agentsQuery.data?.agents ?? [];

	const toggleRole = (roleId: AgentRoleId) => {
		setSelectedRoles((prev) =>
			prev.includes(roleId)
				? prev.filter((r) => r !== roleId)
				: [...prev, roleId],
		);
	};

	const handleSaveTeam = (e: React.FormEvent) => {
		e.preventDefault();
		if (!name.trim() || selectedRoles.length === 0) return;

		const members = selectedRoles.map((roleId, index) => {
			const matched = availableAgents.find((a) => a.roleId === roleId);
			return {
				agentId: matched?.id ?? `agent-builtin-${roleId}`,
				roleId,
				isLead: index === 0,
				order: index,
			};
		});

		createTeam.mutate(
			{
				name: name.trim(),
				description: description.trim(),
				coordinationMode,
				maxConcurrentAgents,
				defaultHarness,
				members,
			},
			{
				onSuccess: () => {
					setName('');
					setDescription('');
					setModalOpen(false);
				},
			},
		);
	};

	return (
		<div className="mx-auto max-w-7xl space-y-5">
			<PageHeader
				title="Engineering Teams"
				subtitle="Assemble focused multi-agent squads, assign specialized roles, and manage reusable team templates that spin up only the minimal agents needed."
				actions={
					<HeliosButton
						variant="primary"
						onClick={() => setModalOpen(true)}
						icon={<PlusIcon className="size-3.5" weight="bold" />}
					>
						Assemble Team
					</HeliosButton>
				}
			/>

			<ApiErrorBanner
				error={teamsQuery.error}
				onRetry={() => void teamsQuery.refetch()}
			/>

			{/* Custom / Active Teams */}
			<SectionCard
				title="Configured Teams"
				description="Your active software factory squads and concurrency bounds."
			>
				{teams.length === 0 ? (
					<EmptyState
						compact
						icon={<UsersThreeIcon className="size-4" />}
						title="No teams configured yet"
						description="Assemble a team from the 12 built-in engineering roles or clone a reusable template below."
						action={
							<HeliosButton
								variant="primary"
								size="xs"
								onClick={() => setModalOpen(true)}
								icon={<PlusIcon className="size-3" />}
							>
								Assemble Team
							</HeliosButton>
						}
					/>
				) : (
					<div className="grid grid-cols-1 gap-4 md:grid-cols-2">
						{teams.map((team) => (
							<div
								key={team.id}
								className="rounded-xl border border-kumo-line bg-kumo-canvas/40 p-4 space-y-3"
							>
								<div className="flex items-start justify-between gap-2">
									<div>
										<div className="flex items-center gap-2">
											<h3 className="text-sm font-semibold text-kumo-strong">
												{team.name}
											</h3>
											{team.isDefault ? (
												<StatusBadge
													tone="brand"
													icon={<StarIcon className="size-3" weight="fill" />}
												>
													Default
												</StatusBadge>
											) : null}
										</div>
										<p className="mt-0.5 text-xs text-kumo-subtle">
											{team.description || 'Reusable engineering squad.'}
										</p>
									</div>
									<StatusBadge tone="info">{team.coordinationMode}</StatusBadge>
								</div>

								<div className="flex flex-wrap gap-1.5">
									{team.members.map((member) => (
										<span
											key={`${team.id}-${member.agentId}-${member.order}`}
											className="inline-flex items-center gap-1 rounded-md border border-kumo-line bg-kumo-base px-2 py-0.5 font-mono text-[11px] text-kumo-default"
										>
											{member.isLead ? (
												<span className="text-orange-500">★</span>
											) : null}
											{member.roleId}
										</span>
									))}
								</div>

								<div className="flex items-center justify-between border-t border-kumo-line pt-2 text-[11px] text-kumo-subtle">
									<span>Default harness: {team.defaultHarness}</span>
									<span>Max parallel: {team.maxConcurrentAgents}</span>
								</div>
							</div>
						))}
					</div>
				)}
			</SectionCard>

			{/* Reusable Templates */}
			<SectionCard
				title="Reusable Team Templates"
				description="Curated zero-cost templates aligned with Helios SDLC & independent review policies."
			>
				{templates.length === 0 ? (
					<EmptyState
						compact
						icon={<UsersThreeIcon className="size-4" />}
						title="No templates loaded"
						description="Built-in Helios templates (Full-Stack Web Factory, Cloudflare Worker API Squad, Security Audit) load automatically from the backend."
					/>
				) : (
					<div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
						{templates.map((tpl) => (
							<div
								key={`tpl-${tpl.id}`}
								className="rounded-lg border border-kumo-line bg-kumo-base p-3.5 space-y-2.5"
							>
								<div className="flex items-center justify-between gap-2">
									<span className="text-xs font-semibold text-kumo-strong">
										{tpl.name}
									</span>
									<StatusBadge tone="neutral">
										{tpl.members.length} roles
									</StatusBadge>
								</div>
								<p className="text-[11px] text-kumo-subtle">{tpl.description}</p>
								<div className="flex justify-end">
									<HeliosButton
										size="xs"
										variant="secondary"
										onClick={() => {
											setName(`${tpl.name} Copy`);
											setDescription(tpl.description);
											setCoordinationMode(tpl.coordinationMode);
											setDefaultHarness(tpl.defaultHarness);
											setMaxConcurrentAgents(tpl.maxConcurrentAgents);
											setSelectedRoles(tpl.members.map((m) => m.roleId));
											setModalOpen(true);
										}}
									>
										Clone Template
									</HeliosButton>
								</div>
							</div>
						))}
					</div>
				)}
			</SectionCard>

			{/* Assemble Team Modal */}
			<HeliosModal
				open={modalOpen}
				onClose={() => setModalOpen(false)}
				title="Assemble Engineering Team"
				description="Select minimal necessary roles, coordination strategy, and concurrency caps."
				maxWidthClass="max-w-2xl"
			>
				<form onSubmit={handleSaveTeam} className="space-y-4">
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Team Name
							</label>
							<input
								type="text"
								required
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder="e.g., Worker API Delivery Squad"
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
							/>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Coordination Mode
							</label>
							<select
								value={coordinationMode}
								onChange={(e) =>
									setCoordinationMode(e.target.value as TeamCoordinationMode)
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
							>
								{COORDINATION_MODES.map((m) => (
									<option key={m} value={m}>
										{m}
									</option>
								))}
							</select>
						</div>
					</div>

					<div className="space-y-1">
						<label className="text-xs font-medium text-kumo-strong">
							Description
						</label>
						<input
							type="text"
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder="Purpose and delivery scope of this squad"
							className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
						/>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Default Harness
							</label>
							<select
								value={defaultHarness}
								onChange={(e) =>
									setDefaultHarness(e.target.value as HarnessType)
								}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
							>
								<option value="pi_durable">pi_durable</option>
								<option value="cloudflare_think">cloudflare_think</option>
								<option value="opencode_sandbox">opencode_sandbox</option>
							</select>
						</div>
						<div className="space-y-1">
							<label className="text-xs font-medium text-kumo-strong">
								Max Concurrent Agents
							</label>
							<input
								type="number"
								min={1}
								max={12}
								value={maxConcurrentAgents}
								onChange={(e) => setMaxConcurrentAgents(Number(e.target.value))}
								className="w-full rounded-lg border border-kumo-line bg-kumo-canvas px-3 py-1.5 text-xs text-kumo-strong"
							/>
						</div>
					</div>

					<div className="space-y-1.5">
						<label className="text-xs font-medium text-kumo-strong">
							Assigned Roles ({selectedRoles.length} selected · first role is Lead)
						</label>
						<div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
							{BUILT_IN_AGENT_ROLES.map((roleId) => {
								const checked = selectedRoles.includes(roleId);
								return (
									<button
										key={roleId}
										type="button"
										onClick={() => toggleRole(roleId)}
										className={`rounded-lg border px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors ${
											checked
												? 'border-orange-500/60 bg-orange-500/12 text-orange-700 dark:text-orange-300'
												: 'border-kumo-line bg-kumo-canvas text-kumo-subtle hover:text-kumo-strong'
										}`}
									>
										{roleId}
									</button>
								);
							})}
						</div>
					</div>

					<div className="flex justify-end gap-2 pt-2">
						<HeliosButton
							variant="secondary"
							onClick={() => setModalOpen(false)}
						>
							Cancel
						</HeliosButton>
						<HeliosButton
							type="submit"
							variant="primary"
							disabled={
								createTeam.isPending ||
								!name.trim() ||
								selectedRoles.length === 0
							}
						>
							{createTeam.isPending ? 'Saving…' : 'Save Team'}
						</HeliosButton>
					</div>
				</form>
			</HeliosModal>
		</div>
	);
}
