import { useState } from 'react';
import { Outlet } from 'react-router';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { AuthProvider } from './contexts/auth-context';
import { AuthModalProvider } from './components/auth/AuthModalProvider';
import { ClerkAuthBridge } from './components/auth/ClerkAuthBridge';
import { ThemeProvider } from './contexts/theme-context';
import { LimitsProvider } from './contexts/limits-context';
import { Toaster } from './components/ui/sonner';
import { AppLayout } from './components/layout/app-layout';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FeatureProvider } from './features';
import { Toasty } from '@cloudflare/kumo';
import { createQueryClient, queryPersistOptions } from './lib/query-client';
import { useAppsQuerySync } from './hooks/use-apps';
import { AppLinkProvider } from './components/providers/app-link-provider';
import { CommandPaletteProvider } from './components/command-palette';

function AppsQuerySync() {
	useAppsQuerySync();
	return null;
}

export default function App() {
	const [queryClient] = useState(createQueryClient);

	return (
		<ErrorBoundary>
			<PersistQueryClientProvider
				client={queryClient}
				persistOptions={queryPersistOptions}
			>
				<ThemeProvider>
					<FeatureProvider>
						<ClerkAuthBridge>
							<AuthProvider>
								<AppsQuerySync />
								<LimitsProvider>
									<AuthModalProvider>
										<CommandPaletteProvider>
											<AppLayout>
												<Toasty>
													<AppLinkProvider>
														<Outlet />
													</AppLinkProvider>
												</Toasty>
											</AppLayout>
											<Toaster
												richColors
												position="top-right"
											/>
										</CommandPaletteProvider>
									</AuthModalProvider>
								</LimitsProvider>
							</AuthProvider>
						</ClerkAuthBridge>
					</FeatureProvider>
				</ThemeProvider>
			</PersistQueryClientProvider>
		</ErrorBoundary>
	);
}
