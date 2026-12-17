// Kepler's own accounts, with Convex Auth: one owner per deployment, signed in with a code instead of a password.
//
// Every device signs in the same way, with the deployment's URL and one code (pairing.ts `redeem` decides which kind):
// - the claim code, which `pnpm run setup` mints and prints (claim.ts keeps only its hash), creates the owner on a
//   deployment that has none, and signs a device in as the owner once, so a re-minted claim code is the way back in with
//   every device lost. It lasts an hour, and unless setup ran with --no-confirm the device waits until the owner says yes
//   in the setup terminal: until then the sign-in fails with a ClaimWait (src/shared/claim.ts), and no session exists;
// - a pairing code, which a signed-in device shows (Settings → Devices → Pair a device), signs one more device in.
// A deployment without a claim code can't be claimed, unless it's an open development deployment (lib.ts devOpen).
// A claim code is 32 random bytes, so wrong guesses aren't counted: a lockout couldn't protect it, and would only let a
// stranger who knows the deployment's URL keep its owner from claiming it.
// lib.ts's wrappers accept only the owner's session.
import { ConvexCredentials } from '@convex-dev/auth/providers/ConvexCredentials';
import { convexAuth } from '@convex-dev/auth/server';
import { ConvexError } from 'convex/values';
import { internal } from './_generated/api';
import type { MutationCtx } from './_generated/server';

const code = ConvexCredentials({
  id: 'code',
  authorize: async (params, ctx) => {
    const text = (key: string) => (typeof params[key] === 'string' ? { [key]: params[key] as string } : {});
    const r = await ctx.runMutation(internal.pairing.redeem, {
      code: typeof params.code === 'string' ? params.code : '',
      ...text('name'),
      ...text('device'),
      ...text('platform'),
      ...text('request'),
    });
    if ('wait' in r) throw new ConvexError({ ...r.wait });
    if ('error' in r) throw new ConvexError(r.error);
    return { userId: r.userId };
  },
});

const DAY = 24 * 60 * 60_000;


export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [code],
  // A desktop app signs in once: a device stays signed in for a year, or until it goes 90 days without a refresh.
  session: { totalDurationMs: 365 * DAY, inactiveDurationMs: 90 * DAY },
  callbacks: {
    beforeSessionCreation: async (ctx, { userId }) => {
      const owner = await (ctx as unknown as MutationCtx).db.query('owner').first();
      if (owner?.userId !== userId) throw new ConvexError('Only this Kepler’s owner can sign in.');
    },
  },
});
