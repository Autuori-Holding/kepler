import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalogs, type Key, type Message } from './locales';
import { formatTag, LANGUAGES, lang, languagePref, matchLanguage, onLanguage, promptLanguageLine, resolveLanguage, setLanguage, t, translator } from '.';
import { capitalize, monthDay, monthYear, weekdayName } from '../time';

afterEach(() => {
  setLanguage('en');
  vi.unstubAllGlobals();
  vi.resetModules();
});

const slots = (m: Message): string[] => [...new Set((typeof m === 'string' ? [m] : Object.values(m)).flatMap((s) => [...(s ?? '').matchAll(/\{(\w+)\}/g)].map((x) => x[1])))].sort();

describe('catalogs', () => {
  it('fill every English key in every language, with the same {slots} and no empty text', () => {
    const keys = Object.keys(catalogs.en) as Key[];
    for (const l of LANGUAGES) {
      expect(Object.keys(catalogs[l]).sort(), l).toEqual([...keys].sort());
      for (const k of keys) {
        const m = catalogs[l][k];
        expect(slots(m), `${l} ${k}`).toEqual(slots(catalogs.en[k]));
        for (const text of typeof m === 'string' ? [m] : Object.values(m)) expect(text?.trim(), `${l} ${k}`).toBeTruthy();
        if (typeof catalogs.en[k] !== 'string') expect(typeof m, `${l} ${k} is plural in English`).toBe('object');
      }
    }
  });

  it('keep Kepler and its product names as they are', () => {
    for (const l of LANGUAGES) for (const k of ['settings.profile.footPhone', 'settings.language.foot'] as Key[]) expect(JSON.stringify(catalogs[l][k])).toMatch(/Kepler/);
  });
});

describe('picking the language', () => {
  it('takes the first device language Kepler has, by its base tag, else English', () => {
    expect(matchLanguage(['it-IT', 'de-AT', 'ja-JP'])).toBe('de');
    expect(matchLanguage(['ja_JP'])).toBe('ja');
    expect(matchLanguage(['fr-CA', 'es'])).toBe('fr');
    expect(matchLanguage(['it', 'pt-BR'])).toBe('en');
    expect(matchLanguage([])).toBe('en');
  });

  it('follows the device on System and the pick otherwise; an unknown stored value is System', () => {
    expect(resolveLanguage('system', ['es-MX'])).toBe('es');
    expect(resolveLanguage('ja', ['es-MX'])).toBe('ja');
    expect(languagePref('it')).toBe('system');
    expect(languagePref('fr')).toBe('fr');
    expect(languagePref(null)).toBe('system');
    expect(languagePref('de')).toBe('de');
  });

  it('formats with the device regional tag when it is the same language', () => {
    expect(formatTag('en', ['en-GB'])).toBe('en-GB');
    expect(formatTag('es', ['es_MX', 'en-US'])).toBe('es-MX');
    expect(formatTag('de', ['en-US'])).toBe('de');
  });

  it('tells subscribers once per change and switches t()', () => {
    const fn = vi.fn();
    const off = onLanguage(fn);
    setLanguage('de');
    setLanguage('de');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(lang()).toBe('de');
    expect(t('time.today')).toBe(catalogs.de['time.today']);
    off();
    setLanguage('ja');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('messages', () => {
  it('lists French right under English', () => {
    expect(LANGUAGES).toEqual(['en', 'fr', 'es', 'de', 'ja']);
  });

  it('fill slots, format numbers by locale and pick plural forms', () => {
    expect(translator('fr')('notice.outputs', { count: 0 })).toBe('0 résultat prêt');
    expect(translator('en')('notice.outputs', { count: 1 })).toBe('1 output ready');
    expect(translator('en')('notice.outputs', { count: 3 })).toBe('3 outputs ready');
    expect(translator('de')('notice.outputs', { count: 1 })).not.toBe(translator('de')('notice.outputs', { count: 3 }));
    expect(translator('de', 'de')('notice.outputs', { count: 1200 })).toContain('1.200');
    expect(translator('en')('time.ago', { age: '5m' })).toBe('5m ago');
  });

  it('pick plural forms without Intl.PluralRules, as on Hermes', async () => {
    vi.stubGlobal('Intl', Object.assign(Object.create(Intl), { PluralRules: undefined }));
    vi.resetModules();
    const fresh = await import('.');
    expect(fresh.translator('es')('notice.outputs', { count: 1 })).toBe((catalogs.es['notice.outputs'] as { one: string }).one.replace('{count}', '1'));
    expect(fresh.translator('fr')('notice.outputs', { count: 0 })).toBe((catalogs.fr['notice.outputs'] as { one: string }).one.replace('{count}', '0'));
    expect(fresh.translator('ja')('notice.outputs', { count: 1 })).toBe((catalogs.ja['notice.outputs'] as { other: string }).other.replace('{count}', '1'));
  });
});

describe('dates through Intl', () => {
  const jan1 = new Date(2024, 0, 1);
  it('writes weekday and month names in each language', () => {
    expect(capitalize(weekdayName(jan1, 'long', 'de'))).toBe('Montag');
    expect(capitalize(weekdayName(jan1, 'long', 'es'))).toBe('Lunes');
    expect(weekdayName(jan1, 'short', 'ja')).toBe('月');
    expect(monthDay(jan1, 'en')).toBe('Jan 1');
    expect(monthDay(jan1, 'ja')).toBe('1月1日');
    expect(monthYear(jan1, 'de')).toBe('Januar 2024');
    expect(weekdayName(jan1, 'long', 'fr')).toBe('lundi');
    expect(monthDay(jan1, 'fr')).toBe('1 janv.');
  });
});

describe('the prompt line', () => {
  it('names the language in English and keeps drafts to others in their own language', () => {
    const line = promptLanguageLine('ja');
    expect(line).toMatch(/in Japanese\./);
    expect(line).toMatch(/language of their conversation/);
  });
});
