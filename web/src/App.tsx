import { AuthProvider, useAuth } from './auth/AuthProvider';
import { Brand } from './components/Brand';
import { Shell } from './components/Shell';
import { useRoute } from './router';
import { AgentsPage } from './pages/AgentsPage';
import { ConnectorsPage } from './pages/ConnectorsPage';
import { AuthPage } from './pages/AuthPage';
import { BrainPage } from './pages/BrainPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { OrchestratorPage } from './pages/OrchestratorPage';
import { ProjectPage } from './pages/ProjectPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { RunPage } from './pages/RunPage';

function Router() {
  const route = useRoute();

  switch (route.view) {
    case 'projects':
      return <ProjectsPage />;
    case 'project':
      return <ProjectPage key={route.projectId} projectId={route.projectId} />;
    case 'run':
      return <RunPage key={route.runId} runId={route.runId} />;
    case 'orchestrator':
      return <OrchestratorPage key={route.runId} runId={route.runId} />;
    case 'agents':
      return <AgentsPage />;
    case 'connectors':
      return <ConnectorsPage />;
    case 'brain':
      return <BrainPage />;
    default:
      return <NotFoundPage />;
  }
}

function Splash() {
  return (
    <div className="k-splash">
      <Brand width={168} />
      <span className="k-loading__dot" />
    </div>
  );
}

function Application() {
  const { session, ready } = useAuth();

  if (!ready) return <Splash />;
  if (!session) return <AuthPage />;

  return (
    <Shell>
      <Router />
    </Shell>
  );
}

export function App() {
  return (
    <AuthProvider>
      <Application />
    </AuthProvider>
  );
}
