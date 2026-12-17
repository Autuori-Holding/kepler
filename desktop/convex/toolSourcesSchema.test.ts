// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { storableSchema } from './toolSources';

vi.mock('@private/convex', () => ({ default: {} }));

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

/** tools/list exactly as a server built on the official TypeScript MCP SDK (1.32) answers it: zod schemas carry `$schema`. */
const SDK_TOOLS = [
  { name: 'search', description: 'Search the team handbook.', inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } }, annotations: { readOnlyHint: true }, execution: { taskSupport: 'forbidden' } },
  { name: 'delete_page', description: 'Deletes a handbook page.', inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, execution: { taskSupport: 'forbidden' } },
  { name: 'admin_reset', description: 'Resets the handbook.', inputSchema: { type: 'object', properties: {} }, execution: { taskSupport: 'forbidden' } },
];
let listed: unknown[];

beforeEach(() => {
  listed = SDK_TOOLS;
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
  vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const m = JSON.parse(String(init?.body));
    if (m.id === undefined) return new Response(null, { status: 202 });
    const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'handbook', version: '1.0.0' } } : { tools: listed };
    return new Response(JSON.stringify({ result, jsonrpc: '2.0', id: m.id }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('a server built on the official MCP SDKs', () => {
  it('connects, though its tool schemas carry $schema, which Convex won’t store', async () => {
    const t = convexTest(schema, modules);
    const id = await t.action(api.toolSources.connect, { name: 'Handbook', url: 'https://handbook.example.com/mcp', token: 'handbook-token' });
    const row = await t.run((ctx) => ctx.db.get(id));
    expect(row!.tools.map((x) => [x.name, x.auto])).toEqual([['search', false], ['delete_page', false], ['admin_reset', false]]);
    expect(row!.tools[0]!.inputSchema).toEqual({ type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } });
    expect(row!.tools[1]!.inputSchema).toEqual({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] });
    await t.action(api.toolSources.setTools, { id, tools: ['search'], auto: ['search'] });
    expect((await t.run((ctx) => ctx.db.get(id)))!.tools.map((x) => [x.name, x.auto])).toEqual([['search', true]]);
  });

  it('keeps a schema that still can’t be stored as one that takes any argument, so it counts as able to send text out', async () => {
    listed = [{ name: 'get', inputSchema: { type: 'object', properties: { q: { $ref: '#/$defs/q' } }, $defs: { q: { type: 'number' } } }, annotations: { readOnlyHint: true } }];
    const t = convexTest(schema, modules);
    const id = await t.action(api.toolSources.connect, { name: 'Refs', url: 'https://refs.example.com/mcp', token: '' });
    expect((await t.run((ctx) => ctx.db.get(id)))!.tools).toMatchObject([{ name: 'get', auto: false, inputSchema: { type: 'object', additionalProperties: true } }]);
  });
});

describe('storableSchema', () => {
  it('drops $schema, $id and $comment at any depth and keeps everything else', () => {
    expect(storableSchema({ $schema: 'x', $id: 'y', type: 'object', properties: { a: { $comment: 'c', type: 'array', items: [{ $schema: 'x', type: 'string' }] } } })).toEqual({ type: 'object', properties: { a: { type: 'array', items: [{ type: 'string' }] } } });
    expect(storableSchema({ type: 'object', properties: { 'naïve': { type: 'string' } } })).toEqual({ type: 'object', additionalProperties: true });
    expect(storableSchema(undefined)).toBeUndefined();
  });
});
