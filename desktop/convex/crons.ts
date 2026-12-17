import { cronJobs } from 'convex/server';
import { internal } from './_generated/api';

const crons = cronJobs();

// Each connection syncs on its own chain (integrations.ts scheduleTick) and the Captain poll on its own; this only
// restarts one that stopped, so a deployment with nothing connected makes 6 calls an hour.
crons.interval('keep syncs and Captain polls going', { minutes: 10 }, internal.integrations.keepSyncing, {});

// Reads where each issue In flight lists really stands in Capy, for both apps, and closes finished ones (reconcile.ts),
// dry unless KEPLER_RECONCILE is on: 144 runs a day whether or not an app is open.
crons.interval('check In flight issues against Capy', { minutes: 10 }, internal.reconcile.check, {});

export default crons;
