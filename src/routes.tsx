import type { RouteObject } from 'react-router';

import App from './App';
import Home from './routes/home';
import Chat from './routes/chat/chat';
import Profile from './routes/profile';
import Settings from './routes/settings/index';
import AppsPage from './routes/apps';
import AppView from './routes/app';
import DiscoverPage from './routes/discover';
import HeliosFactoryPage from './routes/helios/index';
import { ClerkSignInPage, ClerkSignUpPage } from './routes/auth/clerk-auth-pages';
import { ProtectedRoute } from './routes/protected-route';

const routes = [
	{
		path: '/',
		Component: App,
		children: [
			{
				index: true,
				Component: Home,
			},
			{
				path: 'chat/:chatId',
				Component: Chat,
			},
			{
				path: 'profile',
				element: (
					<ProtectedRoute>
						<Profile />
					</ProtectedRoute>
				),
			},
			{
				path: 'settings',
				element: (
					<ProtectedRoute>
						<Settings />
					</ProtectedRoute>
				),
			},
			{
				path: 'apps',
				element: (
					<ProtectedRoute>
						<AppsPage />
					</ProtectedRoute>
				),
			},
			{
				path: 'app/:id',
				Component: AppView,
			},
			{
				path: 'discover',
				Component: DiscoverPage,
			},
			{
				path: 'helios',
				Component: HeliosFactoryPage,
			},
			{
				path: 'helios/*',
				Component: HeliosFactoryPage,
			},
			{
				path: 'sign-in',
				Component: ClerkSignInPage,
			},
			{
				path: 'sign-in/*',
				Component: ClerkSignInPage,
			},
			{
				path: 'sign-up',
				Component: ClerkSignUpPage,
			},
			{
				path: 'sign-up/*',
				Component: ClerkSignUpPage,
			},
		],
	},
] satisfies RouteObject[];

export { routes };
