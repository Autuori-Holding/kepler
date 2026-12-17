// The short setup path: one CLI, one repository, notifications, one first task.
import type { HerdrCliProfile, Project, Repository } from '../../../shared/commandCenter';

export const DEFAULT_CLI_STORAGE_KEY = 'kepler:default-cli';

export type OnboardingStepId = 'cli' | 'repo' | 'notifications' | 'task';

export interface OnboardingStep {
  id: OnboardingStepId;
  label: string;
  hint: string;
}

export const ONBOARDING_STEPS: ReadonlyArray<OnboardingStep> = [
  { id: 'cli', label: 'Default CLI', hint: 'Pick the agent that starts first' },
  { id: 'repo', label: 'Repository', hint: 'Attach a local checkout to a workspace' },
  { id: 'notifications', label: 'Notifications', hint: 'Let Kepler tell you when work needs you' },
  { id: 'task', label: 'First task', hint: 'Give the workspace its first concrete job' },
];

export type NotificationPermissionState = NotificationPermission | 'unsupported';

export interface OnboardingCheck {
  step: OnboardingStepId;
  ok: boolean;
  blocking: boolean;
  message: string;
}

export interface OnboardingCheckInput {
  catalog: HerdrCliProfile[];
  repositories: Repository[];
  projects: Project[];
  notificationPermission: NotificationPermissionState;
}

export function onboardingChecks({
  catalog,
  repositories,
  projects,
  notificationPermission,
}: OnboardingCheckInput): OnboardingCheck[] {
  const installed = catalog.filter((cli) => cli.binaryInstalledLocally).length;
  const localRepos = repositories.filter((repo) => Boolean(repo.localPath)).length;
  const notifyOk = notificationPermission === 'granted';
  return [
    {
      step: 'cli',
      ok: catalog.length === 0 || installed > 0,
      blocking: false,
      message:
        catalog.length === 0
          ? 'No CLI catalog was read; the default CLI will be used.'
          : installed > 0
            ? `${installed} of ${catalog.length} coding CLIs are ready on this computer.`
            : 'No coding CLI is installed yet. Copy an install command from the list.',
    },
    {
      step: 'repo',
      ok: projects.length > 0 && localRepos > 0,
      blocking: true,
      message:
        projects.length === 0
          ? 'No workspace yet. Create one or attach an existing project.'
          : localRepos > 0
            ? `${localRepos} local ${localRepos === 1 ? 'checkout is' : 'checkouts are'} attached.`
            : 'No local repository is attached yet; missions need a local checkout.',
    },
    {
      step: 'notifications',
      ok: notifyOk,
      blocking: false,
      message:
        notificationPermission === 'granted'
          ? 'Desktop notifications are enabled.'
          : notificationPermission === 'denied'
            ? 'Desktop notifications are blocked in system settings; Inbox needs-you alerts still work.'
            : notificationPermission === 'unsupported'
              ? 'This window has no desktop notifications; Inbox needs-you alerts still work.'
              : 'Desktop notifications are off until you enable them.',
    },
    {
      step: 'task',
      ok: true,
      blocking: false,
      message: 'Start with one small task so the board has a first card.',
    },
  ];
}

/** The saved default CLI when it exists in the catalog, else the first installed one. */
export function resolveDefaultCli(catalog: HerdrCliProfile[], saved?: string | null): string {
  if (saved && catalog.some((cli) => cli.id === saved)) return saved;
  return catalog.find((cli) => cli.binaryInstalledLocally)?.id ?? catalog[0]?.id ?? saved ?? 'claude-code';
}

export function defaultFirstTaskTitle(repositoryName?: string): string {
  return repositoryName
    ? `Review ${repositoryName} and list the first improvement`
    : 'Review the repository and list the first improvement';
}

export function notificationPermissionState(): NotificationPermissionState {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}
