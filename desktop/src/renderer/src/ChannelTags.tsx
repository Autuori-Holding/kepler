// The # picker in the Mac composers (Kepler Agent, plain and agent chats, Captain chats, Inbox replies): typing # lists
// the Slack channels you're in, and the one you pick goes in as a chip, "#name", that Backspace deletes whole and that
// is sent as <#id|name> (src/shared/channelTags.ts). With no Slack connection, # is just a #.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject, type SetStateAction } from 'react';
import { channelChips, channelQuery, channelRuns, chipAt, findChannels, fromChannelIds, taggedRuns, withChannelIds, type Channel } from '../../shared/channelTags';
import { useT } from '../../shared/i18n/react';
import { useSlackChannels, type ChannelsState } from '../../shared/slackChannels';
import { I } from './icons';
import { useIntegrations } from './integrationsData';
import './ChannelTags.css';

export interface ChannelTags {
  /** Slack is connected, so # opens the picker. */
  on: boolean;
  picked: Channel[];
  query: { start: number; q: string } | null;
  matches: Channel[];
  at: number;
  setAt: (i: number) => void;
  channels: ChannelsState;
  choose: (c: Channel) => void;
  /** Call from the field's onChange with its new value and caret. */
  watch: (value: string, caret: number) => void;
  /** Call first in the field's onKeyDown; true when the picker or a chip took the key. */
  onKey: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** The text to send: chips as <#id|name>. */
  encode: (text: string) => string;
  /** Sent text going back into the box: its <#id|name> tags turn back into chips. Returns the text to put there. */
  restore: (text: string) => string;
  /** After a send: forget the chips. */
  clear: () => void;
  wanted: () => void;
  box: RefObject<HTMLTextAreaElement | null>;
  text: string;
}

/** The picker and chips for one composer. `enabled` false (an Asana comment) leaves # alone. */
export function useChannelTags(box: RefObject<HTMLTextAreaElement | null>, text: string, setText: (v: SetStateAction<string>) => void, enabled = true): ChannelTags {
  const { connections, source } = useIntegrations();
  const on = enabled && !!source && connections.some((c) => c.provider === 'slack');
  const [picked, setPicked] = useState<Channel[]>([]);
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [at, setAt] = useState(0);
  const [want, setWant] = useState(false);
  const channels = useSlackChannels(source, on && (want || !!query));
  const list = channels.list?.channels ?? null;
  const matches = query && list ? findChannels(list, query.q) : [];
  const rehydrated = useRef(false);
  useEffect(() => {
    if (rehydrated.current || !list) return;
    rehydrated.current = true;
    const found = channelChips(text, list).map((c) => c.channel);
    if (found.length) setPicked((cur) => [...cur, ...found.filter((c) => !cur.some((x) => x.id === c.id))]);
  }, [list]);
  const autoSpace = useRef<number | null>(null);
  const choose = (c: Channel) => {
    const el = box.current;
    if (!query || !el) return;
    const before = text.slice(0, query.start), after = text.slice(Math.max(query.start, el.selectionEnd));
    const word = `#${c.name}`, insert = /^\s/.test(after) ? word : `${word} `;
    autoSpace.current = insert === word ? null : before.length + insert.length;
    setText(before + insert + after);
    setPicked((cur) => [...cur.filter((x) => x.id !== c.id && x.name !== c.name), c]);
    setQuery(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(before.length + insert.length, before.length + insert.length);
    });
  };
  const watch = (value: string, caret: number) => {
    setQuery(on ? channelQuery(value, caret) : null);
    setAt(0);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const el = e.currentTarget, spaced = autoSpace.current;
    autoSpace.current = null;
    if (e.nativeEvent.isComposing) return false;
    if (e.key === ' ' && spaced === el.selectionStart && spaced === el.selectionEnd) {
      e.preventDefault();
      return true;
    }
    if (query) {
      const n = matches.length;
      const take = () => choose(matches[at]!);
      const act = ({ ArrowDown: n ? () => setAt((at + 1) % n) : null, ArrowUp: n ? () => setAt((at - 1 + n) % n) : null, Enter: n ? take : null, Tab: n ? take : null, Escape: () => setQuery(null) } as Record<string, (() => void) | null>)[e.key];
      if (act && !e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        act();
        return true;
      }
    }
    if (e.key === 'Backspace' && !e.metaKey && !e.altKey && el.selectionStart === el.selectionEnd) {
      const chip = chipAt(el.value, el.selectionStart, picked);
      if (!chip) return false;
      e.preventDefault();
      const next = el.value.slice(0, chip.start) + el.value.slice(chip.end);
      setText(next);
      setQuery(null);
      requestAnimationFrame(() => el.setSelectionRange(chip.start, chip.start));
      return true;
    }
    return false;
  };
  return {
    on, picked, query: on ? query : null, matches, at, setAt, channels, choose, watch, onKey, box, text,
    encode: (t) => withChannelIds(t, picked),
    restore: (t) => {
      const back = fromChannelIds(t);
      if (back.picked.length) setPicked((cur) => [...cur.filter((x) => !back.picked.some((c) => c.id === x.id || c.name === x.name)), ...back.picked]);
      return back.text;
    },
    clear: () => (setPicked([]), setQuery(null)),
    wanted: () => setWant(true),
  };
}

/** How a channel is drawn in the picker and a bubble: a lock for a private one, else #. */
const mark = (c: Pick<Channel, 'private'>) => (c.private ? I.lock : I.hash);

/** The popover over the composer: "Slack channels", then the matches. Mouse: hover picks the row, a press takes it. */
export function ChannelPicker({ tags }: { tags: ChannelTags }): ReactElement | null {
  const t = useT();
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    list.current?.querySelector('.opt.on')?.scrollIntoView({ block: 'nearest' });
  }, [tags.at, tags.query?.q]);
  if (!tags.query) return null;
  const { channels, matches, query } = tags;
  const note = channels.list ? (channels.list.channels.length ? (matches.length ? null : t('channels.none', { query: query.q })) : t('channels.empty')) : channels.error ?? t('channels.loading');
  return (
    <div className="pop ibx-mention ch-pick" role="listbox" aria-label={t('channels.title')} onMouseDown={(e) => e.preventDefault()}>
      <div className="ch-head">{t('channels.title')}</div>
      <div className="ch-list" ref={list}>
        {matches.map((c, i) => (
          <button key={c.id} type="button" role="option" aria-selected={i === tags.at} className={`opt ${i === tags.at ? 'on' : ''}`} title={c.private ? t('channels.private') : undefined} onMouseMove={() => tags.at !== i && tags.setAt(i)} onMouseDown={(e) => (e.preventDefault(), tags.choose(c))}>
            <span className="ch-ic" aria-label={c.private ? t('channels.private') : undefined}>{mark(c)}</span>
            <span className="lab">{c.name}</span>
          </button>
        ))}
        {note ? <div className="ch-note" role="status">{note}</div> : null}
      </div>
      {channels.list?.noPrivate ? <div className="ch-foot">{t('channels.noPrivate')}</div> : null}
    </div>
  );
}

/**
 * The text field with its chips: the textarea over a copy of its text that draws each picked channel as a chip, so
 * the caret and selection stay the textarea's own. Without chips in the text the copy isn't drawn and the field is
 * as it was.
 */
export function ChipField({ tags, children }: { tags: ChannelTags; children: ReactElement }): ReactElement {
  const mirror = useRef<HTMLDivElement>(null);
  const chips = tags.on && tags.picked.length > 0 && channelChips(tags.text, tags.picked).length > 0;
  useEffect(() => {
    const el = tags.box.current;
    if (!chips || !el) return;
    const sync = () => mirror.current && (mirror.current.scrollTop = el.scrollTop);
    sync();
    el.addEventListener('scroll', sync);
    return () => el.removeEventListener('scroll', sync);
  }, [chips, tags.text]);
  return (
    <div className={`ibx-ta ch-ta ${chips ? 'chips' : ''}`} onFocus={tags.on ? tags.wanted : undefined}>
      {chips ? (
        <div className="ibx-ta-mirror" ref={mirror} dir="auto" aria-hidden="true">
          {chipRuns(tags.text, tags.picked)}
          {'\u200b'}
        </div>
      ) : null}
      {children}
    </div>
  );
}

/** A composer's text as its copy draws it: each picked channel as a chip, a private one with a lock for its #. */
export function chipRuns(text: string, picked: readonly Channel[], plain: (text: string) => ReactNode = (s) => s): ReactNode[] {
  return channelRuns(text, picked).map((r, i) => (r.channel ? <span key={i} className={`ch-chip ${r.channel.private ? 'priv' : ''}`}><span className="ch-h">#</span>{r.text.slice(1)}</span> : <span key={i}>{plain(r.text)}</span>));
}

/** A sent message's text with its tagged channels drawn as #name chips; `plain` draws the rest. */
export function withChannelChips(text: string, plain: (text: string) => ReactNode = (s) => s): ReactNode {
  const runs = taggedRuns(text);
  if (runs.length === 1 && !runs[0]!.channel) return plain(text);
  return runs.map((r, i) => (r.channel ? <span key={i} className="ch-tag" title={r.channel.id}>{r.text}</span> : <span key={i}>{plain(r.text)}</span>));
}
