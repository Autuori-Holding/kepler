import { describe, expect, it } from 'vitest';
import { inline, outline, parseMarkdown, plainText, previewText, quoteRuns, slackLinkLabels, type OutlineLine } from './markdown';

describe('previewText', () => {
  it('drops Markdown and Slack bold like every other marker, and turns emoji codes into emoji', () => {
    expect(previewText("**Correction on the key:** Kepler shouldn't _hold_ `one`")).toBe("Correction on the key: Kepler shouldn't hold one");
    expect(previewText(':test_tube: TEST review\nrequest')).toBe('🧪 TEST review request');
    expect(previewText('*Brand Designer* @Theo replied')).toBe('Brand Designer @Theo replied');
    expect(previewText('2 * 3 = 6, see [docs](https://x.dev)')).toBe('2 * 3 = 6, see docs');
    expect(previewText('*2-hour provisional update:* Firecrawl pricing page refresh is on track')).toBe('2-hour provisional update: Firecrawl pricing page refresh is on track');
  });
});

describe('agent markdown', () => {
  it('reads headings, bold-line headings, lists and paragraphs', () => {
    const b = parseMarkdown('I stopped.\n\n**What happened**\n- I created `asset-1`\n- fetch failed twice\n\n## Next\n1. **Quickest:** do it\n2. Or wait');
    expect(b.map((x) => x.kind)).toEqual(['p', 'h', 'ul', 'h', 'ol']);
    expect(b[2]).toEqual({ kind: 'ul', items: [[{ kind: 'text', text: 'I created ' }, { kind: 'code', text: 'asset-1' }], [{ kind: 'text', text: 'fetch failed twice' }]] });
    expect(b[4]).toMatchObject({ kind: 'ol', items: [[{ kind: 'bold', text: 'Quickest:' }, { kind: 'text', text: ' do it' }], [{ kind: 'text', text: 'Or wait' }]] });
  });

  it('flattens a reply into a plain preview line', () => {
    expect(plainText('The study is now **13.6 s** long: [x.com/a](https://x.com/a) and \`v2\`')).toBe('The study is now 13.6 s long: x.com/a and v2');
    expect(plainText('- **Quickest:** do it')).toBe('Quickest: do it');
    expect(plainText('*Needs a reply* and **Needs a task**')).toBe('Needs a reply and Needs a task');
  });

  it('reads a pipe table with links of any scheme', () => {
    const [t] = parseMarkdown('| Portrait | Subject |\n| --- | --- |\n| [a-01](lumen://asset/r1?x=1) | Man, 30s |\n| [a-02](lumen://asset/r2) | Woman |');
    expect(t).toEqual({
      kind: 'table',
      head: [[{ kind: 'text', text: 'Portrait' }], [{ kind: 'text', text: 'Subject' }]],
      rows: [
        [[{ kind: 'link', text: 'a-01', url: 'lumen://asset/r1?x=1' }], [{ kind: 'text', text: 'Man, 30s' }]],
        [[{ kind: 'link', text: 'a-02', url: 'lumen://asset/r2' }], [{ kind: 'text', text: 'Woman' }]],
      ],
    });
    expect(plainText('| A | B |\n| --- | --- |\n| [x](lumen://y) | z |')).toBe('A · B x · z');
  });

  it('reads ![caption](url) as an image, including the file refs a Capy Captain writes', () => {
    expect(parseMarkdown('Rendered in a browser.\n\n![Waiting line above the composer](file_00000000000000000000FAKE01)')).toEqual([
      { kind: 'p', parts: [{ kind: 'text', text: 'Rendered in a browser.' }] },
      { kind: 'p', parts: [{ kind: 'image', text: 'Waiting line above the composer', url: 'file_00000000000000000000FAKE01' }] },
    ]);
    expect(inline('see ![](https://x.dev/a.png) and [docs](https://x.dev)')).toEqual([{ kind: 'text', text: 'see ' }, { kind: 'image', text: '', url: 'https://x.dev/a.png' }, { kind: 'text', text: ' and ' }, { kind: 'link', text: 'docs', url: 'https://x.dev' }]);
    expect(plainText('Done. ![The new pill](file_ABC) **ok**')).toBe('Done. The new pill ok');
  });

  it('keeps code fences verbatim and leaves snake_case alone', () => {
    expect(parseMarkdown('```\na **b**\n```')).toEqual([{ kind: 'code', text: 'a **b**' }]);
    expect(inline('session_id: invalid_type')).toEqual([{ kind: 'text', text: 'session_id: invalid_type' }]);
    expect(inline('see [docs](https://x.dev/a) *now*')).toEqual([{ kind: 'text', text: 'see ' }, { kind: 'link', text: 'docs', url: 'https://x.dev/a' }, { kind: 'text', text: ' ' }, { kind: 'bold', text: 'now' }]);
  });

  it('bolds Markdown **text**, Slack *text* and __text__, and keeps italic, quotes, links and math', () => {
    expect(inline('**Needs a reply** and *Needs a task* and __FYI__')).toEqual([
      { kind: 'bold', text: 'Needs a reply' },
      { kind: 'text', text: ' and ' },
      { kind: 'bold', text: 'Needs a task' },
      { kind: 'text', text: ' and ' },
      { kind: 'bold', text: 'FYI' },
    ]);
    expect(inline('2 * 3 = 6, a * b, 3*4 and not*this')).toEqual([{ kind: 'text', text: '2 * 3 = 6, a * b, 3*4 and not*this' }]);
    expect(inline('_hold_ one')).toEqual([{ kind: 'italic', text: 'hold' }, { kind: 'text', text: ' one' }]);
    const quoted = parseMarkdown('> **Bold** and *Opus*\n> next');
    expect(quoted[0]).toEqual({ kind: 'quote', blocks: [{ kind: 'p', parts: [{ kind: 'bold', text: 'Bold' }, { kind: 'text', text: ' and ' }, { kind: 'bold', text: 'Opus' }, { kind: 'text', text: '\nnext' }] }] });
  });
});

describe('quotes', () => {
  const slack = "ah yeah, re lumen:\n\n&gt; Some of Theo's point is fair.\n&gt; It's mostly choices.\n&gt;\n&gt; Where the time goes:\n&gt; • The model. *Opus*\n&gt; • The sandbox. <@U1>\nThanks :fire:";

  it('splits plain text into plain and quoted runs, keeping line breaks and blank quote lines', () => {
    expect(quoteRuns(slack)).toEqual([
      { quote: false, text: 'ah yeah, re lumen:' },
      { quote: true, text: "Some of Theo's point is fair.\nIt's mostly choices.\n\nWhere the time goes:\n• The model. *Opus*\n• The sandbox. <@U1>" },
      { quote: false, text: 'Thanks :fire:' },
    ]);
    expect(quoteRuns('A plain message\nover two lines')).toEqual([{ quote: false, text: 'A plain message\nover two lines' }]);
  });

  it('reads decoded, escaped and double-escaped markers', () => {
    expect(quoteRuns('> one\n&gt; two\n&amp;gt; three\n>four')).toEqual([{ quote: true, text: 'one\ntwo\nthree\nfour' }]);
    expect(quoteRuns('a -> b > c')).toEqual([{ quote: false, text: 'a -> b > c' }]);
  });

  it('quotes the rest of the message after >>>', () => {
    expect(quoteRuns('Before\n&gt;&gt;&gt; quoted\nstill quoted\n\nand this')).toEqual([
      { quote: false, text: 'Before' },
      { quote: true, text: 'quoted\nstill quoted\n\nand this' },
    ]);
    expect(parseMarkdown('Hi\n>>> one\n\ntwo')).toEqual([
      { kind: 'p', parts: [{ kind: 'text', text: 'Hi' }] },
      { kind: 'quote', blocks: [{ kind: 'p', parts: [{ kind: 'text', text: 'one' }] }, { kind: 'p', parts: [{ kind: 'text', text: 'two' }] }] },
    ]);
  });

  it('parses a quote run as one block, with paragraphs, bullets and inline styles inside', () => {
    const b = parseMarkdown('Intro\n&gt; **Bold** line\n&gt; next line\n&gt;\n&gt; - [docs](https://x.dev)\n&gt; • two\nAfter');
    expect(b.map((x) => x.kind)).toEqual(['p', 'quote', 'p']);
    expect(b[1]).toEqual({
      kind: 'quote',
      blocks: [
        { kind: 'p', parts: [{ kind: 'bold', text: 'Bold' }, { kind: 'text', text: ' line\nnext line' }] },
        { kind: 'ul', items: [[{ kind: 'link', text: 'docs', url: 'https://x.dev' }], [{ kind: 'text', text: 'two' }]] },
      ],
    });
  });

  it('leaves > inside code fences alone', () => {
    expect(parseMarkdown('\`\`\`\n> not a quote\n\`\`\`')).toEqual([{ kind: 'code', text: '> not a quote' }]);
  });

  it('drops quote markers from previews', () => {
    expect(plainText(slack)).toBe("ah yeah, re lumen: Some of Theo's point is fair. It's mostly choices. Where the time goes: The model. Opus The sandbox. <@U1> Thanks :fire:");
    expect(previewText('&gt; *Quoted* bit\n&gt;&gt;&gt; more')).toBe('Quoted bit more');
  });
});

describe('outline', () => {
  const lines = (src: string) => outline(src).map((l: OutlineLine) => (l.kind === 'gap' ? '' : l.kind === 'code' ? `${'  '.repeat(l.indent)}| ${l.text}` : `${'  '.repeat(l.indent)}${l.mark ? `${l.mark} ` : ''}${l.parts.map((p) => p.text).join('')}`));

  it('keeps a Capy issue’s steps as written: numbers, nested bullets, a line continuing its step, and the gap after the intro', () => {
    expect(lines(`One-time design tool setup for Send to design (engine#46, merged 0a1b2c3).

1. Go to https://login.example.com/oauth2/register and register an app:
   - Redirect URL: https://agents.example.com/api/auth/callback/design
   - Token endpoint auth method: none
   - Scope: openid email profile offline_access
   Copy the client_id.
2. In a Studio checkout on your Mac, run: bun apps/cli/studio.ts auth org set design (device login, then paste the client_id).
3. After the deploy, click Connect design tool in Lumen. Studio sends need a new session after the template rebuild.
4. Do a first real send and tell Juniper whether it worked.`)).toEqual([
      'One-time design tool setup for Send to design (engine#46, merged 0a1b2c3).',
      '',
      '1. Go to https://login.example.com/oauth2/register and register an app:',
      '  • Redirect URL: https://agents.example.com/api/auth/callback/design',
      '  • Token endpoint auth method: none',
      '  • Scope: openid email profile offline_access',
      '  Copy the client_id.',
      '2. In a Studio checkout on your Mac, run: bun apps/cli/studio.ts auth org set design (device login, then paste the client_id).',
      '3. After the deploy, click Connect design tool in Lumen. Studio sends need a new session after the template rebuild.',
      '4. Do a first real send and tell Juniper whether it worked.',
    ]);
  });

  it('keeps every line break, the numbers a list starts from, deeper nesting, headings and code blocks', () => {
    expect(lines('## Steps\nFirst line\nsecond line\n\n3. three\n  - a\n    - deep\n  - b\n4. four\n   ```\n   pnpm test\n   ```\n\n\nAfter')).toEqual([
      'Steps', 'First line', 'second line', '', '3. three', '  • a', '    • deep', '  • b', '4. four', '  | pnpm test', '', 'After',
    ]);
    expect(outline('## Steps')[0]).toMatchObject({ kind: 'line', head: true });
    expect(outline('**bold** and `code`')[0]).toEqual({ kind: 'line', indent: 0, parts: [{ kind: 'bold', text: 'bold' }, { kind: 'text', text: ' and ' }, { kind: 'code', text: 'code' }] });
  });

  it('continues an item with a line straight after it, and starts a paragraph after a blank line', () => {
    expect(lines('- one\nmore of one\n\nnew paragraph')).toEqual(['• one', '  more of one', '', 'new paragraph']);
  });
});

describe('Slack mrkdwn', () => {
  const p = (text: string) => ({ kind: 'text', text });

  it('draws <url|label> as the label, linked, and a bare <url> as the address', () => {
    expect(parseMarkdown('Draft is in <https://docs.google.com/d/1?a=1|the launch doc>, notes at <https://firecrawl.dev/notes> and *<mailto:mara@example.com|Mara>*', { slack: true })).toEqual([
      { kind: 'p', parts: [p('Draft is in '), { kind: 'link', text: 'the launch doc', url: 'https://docs.google.com/d/1?a=1' }, p(', notes at '), { kind: 'link', text: 'https://firecrawl.dev/notes', url: 'https://firecrawl.dev/notes' }, p(' and *'), { kind: 'link', text: 'Mara', url: 'mailto:mara@example.com' }, p('*')] },
    ]);
  });

  it('leaves mentions, channels and non-web <…> text alone for the app to draw', () => {
    expect(parseMarkdown('ping @Mara Quinn in #team-marketing, a <b> tag and <slack://open|app>', { slack: true })).toEqual([{ kind: 'p', parts: [p('ping @Mara Quinn in #team-marketing, a <b> tag and <slack://open|app>')] }]);
  });

  it('shows the label of a Slack link in previews and plain text', () => {
    expect(previewText('Read <https://firecrawl.dev/blog|the post> *now*')).toBe('Read the post now');
    expect(plainText('Read <https://firecrawl.dev/blog|the post> or <https://firecrawl.dev>')).toBe('Read the post or https://firecrawl.dev');
    expect(slackLinkLabels('Mail <mailto:a@b.c|Mara> or <mailto:a@b.c>, not <@U1>')).toBe('Mail Mara or a@b.c, not <@U1>');
  });

  it('reads the "•" bullets and numbers Slack writes for a list as real lists, between paragraphs', () => {
    const b = parseMarkdown('So when you suggest a post, include the viral post:\n• Look for one with *250+ likes*\n• Add a line on how you\'d adapt it\nHere are a few.\n\n1. Draft goes to legal\n2. Send Monday', { slack: true });
    expect(b).toEqual([
      { kind: 'p', parts: [p('So when you suggest a post, include the viral post:')] },
      { kind: 'ul', items: [[p('Look for one with '), { kind: 'bold', text: '250+ likes' }], [p("Add a line on how you'd adapt it")]] },
      { kind: 'p', parts: [p('Here are a few.')] },
      { kind: 'ol', items: [[p('Draft goes to legal')], [p('Send Monday')]] },
    ]);
  });

  it('reads nested bullets (◦, ▪) as list items', () => {
    expect(parseMarkdown('• one\n    ◦ two\n        ▪ three', { slack: true })).toEqual([{ kind: 'ul', items: [[p('one')], [p('two')], [p('three')]] }]);
  });

  it('keeps line breaks inside a paragraph and reads *bold*, _italic_, code and code blocks', () => {
    expect(parseMarkdown('*Subject:* Orbit\nlaunches _Monday_ at `9:00`\n```\nembargo: 9:00 PT\n```', { slack: true })).toEqual([
      { kind: 'p', parts: [{ kind: 'bold', text: 'Subject:' }, p(' Orbit\nlaunches '), { kind: 'italic', text: 'Monday' }, p(' at '), { kind: 'code', text: '9:00' }] },
      { kind: 'code', text: 'embargo: 9:00 PT' },
    ]);
  });

  it('reads a quote as its own block, with a list inside and the reply after it', () => {
    expect(parseMarkdown('Two notes:\n&gt; The press kit is missing\n&gt; • the fact sheet\nThat one is on me.', { slack: true })).toEqual([
      { kind: 'p', parts: [p('Two notes:')] },
      { kind: 'quote', blocks: [{ kind: 'p', parts: [p('The press kit is missing')] }, { kind: 'ul', items: [[p('the fact sheet')]] }] },
      { kind: 'p', parts: [p('That one is on me.')] },
    ]);
    expect(parseMarkdown('Run of show:\n\n> 1. Intro\n> 2. Demo\n\nThoughts?', { slack: true })).toEqual([
      { kind: 'p', parts: [p('Run of show:')] },
      { kind: 'quote', blocks: [{ kind: 'ol', items: [[p('Intro')], [p('Demo')]] }] },
      { kind: 'p', parts: [p('Thoughts?')] },
    ]);
  });

  it('leaves "#" lines, **bold** lines and pipe tables as text, the way Slack shows them', () => {
    expect(parseMarkdown('# not a heading\n**Not a heading**\n| a | b |\n| --- | --- |', { slack: true }).map((x) => x.kind)).toEqual(['p']);
    expect(parseMarkdown('# a heading\n**A heading**').map((x) => x.kind)).toEqual(['h', 'h']);
  });
});

