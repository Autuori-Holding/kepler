import { describe, expect, it } from 'vitest';
import { adoptRuntimeCredential, isLoopbackControlPlane, runtimeCredentialPath } from './controlPlaneCredential';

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
  it('takes the credential created at login instead of the stale copy in the env file', () => {
    const target = env({ KEPLER_CONTROL_PLANE_URL: 'http://127.0.0.1:18080', KEPLER_DESKTOP_CREDENTIAL: 'stale' });
    expect(adoptRuntimeCredential(target, reader('live\n'))).toBe('live');
    expect(target.KEPLER_DESKTOP_CREDENTIAL).toBe('live');
  });

  it('keeps the configured credential when the control plane is remote', () => {
    const target = env({ KEPLER_CONTROL_PLANE_URL: 'https://kepler.example.com', KEPLER_DESKTOP_CREDENTIAL: 'remote' });
    expect(adoptRuntimeCredential(target, reader('live'))).toBeNull();
    expect(target.KEPLER_DESKTOP_CREDENTIAL).toBe('remote');
  });

  it('does nothing without a runtime file, an empty one, or a control plane', () => {
    const noFile = env({ KEPLER_CONTROL_PLANE_URL: 'http://127.0.0.1:18080', KEPLER_DESKTOP_CREDENTIAL: 'stale' });
    expect(adoptRuntimeCredential(noFile, reader(null))).toBeNull();
    expect(noFile.KEPLER_DESKTOP_CREDENTIAL).toBe('stale');

    const empty = env({ KEPLER_CONTROL_PLANE_URL: 'http://127.0.0.1:18080', KEPLER_DESKTOP_CREDENTIAL: 'stale' });
    expect(adoptRuntimeCredential(empty, reader('  \n'))).toBeNull();
    expect(empty.KEPLER_DESKTOP_CREDENTIAL).toBe('stale');

    const local = env({ KEPLER_DESKTOP_CREDENTIAL: 'only-credential' });
    expect(adoptRuntimeCredential(local, reader('live'))).toBeNull();
    expect(local.KEPLER_DESKTOP_CREDENTIAL).toBe('only-credential');
  });
});
