import React from 'react';
import { useParams } from 'react-router';
import { HeliosDemoProvider } from '@/hooks/use-helios';
import {
	HeliosShell,
	type HeliosSectionId,
} from '@/components/helios/HeliosShell';
import { MissionControlView } from './MissionControlView';
import { HeliosWorkspaceView } from './HeliosWorkspaceView';
import { AgentFactoryView } from './AgentFactoryView';
import { TeamsView } from './TeamsView';
import { TaskGraphView } from './TaskGraphView';
import { IntelligenceRouterView } from './IntelligenceRouterView';
import { ComputeManagerView } from './ComputeManagerView';
import { FreeTierControlCenterView } from './FreeTierControlCenterView';
import { QualityCenterView } from './QualityCenterView';
import { GitHubView } from './GitHubView';
import { DeploymentsView } from './DeploymentsView';
import { IntegrationsView } from './IntegrationsView';
import { HeliosSettingsView } from './HeliosSettingsView';

const VALID_SECTIONS = new Set<HeliosSectionId>([
	'mission-control',
	'workspace',
	'agents',
	'teams',
	'task-graph',
	'intelligence',
	'compute',
	'free-tier',
	'quality',
	'github',
	'deployments',
	'integrations',
	'settings',
]);

function resolveSection(splat: string | undefined): HeliosSectionId {
	const firstSegment = (splat ?? '').split('/').filter(Boolean)[0] ?? '';
	if (VALID_SECTIONS.has(firstSegment as HeliosSectionId)) {
		return firstSegment as HeliosSectionId;
	}
	return 'mission-control';
}

function renderHeliosSection(section: HeliosSectionId): React.ReactNode {
	switch (section) {
		case 'mission-control':
			return <MissionControlView />;
		case 'workspace':
			return <HeliosWorkspaceView />;
		case 'agents':
			return <AgentFactoryView />;
		case 'teams':
			return <TeamsView />;
		case 'task-graph':
			return <TaskGraphView />;
		case 'intelligence':
			return <IntelligenceRouterView />;
		case 'compute':
			return <ComputeManagerView />;
		case 'free-tier':
			return <FreeTierControlCenterView />;
		case 'quality':
			return <QualityCenterView />;
		case 'github':
			return <GitHubView />;
		case 'deployments':
			return <DeploymentsView />;
		case 'integrations':
			return <IntegrationsView />;
		case 'settings':
			return <HeliosSettingsView />;
	}
}

export default function HeliosFactoryPage() {
	const params = useParams();
	const activeSection = resolveSection(params['*']);

	return (
		<HeliosDemoProvider>
			<HeliosShell activeSection={activeSection}>
				{renderHeliosSection(activeSection)}
			</HeliosShell>
		</HeliosDemoProvider>
	);
}
