// Loads the mockup's sample week into the local Convex deployment (wipes existing data).
// Set KEPLER_SEED_NOW to an ISO time to seed as if it were that moment.
import { execFileSync } from 'node:child_process';

const d = process.env.KEPLER_SEED_NOW ? new Date(process.env.KEPLER_SEED_NOW) : new Date();
const pad = (n) => String(n).padStart(2, '0');
const args = {
  today: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
  nowMin: d.getHours() * 60 + d.getMinutes(),
  now: d.getTime(),
};
execFileSync('npx', ['convex', 'run', 'seed:run', JSON.stringify(args)], { stdio: 'inherit' });
