import { ConvexError, v } from 'convex/values';
import { fromKey, weekday } from '../src/shared/time';
import { DEFAULT_TAGS, type Status } from '../src/shared/types';
import type { Id } from './_generated/dataModel';
import { internalMutation } from './_generated/server';
import { devOpen } from './lib';

declare const process: { env: Record<string, string | undefined> };

interface Opts {
  status?: Status;
  priority?: number;
  tags?: string[];
  length?: number;
  day?: string;
  sessionId?: Id<'sessions'>;
  due?: string;
  link?: string;
  notes?: string;
  checklist?: { text: string; done: boolean }[];
}

/**
 * Development only: wipes everything and loads the mockup's sample week around `today`.
 * Run it with `pnpm seed`. It runs only on an open development deployment (KEPLER_DEV_OPEN=1 on a local backend,
 * lib.ts devOpen), which keeps it away from a real one.
 */
export const run = internalMutation({
  args: { today: v.string(), nowMin: v.number(), now: v.optional(v.number()) },
  handler: async (ctx, { today, nowMin, now = Date.now() }) => {
    if (!devOpen()) throw new ConvexError('Seeding is for local development. Set KEPLER_DEV_OPEN=1 on a local backend to use it.');
    for (const t of await ctx.db.query('tasks').collect()) await ctx.db.delete(t._id);
    for (const s of await ctx.db.query('sessions').collect()) await ctx.db.delete(s._id);
    for (const g of await ctx.db.query('tags').collect()) await ctx.db.delete(g._id);
    for (const c of await ctx.db.query('counters').collect()) await ctx.db.delete(c._id);
    for (const g of DEFAULT_TAGS) await ctx.db.insert('tags', g);

    let num = 0;
    const created = now - 864e5 * 4;
    const T = async (title: string, o: Opts = {}) => {
      const status = o.status ?? 'todo';
      await ctx.db.insert('tasks', {
        num: ++num,
        title,
        notes: o.notes ?? '',
        status,
        priority: o.priority ?? 0,
        tags: o.tags ?? [],
        length: o.length ?? 60,
        day: o.day,
        sessionId: o.sessionId,
        due: o.due,
        link: o.link ?? '',
        checklist: o.checklist ?? [],
        createdAt: created,
        updatedAt: created,
        completedAt: status === 'done' ? now : undefined,
      });
    };
    const B = (day: string, start: number, end: number, title = '', tag?: string) =>
      ctx.db.insert('sessions', { day, start, end, title, tag });
    const H = (h: number, m = 0) => h * 60 + m;
    const base = fromKey(today);
    const wd = (n: number) => weekday(n, base);
    const cs = nowMin >= H(8, 30) && nowMin <= H(17, 30) ? Math.floor(nowMin / 30) * 30 - 60 : H(12);
    const [p1, p2, p3, p4, td, n1, n2, n3, n4] = [wd(-1), wd(-2), wd(-3), wd(-4), today, wd(1), wd(2), wd(3), wd(4)];

    let b = await B(p4, H(10), H(12), 'Pricing page session', 'website');
    await T('Pricing hero layout', { status: 'done', tags: ['website'], sessionId: b, priority: 2 });
    await T('Plan comparison table', { status: 'done', tags: ['website'], sessionId: b });
    b = await B(p4, H(14), H(15));
    await T('OG images for launch week', { status: 'done', tags: ['social'], sessionId: b });
    b = await B(p3, H(9, 30), H(11));
    await T('Docs sidebar icons', { status: 'done', tags: ['docs'], sessionId: b, length: 90 });
    b = await B(p3, H(13), H(15), 'Brand session', 'brand');
    await T('Logo lockup variants', { status: 'done', tags: ['brand'], sessionId: b });
    await T('Brand color tokens audit', { status: 'review', tags: ['brand'], sessionId: b, notes: 'Shared in #design. Waiting on feedback before the token rename.' });
    b = await B(p2, H(10), H(11, 30));
    await T('Blog cover template', { tags: ['social'], sessionId: b, length: 90, priority: 3 });
    b = await B(p2, H(15), H(16));
    await T('Dashboard empty states feedback', { status: 'done', tags: ['website'], sessionId: b });
    b = await B(p1, H(9), H(12), 'Redesign session', 'website');
    await T('Nav redesign explorations', { status: 'done', tags: ['website'], sessionId: b, length: 90 });
    await T('Footer link cleanup', { tags: ['website'], sessionId: b, length: 30 });
    await T('Mobile menu states', { status: 'done', tags: ['website'], sessionId: b });
    b = await B(p1, H(14), H(14, 30));
    await T('Export launch assets for X', { status: 'done', tags: ['social'], sessionId: b, length: 30 });
    if (cs - 180 >= H(7)) {
      b = await B(td, cs - 180, cs - 90);
      await T('Docs code block styles', { status: 'done', tags: ['docs'], sessionId: b, length: 90 });
    }
    b = await B(td, cs, cs + 120, 'Redesign session', 'website');
    await T('Pricing FAQ accordion', {
      status: 'progress',
      tags: ['website'],
      sessionId: b,
      priority: 2,
      link: 'https://www.figma.com/design/pricing-v3',
      notes: 'Match the plan cards. Keep motion under 200ms.',
      checklist: [
        { text: 'Collapsed and expanded states', done: true },
        { text: 'Mobile spacing', done: false },
        { text: 'Hand off to eng', done: false },
      ],
    });
    await T('Hover states for plan cards', { tags: ['website'], sessionId: b, length: 45, priority: 3 });
    b = await B(td, cs + 150, cs + 210);
    await T('Slack emoji pack', { tags: ['brand'], sessionId: b, priority: 4 });
    await T('Send weekly design update', { day: td, length: 15 });
    b = await B(n1, H(10), H(12, 30));
    await T('Launch week landing page', { tags: ['website'], sessionId: b, length: 150, priority: 1, due: n3, link: 'https://www.figma.com/design/launch-week' });
    await T('Review case study drafts', { tags: ['social'], day: n1, length: 30 });
    await B(n2, H(10), H(11, 30), 'Docs session', 'docs');
    await T('Social templates for case studies', { tags: ['social'], length: 120, priority: 2, due: n4 });
    await T('Careers page photography direction', { tags: ['brand'], priority: 3 });
    await T('Update favicon set', { tags: ['website'], length: 30, priority: 4 });
    await T('Explore 3D hero illustration', { status: 'backlog', tags: ['website'], length: 120 });
    await T('Icon set v2', { status: 'backlog', tags: ['brand'], length: 240 });
    await T('Dark mode for docs', { status: 'backlog', tags: ['docs'], length: 180 });
    await T('Halloween banner', { status: 'canceled', tags: ['social'] });
    await ctx.db.insert('counters', { name: 'tasks', value: num });
    return { tasks: num };
  },
});
