#!/usr/bin/env node
// One-shot setup of a local Kepler server for the er0s repository. Safe to run again.
//   node scripts/er0sSetup.mjs --repo <path of an er0s worktree> [--url http://127.0.0.1:3917]
// The owner password is generated once and kept in ~/.vdo/er0s-owner.pw (owner-only); it is never printed.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = `${flag('--url', 'http://127.0.0.1:3917').replace(/\/$/, '')}/api/v1`;
const repoPath = flag('--repo');
if (!repoPath) {
  console.error('Missing --repo <path of an er0s worktree>.');
  process.exit(2);
}

const OWNER_EMAIL = 'owner@kepler.local';
const dir = join(homedir(), '.vdo');
const pwFile = join(dir, 'er0s-owner.pw');
mkdirSync(dir, { recursive: true, mode: 0o700 });

// Sonnet writes the code and Opus reviews: both run through Claude Code, so every vertical is bound to it.
const VERTICALS = [
  'v01-architecture', 'v02-backend', 'v03-frontend', 'v04-security', 'v05-devops', 'v06-database',
  'v07-qa', 'v08-ai-agents', 'v09-code-review', 'v10-product-ux', 'v11-documentation', 'v12-release',
];

async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${data.error ?? 'request failed'}`);
  return data;
}

const status = await call('/auth/status');
if (!status.claimed) {
  const password = `Kp-${randomBytes(12).toString('hex')}-Aa1!`;
  writeFileSync(pwFile, `${password}\n`, { mode: 0o600 });
  chmodSync(pwFile, 0o600);
  await call('/auth/claim', {
    method: 'POST',
    body: { email: OWNER_EMAIL, name: 'Kepler Owner', password, organizationName: 'er0s' },
  });
  console.log('Owner account created.');
}
if (!existsSync(pwFile)) {
  console.error(`The workspace already has an owner but ${pwFile} is missing: sign in once from the browser.`);
  process.exit(1);
}
const { token } = await call('/auth/login', {
  method: 'POST',
  body: { email: OWNER_EMAIL, password: readFileSync(pwFile, 'utf8').trim() },
});

const { projects = [] } = await call('/projects', { token });
let project = projects.find((p) => p.key === 'ER0S');
if (!project) {
  ({ project } = await call('/projects', {
    method: 'POST',
    token,
    body: { name: 'er0s', key: 'ER0S', environment: 'development' },
  }));
}
const { repository } = await call('/repositories/attach-local', {
  method: 'POST',
  token,
  body: { projectId: project.id, localPath: repoPath, name: 'er0s_harness' },
});
for (const verticalId of VERTICALS) {
  await call('/autonomous/herdr/vertical-binding', { method: 'PATCH', token, body: { verticalId, cliId: 'claude-code' } });
}
// Specialist skills per vertical: the same table the server seeds, plus the er0s extras.
const skillMap = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/server/brain/specialistSkills/verticalSkills.json'), 'utf8'),
);
const { skills: knownSkills = [] } = await call('/governor/skills', { token });
const known = new Set(knownSkills.map((skill) => skill.slug));
let skillCount = 0;
for (const verticalId of new Set([...Object.keys(skillMap.base), ...Object.keys(skillMap.er0s)])) {
  const wanted = [...new Set([...(skillMap.base[verticalId] ?? []), ...(skillMap.er0s[verticalId] ?? [])])];
  const missing = wanted.filter((slug) => !known.has(slug));
  if (missing.length) {
    console.error(`${verticalId}: skills not in this server's catalog (old server?): ${missing.join(', ')}. Restart the server from this branch.`);
    process.exit(1);
  }
  await call(`/verticals/${verticalId}`, { method: 'PATCH', token, body: { assignedSkillSlugs: wanted } });
  skillCount += wanted.length;
}
console.log(`Project ${project.id}, repository ${repository.id} -> ${repository.localPath}, ${VERTICALS.length} verticals bound to claude-code, ${skillCount} skill assignments.`);
