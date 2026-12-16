import { describe, expect, it } from 'vitest';
import { adoptRuntimeCredential, controlPlaneAuthOrigin, isAuthPath, isDesktopToolsPath, isLoopbackControlPlane, isStorePath, isTasksOrRoutinesPath, runtimeCredentialPath } from './controlPlaneCredential';

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ XDG_RUNTIME_DIR: '/run/user/1000', ...extra });
const reader = (value: string | null) => () => value;

describe('isLoopbackControlPlane', () => {
  it('recognises this machine, in every spelling start-local.sh can produce', () => {
    expect(isLoopbackControlPlane('http://127.0.0.1:18080')).toBe(true);
    expect(isLoopbackControlPlane('http://localhost:18080')).toBe(true);
    expect(isLoopbackControlPlane('http://[::1]:18080')).toBe(true);
    expect(isLoopbackControlPlane(' http://127.0.0.1:18080/ ')).toBe(true);
  });

  it('leaves a control plane on another machine to the configured credential', () => {
    expect(isLoopbackControlPlane('https://kepler.example.com')).toBe(false);
    expect(isLoopbackControlPlane('https://10.0.0.4:18080')).toBe(false);
    expect(isLoopbackControlPlane('')).toBe(false);
    expect(isLoopbackControlPlane(undefined)).toBe(false);
    expect(isLoopbackControlPlane('not a url')).toBe(false);
  });
});

describe('runtimeCredentialPath', () => {
  it('sits beside the runtime directory the API writes', () => {
    expect(runtimeCredentialPath(env())).toBe('/run/user/1000/kepler/credential');
  });
});

describe('adoptRuntimeCredential', () => {
  it('fills the credential created at login when the launch carried none', () => {
    const target = env({ KEPLER_CONTROL_PLANE_URL: 'http://127.0.0.1:18080' });
    expect(adoptRuntimeCredential(target, reader('live\n'))).toBe('live');
    expect(target.KEPLER_DESKTOP_CREDENTIAL).toBe('live');
  });

  it('keeps a credential the launch already has, so a second local control plane still works', () => {
    const target = env({ KEPLER_CONTROL_PLANE_URL: 'http://127.0.0.1:8080', KEPLER_DESKTOP_CREDENTIAL: 'chosen' });
    expect(adoptRuntimeCredential(target, reader('live'))).toBeNull();
    expect(target.KEPLER_DESKTOP_CREDENTIAL).toBe('chosen');
  });

  it('keeps the configured credential when the control plane is remote', () => {
    const target = env({ KEPLER_CONTROL_PLANE_URL: 'https://kepler.example.com', KEPLER_DESKTOP_CREDENTIAL: 'remote' });
    expect(adoptRuntimeCredential(target, reader('live'))).toBeNull();
    expect(target.KEPLER_DESKTOP_CREDENTIAL).toBe('remote');
  });

  it('does nothing without a runtime file, with an empty one, or without a control plane', () => {
    const noFile = env({ KEPLER_CONTROL_PLANE_URL: 'http://127.0.0.1:18080' });
    expect(adoptRuntimeCredential(noFile, reader(null))).toBeNull();
    expect(noFile.KEPLER_DESKTOP_CREDENTIAL).toBeUndefined();

    const empty = env({ KEPLER_CONTROL_PLANE_URL: 'http://127.0.0.1:18080', KEPLER_DESKTOP_CREDENTIAL: '  ' });
    expect(adoptRuntimeCredential(empty, reader('  \n'))).toBeNull();
    expect(empty.KEPLER_DESKTOP_CREDENTIAL).toBe('  ');

    const local = env({ KEPLER_DESKTOP_CREDENTIAL: '' });
    expect(adoptRuntimeCredential(local, reader('live'))).toBeNull();
    expect(local.KEPLER_DESKTOP_CREDENTIAL).toBe('');
  });
});

describe('controlPlaneAuthOrigin', () => {
  it('returns the origin of a configured control plane, local or remote', () => {
    expect(controlPlaneAuthOrigin(env({ KEPLER_CONTROL_PLANE_URL: 'http://127.0.0.1:18080' }))).toBe('http://127.0.0.1:18080');
    expect(controlPlaneAuthOrigin(env({ KEPLER_CONTROL_PLANE_URL: 'https://kepler.example.com/base/' }))).toBe('https://kepler.example.com');
  });

  it('stays out of the way when nothing usable is configured', () => {
    expect(controlPlaneAuthOrigin(env())).toBeNull();
    expect(controlPlaneAuthOrigin(env({ KEPLER_CONTROL_PLANE_URL: '  ' }))).toBeNull();
    expect(controlPlaneAuthOrigin(env({ KEPLER_CONTROL_PLANE_URL: 'not a url' }))).toBeNull();
    expect(controlPlaneAuthOrigin(env({ KEPLER_CONTROL_PLANE_URL: 'ftp://127.0.0.1:18080' }))).toBeNull();
  });
});

describe('isAuthPath', () => {
  it('matches the sign-in surface and nothing else', () => {
    expect(isAuthPath('/auth/status')).toBe(true);
    expect(isAuthPath('/auth/login')).toBe(true);
    expect(isAuthPath('/auth/oidc/start/github')).toBe(true);
    expect(isAuthPath('/projects')).toBe(false);
    expect(isAuthPath('/authentication/status')).toBe(false);
    expect(isAuthPath('/brain/sessions')).toBe(false);
  });
});

describe('isStorePath', () => {
  it('matches the MCP, plugin and hook store roots and nothing else', () => {
    expect(isStorePath('/store/mcp')).toBe(true);
    expect(isStorePath('/store/mcp/mcp-abc12345')).toBe(true);
    expect(isStorePath('/store/mcp/mcp-abc12345/secret')).toBe(true);
    expect(isStorePath('/store/mcp/mcp-abc12345/probe')).toBe(true);
    expect(isStorePath('/store/plugins')).toBe(true);
    expect(isStorePath('/store/plugins/plg-abc12345')).toBe(true);
    expect(isStorePath('/store/plugins/plg-abc12345/secret')).toBe(true);
    expect(isStorePath('/store/hooks')).toBe(true);
    expect(isStorePath('/store/hooks/hook-abc12345')).toBe(true);
    expect(isStorePath('/store/marketplace/search')).toBe(false);
    expect(isStorePath('/store/marketplace/install-skill')).toBe(false);
    expect(isStorePath('/store')).toBe(false);
    expect(isStorePath('/store/mcp-servers')).toBe(false);
    expect(isStorePath('/storex/mcp')).toBe(false);
    expect(isStorePath('/projects')).toBe(false);
  });
});

describe('isTasksOrRoutinesPath', () => {
  it('matches the card and routine surface and nothing else', () => {
    expect(isTasksOrRoutinesPath('/tasks')).toBe(true);
    expect(isTasksOrRoutinesPath('/tasks/abc-123')).toBe(true);
    expect(isTasksOrRoutinesPath('/routines')).toBe(true);
    expect(isTasksOrRoutinesPath('/routines')).toBe(true);
    expect(isTasksOrRoutinesPath('/routines/abc/runs/def/launch')).toBe(true);
    expect(isTasksOrRoutinesPath('/routines/away')).toBe(true);
    expect(isTasksOrRoutinesPath('/tasks-archive')).toBe(false);
    expect(isTasksOrRoutinesPath('/projects')).toBe(false);
    expect(isTasksOrRoutinesPath('/runs/abc/tasks')).toBe(false);
  });
});

describe('isDesktopToolsPath', () => {
  it('matches the local tools surface and nothing else', () => {
    expect(isDesktopToolsPath('/desktop/tools')).toBe(true);
    expect(isDesktopToolsPath('/desktop/tools/docker')).toBe(true);
    expect(isDesktopToolsPath('/desktop/tools/docker/abc/logs')).toBe(true);
    expect(isDesktopToolsPath('/desktop/tools-archive')).toBe(false);
    expect(isDesktopToolsPath('/desktop/session')).toBe(false);
    expect(isDesktopToolsPath('/projects')).toBe(false);
  });
});
