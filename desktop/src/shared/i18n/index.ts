// Kepler's languages: one message catalog per language in ./locales, shared by the Mac app, the phone app and the
// backend (push text). A message is a string with {name} slots, or plural forms picked by {count}. Dates and numbers
// go through Intl with locale(), never through English names glued together.
//
// The language in use is set from the Language setting (System or a language) and the device's own languages, and
// every t() call reads it. React components use useT() from ./react so they draw again when it changes.
import { catalogs, type Catalog, type Key, type Message } from './locales';

export type { Key, Message } from './locales';

/** The languages Kepler ships, English first. */
export const LANGUAGES = ['en', 'fr', 'es', 'de', 'ja'] as const;
export type Lang = (typeof LANGUAGES)[number];
/** The Language setting: follow the device, or one language. */
export type LanguagePref = 'system' | Lang;

/** The prefs row (convex/prefs.ts) that holds the Language setting, shared by every device. */
export const LANGUAGE_PREF = 'language';
/** The prefs row each device on System writes its own language to, for server text no device asks for (Captain summaries). */
export const DEVICE_LANGUAGE_PREF = 'deviceLanguage';
/** Each language by its own name, as Settings lists them; never translated. */
export const LANGUAGE_NAMES: Record<Lang, string> = { en: 'English', fr: 'Français', es: 'Español', de: 'Deutsch', ja: '日本語' };
/** Each language's English name, for the line in a model's prompt. */
export const LANGUAGE_ENGLISH: Record<Lang, string> = { en: 'English', fr: 'French', es: 'Spanish', de: 'German', ja: 'Japanese' };

export const isLang = (value: unknown): value is Lang => typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
export const validLanguagePref = (value: string): boolean => value === 'system' || isLang(value);
/** A stored setting, read safely: anything unknown is System. */
export const languagePref = (value: string | null | undefined): LanguagePref => (value && validLanguagePref(value) ? (value as LanguagePref) : 'system');

const base = (tag: string): string => tag.toLowerCase().split(/[-_]/)[0] ?? '';

/** The first of the device's languages (BCP 47 tags, preferred first) that Kepler has, else English. */
export function matchLanguage(tags: readonly string[]): Lang {
  for (const tag of tags) {
    const b = base(tag);
    if (isLang(b)) return b;
  }
  return 'en';
}

/** The language to show: the setting's, or for System the device's. */
export const resolveLanguage = (pref: LanguagePref, deviceTags: readonly string[]): Lang => (pref === 'system' ? matchLanguage(deviceTags) : pref);

/** The tag Intl formats with: the device's own regional tag when it's the same language (en-GB writes 24 Nov), else the language. */
export function formatTag(lang: Lang, deviceTags: readonly string[]): string {
  const own = deviceTags.find((tag) => base(tag) === lang);
  if (!own) return lang;
  try {
    return Intl.getCanonicalLocales(own.replace(/_/g, '-'))[0] ?? lang;
  } catch {
    return lang;
  }
}

let current: Lang = 'en';
let tag = 'en';
const listeners = new Set<() => void>();

/** The language in use. */
export const lang = (): Lang => current;
/** The locale Intl formats dates and numbers with. */
export const locale = (): string => tag;

/** Switches the language in use; `formatAs` is the Intl tag for it (formatTag). Tells every subscriber. */
export function setLanguage(next: Lang, formatAs: string = next): void {
  if (next === current && formatAs === tag) return;
  current = next;
  tag = formatAs;
  for (const fn of listeners) fn();
}

/** Calls `fn` whenever the language changes; returns the unsubscribe. */
export function onLanguage(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * The line a model's prompt gets so its words follow the Language setting. Text written for other people (a reply
 * draft, a Slack message) keeps the language of their conversation instead.
 */
export function promptLanguageLine(l: Lang, who = 'the user'): string {
  return `Language: write your reply, notes, choices and any task titles in ${LANGUAGE_ENGLISH[l]}. If ${who} writes to you in another language, answer in that one. Drafts of replies and messages to other people use the language of their conversation, not this one. Tool names, YJ-n codes and JSON keys stay as they are.`;
}

export type Vars = Record<string, string | number>;
export type Translate = (key: Key, vars?: Vars) => string;

type PluralForm = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';
/** The plural rule for a runtime without Intl.PluralRules (Hermes on the phone): Japanese has one form, French counts 0 as one, the others only 1. */
const fallbackPlural = (l: Lang, n: number): PluralForm => (l === 'ja' ? 'other' : n === 1 || (l === 'fr' && n === 0) ? 'one' : 'other');
const pluralRules = new Map<Lang, Intl.PluralRules | null>();
function pluralOf(l: Lang, n: number): PluralForm {
  if (!pluralRules.has(l)) pluralRules.set(l, typeof Intl.PluralRules === 'function' ? new Intl.PluralRules(l) : null);
  return (pluralRules.get(l)?.select(n) as PluralForm | undefined) ?? fallbackPlural(l, n);
}

const numberFormats = new Map<string, Intl.NumberFormat>();
/** A number written the way the locale writes it (1,234 or 1.234). */
export function formatNumber(n: number, at: string = tag): string {
  let f = numberFormats.get(at);
  if (!f) numberFormats.set(at, (f = new Intl.NumberFormat(at)));
  return f.format(n);
}

const SLOT = /\{(\w+)\}/g;

function render(l: Lang, at: string, message: Message, vars: Vars | undefined): string {
  const text = typeof message === 'string' ? message : (message[pluralOf(l, Number(vars?.count ?? 0))] ?? message.other);
  if (!vars) return text;
  return text.replace(SLOT, (whole, name: string) => {
    const v = vars[name];
    return v === undefined ? whole : typeof v === 'number' ? formatNumber(v, at) : v;
  });
}

const translators = new Map<string, Translate>();

/** A translator fixed to one language, for text made for another device (a push) or kept outside React. */
export function translator(l: Lang, at: string = l): Translate {
  const id = `${l}|${at}`;
  let fn = translators.get(id);
  if (!fn) {
    const own: Catalog = catalogs[l], en: Catalog = catalogs.en;
    fn = (key, vars) => render(l, at, own[key] ?? en[key], vars);
    translators.set(id, fn);
  }
  return fn;
}

/** The message for `key` in the language in use. In a React component, use useT() so it updates on a switch. */
export const t: Translate = (key, vars) => translator(current, tag)(key, vars);
