// The pieces Documents shares between Kepler documents and Markdown files: the rich text / Markdown toggle and its
// ⇧⌘M shortcut, the Markdown text view, and Copy as Markdown (Edit → Copy as Markdown, ⌥⇧⌘C, asks the open one).
import type { Editor } from '@tiptap/react';
import type { Schema } from '@tiptap/pm/model';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { inlineMarkdown, toMarkdown, type MarkdownOptions, type MdNode } from './markdownDoc';
import { usePaneLive, toast } from './store';
import { keyText } from './platform';
import { t } from '../../shared/i18n';
import { useT } from '../../shared/i18n/react';

/** A Markdown file's document id: its tabs and routes carry the file's path. */
export const fileDocumentId = (path: string): string => `file:${path}`;
export const isFileDocument = (id: string | null | undefined): id is string => !!id?.startsWith('file:');
export const filePathOf = (id: string): string => id.slice(5);
export const fileName = (path: string): string => path.split(/[\\/]/).pop() || path;

/** How a block is recognised as unchanged: the schema's own JSON for it. Throws for a block the editor can't hold. */
export function markdownOptions(schema: Schema, flavour: MarkdownOptions['flavour'], label?: MarkdownOptions['label']): MarkdownOptions {
  return {
    flavour,
    label,
    key: (node) => {
      const parsed = schema.nodeFromJSON(node);
      parsed.check();
      return JSON.stringify(parsed.toJSON());
    },
  };
}

/** The selection as Markdown: inline Markdown inside one paragraph or heading, the text itself inside code, else the blocks it touches. */
export function selectionMarkdown(editor: Editor, options: MarkdownOptions): string {
  const { selection, doc } = editor.state;
  if (selection.empty) return '';
  const { $from, $to } = selection;
  if ($from.sameParent($to) && $from.parent.isTextblock) {
    if ($from.parent.type.spec.code) return doc.textBetween(selection.from, selection.to);
    return inlineMarkdown((doc.slice(selection.from, selection.to).content.toJSON() ?? []) as MdNode[], options);
  }
  const nodes = (selection.content().content.toJSON() ?? []) as MdNode[];
  return toMarkdown(nodes[0]?.type === 'tableRow' ? [{ type: 'table', content: nodes }] : nodes, options);
}

export function copyMarkdown(markdown: string, what: 'selection' | 'document'): void {
  void navigator.clipboard.writeText(markdown).then(
    () => toast(t(what === 'selection' ? 'docs.md.copiedSelection' : 'docs.md.copied'), false, 'success'),
    () => toast(t('docs.md.copyFailed'), false, 'error'),
  );
}

let copier: (() => void) | null = null;
/** Edit → Copy as Markdown: the selection in the open document, or all of it. */
export function copyActiveMarkdown(): void { copier?.(); }

const MODE_KEY = 'kepler.document-markdown';
const readMode = (): boolean => { try { return localStorage.getItem(MODE_KEY) === '1'; } catch { return false; } };

/**
 * Whether the open document shows its Markdown, remembered for the next one; ⇧⌘M toggles it while this pane is the
 * live one. `onToggle` runs before the switch with where it's going, `copy` answers Edit → Copy as Markdown.
 */
export function useMarkdownMode(onToggle: (raw: boolean) => void, copy: () => void): [boolean, () => void] {
  const [raw, setRaw] = useState(readMode);
  const live = usePaneLive();
  const latest = useRef({ raw, onToggle, copy });
  latest.current = { raw, onToggle, copy };
  const toggle = () => {
    const next = !latest.current.raw;
    latest.current.onToggle(next);
    setRaw(next);
    try { localStorage.setItem(MODE_KEY, next ? '1' : '0'); } catch { /* remembered for this window only */ }
  };
  useEffect(() => {
    if (!live) return;
    const mine = () => latest.current.copy();
    copier = mine;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || event.code !== 'KeyM' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    };
    globalThis.addEventListener('keydown', onKey, true);
    return () => {
      globalThis.removeEventListener('keydown', onKey, true);
      if (copier === mine) copier = null;
    };
  }, [live]);
  return [raw, toggle];
}

export const markdownIcon = <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="1.5" y="3.5" width="13" height="9" rx="2" /><path d="M4 10V6l2 2 2-2v4M11.25 6v4M9.75 8.5l1.5 1.5 1.5-1.5" /></svg>;

/** The header's one control: rich text, or the Markdown underneath. */
export function MarkdownToggle({ raw, onToggle }: { raw: boolean; onToggle: () => void }): ReactElement {
  const t = useT();
  const label = t(raw ? 'docs.md.showRich' : 'docs.md.showMarkdown');
  return <button className={`btn ghost icon docs-md-toggle${raw ? ' on' : ''}`} aria-pressed={raw} aria-label={label} title={keyText(`${label} (⇧⌘M)`)} onClick={onToggle}>{markdownIcon}</button>;
}

/** The document's Markdown, edited as plain text in the page. */
export function MarkdownText({ value, onChange, field }: { value: string; onChange: (value: string) => void; field?: React.RefObject<HTMLTextAreaElement | null> }): ReactElement {
  const t = useT();
  return <textarea ref={field} className="docs-markdown" aria-label={t('docs.md.text')} spellCheck={false} autoCapitalize="off" autoCorrect="off" value={value} onChange={(event) => onChange(event.target.value)} />;
}

/** What Copy as Markdown copies from the Markdown view: the selected text, or all of it. */
export function fieldSelection(field: HTMLTextAreaElement | null): string {
  return field && field.selectionEnd > field.selectionStart ? field.value.slice(field.selectionStart, field.selectionEnd) : '';
}
