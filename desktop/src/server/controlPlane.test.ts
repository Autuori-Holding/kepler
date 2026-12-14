import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  controlPlaneConfig,
  getDesktopToken,
  resetControlPlaneTokenCache,
} from './controlPlane';

const BASE_URL = 'http://127.0.0.1:7717';
const CREDENTIAL = 'desktop-credential-6c1f0e';
function configureEnv(url: string | null = BASE_URL, credential: string | null = CREDENTIAL): void {
  vi.stubEnv('KEPLER_CONTROL_PLANE_URL', url ?? '');
  vi.stubEnv('KEPLER_DESKTOP_CREDENTIAL', credential ?? '');
}

describe('control plane client', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetControlPlaneTokenCache();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetControlPlaneTokenCache();
  });

  it('is not configured when either variable is missing, and calls nothing', async () => {
    configureEnv(null, null);
    expect(controlPlaneConfig()).toBeNull();
    expect(await getDesktopToken()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    configureEnv(BASE_URL, null);
    expect(controlPlaneConfig()).toBeNull();
    configureEnv(null, CREDENTIAL);
    expect(controlPlaneConfig()).toBeNull();

    configureEnv('   ', '   ');
    expect(controlPlaneConfig()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });



});
