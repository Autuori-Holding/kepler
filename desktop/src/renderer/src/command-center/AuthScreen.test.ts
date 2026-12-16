import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AuthScreen } from './AuthScreen';
import type { AuthStatus } from '../../../shared/commandCenter';

function renderAuth(status: Partial<AuthStatus> = {}): string {
  return renderToStaticMarkup(
    createElement(AuthScreen, {
      authStatus: { claimed: true, organizationName: 'Acme', erosConfigured: false, ...status },
      inviteToken: '',
      onAuthenticated: () => undefined,
    }),
  );
}

describe('AuthScreen enterprise SSO', () => {
  it('lists every configured provider as a sign-in choice and hides unconfigured providers', () => {
    const html = renderAuth({
      oidcProviders: [
        { id: 'github', label: 'GitHub Enterprise', configured: true },
        { id: 'google', label: 'Google Workspace', configured: true },
        { id: 'okta', label: 'Okta', configured: true },
      ],
    });
    expect(html).toContain('aria-label="Sign in with GitHub Enterprise"');
    expect(html).toContain('aria-label="Sign in with Google Workspace"');
    expect(html).toContain('aria-label="Sign in with Okta"');
    expect(html).toContain('Or continue with enterprise single sign-on');
  });

  it('does not offer enterprise SSO when no provider is configured', () => {
    const html = renderAuth({
      oidcProviders: [{ id: 'okta', label: 'Okta', configured: false }],
    });
    expect(html).not.toContain('aria-label="Sign in with Okta"');
    expect(html).not.toContain('Enterprise SSO');
    expect(html).not.toContain('enterprise single sign-on');
    expect(html).toContain('No enterprise SSO providers are configured');
  });
});
