import { describe, expect, it } from 'vitest';
import { fieldsInMarkup, tagCallsInText, toolCallsInText, withoutToolCalls } from './toolCallText';

// The reply Kepler Agent saved on Nov 30 when Claude Sonnet 5.5 on the house route (text only) wrote its own tool-call
// markup instead of a JSON step: four getTask calls, none of them run, shown as the answer.
export const LEAKED = '<invoke name="getTask">\n<parameter name="task">YJ-108</parameter>\n</invoke>\n<invoke name="getTask">\n<parameter name="task">YJ-107</parameter>\n</invoke>\n<invoke name="getTask">\n<parameter name="task">YJ-105</parameter>\n</invoke>\n\n\n\n<invoke name="getTask">\n<parameter name="task">YJ-113</parameter>\n</invoke>';
const FENCE = '\x60\x60\x60';

describe('toolCallsInText', () => {
  it('reads Anthropic invoke tags as calls, in order, with each parameter', () => {
    expect(toolCallsInText(LEAKED)).toEqual(['YJ-108', 'YJ-107', 'YJ-105', 'YJ-113'].map((task) => ({ name: 'getTask', args: { task } })));
  });

  it('reads the function_calls wrapper, a namespace prefix, and JSON values, keeping dates and names as text', () => {
    const text = 'On it.\n<function_calls>\n<fn:invoke name="updateTask"><fn:parameter name="task">YJ-4</fn:parameter><fn:parameter name="priority">2</fn:parameter><fn:parameter name="due">2026-12-03</fn:parameter><fn:parameter name="labels">["design"]</fn:parameter><fn:parameter name="done">false</fn:parameter></fn:invoke>\n</function_calls>';
    expect(toolCallsInText(text)).toEqual([{ name: 'updateTask', args: { task: 'YJ-4', priority: 2, due: '2026-12-03', labels: ['design'], done: false } }]);
  });

  it('takes a call’s arguments from one args parameter holding them as JSON', () => {
    expect(toolCallsInText('<invoke name="findTasks">\n<parameter name="args">{"project":"Firecrawl","state":"all","limit":20}</parameter>\n</invoke>\n<invoke name="listLabels">\n<parameter name="args">{}</parameter>\n</invoke>')).toEqual([{ name: 'findTasks', args: { project: 'Firecrawl', state: 'all', limit: 20 } }, { name: 'listLabels', args: { args: {} } }]);
  });

  it('reads tool_call tags with arguments as an object or a JSON string, and tool/args spellings', () => {
    const text = '<tool_call>{"name": "web_search", "arguments": "{\\"query\\": \\"pdf parsing\\"}"}</tool_call>\n<tool_call>{"tool": "findTasks", "args": {"text": "launch"}}</tool_call>\n<tool_call>not json</tool_call>';
    expect(toolCallsInText(text)).toEqual([{ name: 'web_search', args: { query: 'pdf parsing' } }, { name: 'findTasks', args: { text: 'launch' } }]);
  });

  it('keeps the bare text of an invoke with no parameter tags as its body, and reads a JSON object there as the arguments', () => {
    expect(toolCallsInText('<invoke name="web_search">query>rogue honor costs</invoke>')).toEqual([{ name: 'web_search', args: {}, body: 'query>rogue honor costs' }]);
    expect(toolCallsInText('<invoke name="getTask">{"task": "YJ-1"}</invoke>')).toEqual([{ name: 'getTask', args: { task: 'YJ-1' } }]);
    expect(toolCallsInText('<invoke name="listLabels"></invoke>')).toEqual([{ name: 'listLabels', args: {} }]);
  });

  it('reads Qwen XML function tags, alone or inside a tool_call wrapper, and drops them from the visible text', () => {
    const xml = 'Let me check.\n<function=web_search><parameter=query>pdf parsing</parameter><parameter=limit>3</parameter></function>\nDone.';
    expect(toolCallsInText(xml)).toEqual([{ name: 'web_search', args: { query: 'pdf parsing', limit: 3 } }]);
    expect(toolCallsInText('<tool_call><function=web_fetch><parameter=url>https://example.com</parameter></function></tool_call>')).toEqual([{ name: 'web_fetch', args: { url: 'https://example.com' } }]);
    expect(withoutToolCalls(xml)).toBe('Let me check.\n\nDone.');
    expect(toolCallsInText(FENCE + '\n<function=web_search><parameter=query>x</parameter></function>\n' + FENCE)).toEqual([]);
  });

  it('reads the text protocol tags outside code and leaves code examples alone', () => {
    const text = 'Searching.\n<web_search>rogue honor costs</web_search>\n' + FENCE + '\n<web_fetch>https://example.com</web_fetch>\n' + FENCE;
    expect(tagCallsInText(text, ['web_search', 'web_fetch'])).toEqual([{ name: 'web_search', args: {}, body: 'rogue honor costs' }]);
    expect(tagCallsInText('No tags here.', ['web_search'])).toEqual([]);
  });

  it('ignores markup inside code and text with no markup', () => {
    expect(toolCallsInText(FENCE + 'xml\n<invoke name="getTask"><parameter name="task">YJ-1</parameter></invoke>\n' + FENCE)).toEqual([]);
    expect(toolCallsInText('Use \x60<invoke name="x">\x60 tags.')).toEqual([]);
    expect(toolCallsInText('{"reply": "Done."}')).toEqual([]);
  });
});

describe('fieldsInMarkup', () => {
  it('reads the fields of an answer a model wrapped in an invoke with no tool name', () => {
    const text = '<invoke>\n<parameter name="calls">[{"tool":"listProjects","args":{}},{"tool":"findTasks","args":{"text":"visual","state":"all","limit":10}}]</parameter>\n<parameter name="note">Checking projects and past visuals</parameter>\n</invoke>';
    expect(fieldsInMarkup(text)).toEqual({ calls: [{ tool: 'listProjects', args: {} }, { tool: 'findTasks', args: { text: 'visual', state: 'all', limit: 10 } }], note: 'Checking projects and past visuals' });
    expect(fieldsInMarkup('<parameter name="calls">[{"tool":"listProjects","args":{}}]</parameter>\n<parameter name="note">Checking</parameter>\n</invoke>')).toEqual({ calls: [{ tool: 'listProjects', args: {} }], note: 'Checking' });
    expect(fieldsInMarkup('<invoke name="getTask"><parameter name="task">YJ-1</parameter></invoke>')).toBeNull();
    expect(fieldsInMarkup('no markup')).toBeNull();
  });
});

describe('withoutToolCalls', () => {
  it('drops an invoke with no name and a run of stray closing tags, keeping what follows', () => {
    expect(withoutToolCalls('<invoke>\n</invoke>\nHere is the plan.')).toBe('Here is the plan.');
    expect(withoutToolCalls('<invoke name="getItem">\n<parameter name="item">i:8k6x3p</parameter>\n</invoke>\n</invoke>\n</invoke>\n</invoke>\nDone.')).toBe('Done.');
  });

  it('drops every call, so a reply that was only markup is empty', () => {
    expect(withoutToolCalls(LEAKED)).toBe('');
  });

  it('keeps the words around the calls, and drops wrappers, stray tags and a call cut off mid-way', () => {
    expect(withoutToolCalls('Let me check those.\n\n<function_calls>\n<invoke name="getTask"><parameter name="task">YJ-1</parameter></invoke>\n</function_calls>\n\nBack soon.')).toBe('Let me check those.\n\nBack soon.');
    expect(withoutToolCalls('Checking. <tool_call>{"name": "a", "arguments": {}}</tool_call> Done.')).toBe('Checking.  Done.');
    expect(withoutToolCalls('Reading it now.\n<invoke name="getTask">\n<parameter name="task">YJ-1')).toBe('Reading it now.');
    expect(withoutToolCalls('Odd </invoke> tag and <parameter name="x">1</parameter> left.')).toBe('Odd  tag and  left.');
  });

  it('drops a tag the reply stopped partway through, at its very end (a chat once saved "</" as its reply)', () => {
    expect(withoutToolCalls('<invoke name="web_search">query>rogue honor costs</invoke>\n</')).toBe('');
    expect(withoutToolCalls('Here it is.\n\n</')).toBe('Here it is.');
    expect(withoutToolCalls('Here it is.\n</inv')).toBe('Here it is.');
    expect(withoutToolCalls('Here it is.\n<')).toBe('Here it is.');
    expect(withoutToolCalls('Here it is.\n<parameter name="q')).toBe('Here it is.');
    expect(withoutToolCalls('Here it is.\n<parameter name="query">rank 14')).toBe('Here it is.');
  });

  it('takes out the extra tags it is given, whole or cut off, and leaves other tags', () => {
    const tags = ['web_search', 'web_fetch'];
    expect(withoutToolCalls('<web_search>rogue honor</web_search>\nAnswer.', tags)).toBe('Answer.');
    expect(withoutToolCalls('Answer.\n<web_fetch>https://example.com', tags)).toBe('Answer.');
    expect(withoutToolCalls('Answer.\n</web_search>', tags)).toBe('Answer.');
    expect(withoutToolCalls('Moved to <b>Friday</b>.', tags)).toBe('Moved to <b>Friday</b>.');
    expect(withoutToolCalls('<web_search>x</web_search> stays without the names.')).toBe('<web_search>x</web_search> stays without the names.');
  });

  it('keeps a cut-off tag inside code, and text that only looks like one', () => {
    const open = 'Close it like this:\n\n' + FENCE + 'html\n</';
    expect(withoutToolCalls(open)).toBe(open);
    expect(withoutToolCalls('Use \x60</\x60')).toBe('Use \x60</\x60');
    expect(withoutToolCalls('I <3 it, and 2 < 3')).toBe('I <3 it, and 2 < 3');
    expect(withoutToolCalls('Wrap it in <b>bold</b>')).toBe('Wrap it in <b>bold</b>');
  });

  it('leaves code and ordinary text exactly as they were', () => {
    const code = 'Claude writes calls like this:\n\n' + FENCE + 'xml\n<invoke name="getTask">\n<parameter name="task">YJ-1</parameter>\n</invoke>\n' + FENCE + '\n\nand \x60<tool_call>\x60 for Qwen.';
    expect(withoutToolCalls(code)).toBe(code);
    const plain = 'Moved **YJ-4** to <b>Friday</b>.\n\n\n- one';
    expect(withoutToolCalls(plain)).toBe(plain);
  });
});
