/** What a person needs from an order before approving it. The dispatcher still receives the full text. */
export interface PlanOrder {
  goal: string;
  files: string[];
  verify: string;
  vertical: string;
  text: string;
}

export function readOrder(text: string): PlanOrder {
  const frontmatter = /^\s*---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const field = (name: string): string => new RegExp(`^${name}:[ \\t]*(.+)$`, 'm').exec(frontmatter)?.[1]?.trim() ?? '';
  const list = /^files:[ \t]*\n((?:[ \t]*-[ \t]+.+\n?)+)/m.exec(frontmatter)?.[1] ?? '';
  return {
    goal: /^GOAL:[ \t]*(.+)$/m.exec(text)?.[1]?.trim() ?? '',
    files: [...list.matchAll(/-[ \t]+(.+)/g)].map((match) => match[1]!.trim()),
    verify: field('verify'),
    vertical: field('vertical'),
    text: text.trim(),
  };
}

/** The reply without the orders the plan card already shows. Other code blocks stay. */
export function withoutOrderBlocks(reply: string): string {
  return reply
    .replace(/^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm, (block, _fence, body: string) =>
      readOrder(body).goal && /^\s*---\n/.test(body) ? '' : block,
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
