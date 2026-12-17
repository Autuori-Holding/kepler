// Pairing a device with a Kepler account: a signed-in device shows the deployment and a one-time code
// (convex/pairing.ts), and the new device types both to sign in (convex/auth.ts). What every client shares about it.

/**
 * Whether an error's text is the deployment refusing this device (convex/lib.ts SIGN_IN): it isn't signed in, or its
 * session no longer belongs to the owner. Every client goes back to its sign-in or pairing screen on it.
 */
export const refusedSignIn = (text: string | null | undefined): boolean => !!text && /^Sign in to Kepler/.test(text);

/**
 * The deployment URL a typed server stands for: a deployment's name as the pairing panel shows it
 * (happy-otter-123), a self-hosted host (convex.example.com) or a full URL. `deploymentUrl` finishes it.
 */
export const typedServer = (input: string): string => {
  const s = input.trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || !s.includes('.') ? s : `https://${s}`;
};

/** A pairing code to show, and when it stops working (convex/pairing.ts start). */
export interface PairingCode {
  code: string;
  expiresAt: number;
}

/**
 * Starts pairing with this device's refresh token as proof (convex/pairing.ts start), from the one place that holds it:
 * the Mac's main process or the phone's account store. A deployment from before the proof refuses the extra argument,
 * and gets the call without it, as it always did.
 */
export async function startPairing(start: (args: { refreshToken?: string }) => Promise<PairingCode>, refreshToken: string): Promise<PairingCode> {
  try {
    return await start({ refreshToken });
  } catch (e) {
    if (!/extra field `refreshToken`/.test(e instanceof Error ? e.message : String(e))) throw e;
    return start({});
  }
}
