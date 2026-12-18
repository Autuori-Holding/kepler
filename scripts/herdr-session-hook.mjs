#!/usr/bin/env node
// Thin Herdr session hook for Hub phase A. Usage:
//   node scripts/herdr-session-hook.mjs start
//   node scripts/herdr-session-hook.mjs heartbeat
//   node scripts/herdr-session-hook.mjs end
//   node scripts/herdr-session-hook.mjs run      (start, heartbeat every 30 s, end on exit)
// Environment: KEPLER_CONTROL_PLANE_URL, KEPLER_TOKEN, HERDR_PANE_ID, HERDR_AGENT_NAME,
// KEPLER_PROJECT_ID, HERDR_CLI_ID, KEPLER_MODEL, KEPLER_AGENT_REGISTRATION_ID,
// HERDR_WORKING_DIRECTORY, HERDR_STATE, KEPLER_HEARTBEAT_MS (default 30000).
const base = (process.env.KEPLER_CONTROL_PLANE_URL || 'http://127.0.0.1:18080').replace(/\/+$/, '');
const token = process.env.KEPLER_TOKEN || process.env.KEPLER_API_TOKEN || '';
const pane = process.env.HERDR_PANE_ID || '';
const action = process.argv[2] || '';

if (!token) {
  console.error('KEPLER_TOKEN is required');
  process.exit(2);
}
if (!pane) {
  console.error('HERDR_PANE_ID is required');
  process.exit(2);
}

async function call(method, path, body) {
  const response = await fetch(`${base}/api/v1/herdr/sessions${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

const state = process.env.HERDR_STATE || 'working';
const startBody = {
  paneId: pane,
  name: process.env.HERDR_AGENT_NAME || undefined,
  projectId: process.env.KEPLER_PROJECT_ID || undefined,
  cliId: process.env.HERDR_CLI_ID || undefined,
  model: process.env.KEPLER_MODEL || undefined,
  agentRegistrationId: process.env.KEPLER_AGENT_REGISTRATION_ID || undefined,
  workingDirectory: process.env.HERDR_WORKING_DIRECTORY || undefined,
  state,
};

async function beat() {
  return call('POST', `/${encodeURIComponent(pane)}/heartbeat`, {
    state: process.env.HERDR_STATE || 'working',
    model: process.env.KEPLER_MODEL || undefined,
  });
}

async function end() {
  return call('POST', `/${encodeURIComponent(pane)}/end`, {
    state: process.env.HERDR_STATE === 'done' ? 'done' : undefined,
  });
}

if (action === 'start') {
  console.log(JSON.stringify(await call('POST', '', startBody)));
} else if (action === 'heartbeat') {
  console.log(JSON.stringify(await beat()));
} else if (action === 'end') {
  console.log(JSON.stringify(await end()));
} else if (action === 'run') {
  console.log(JSON.stringify(await call('POST', '', startBody)));
  const interval = Math.max(5000, Number(process.env.KEPLER_HEARTBEAT_MS || 30000));
  const timer = setInterval(() => {
    void beat().catch((error) => console.error(String(error)));
  }, interval);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    try {
      console.log(JSON.stringify(await end()));
    } catch (error) {
      console.error(String(error));
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  // The Herdr pane closing ends stdin or the process; keep the timer alive until a signal.
} else {
  console.error('Usage: herdr-session-hook.mjs start|heartbeat|end|run');
  process.exit(2);
}
