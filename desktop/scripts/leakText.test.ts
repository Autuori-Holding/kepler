import { describe, expect, it } from 'vitest';
import { countHits, fold, payloads, unescape } from './leakText.mjs';

const rule = (id: string, pattern: string, flags = '') => ({ id, re: new RegExp(pattern, 'g' + flags), allow: null, skip: new Set<string>() });
const RULES = [rule('name', '\\bZed Quokka\\b', 'i'), rule('word', 'zedquokka', 'i'), rule('brand', 'lumenware', 'i')];
const hits = (text: string) => countHits(RULES, 'src/a.ts', text);
const fullwidth = (s: string) => s.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));

describe('leakText', () => {
  it('folds lookalikes, fullwidth letters, zero-width characters and combining marks to plain Latin', () => {
    expect(fold('Z\u0435d Qu\u043ekk\u0430')).toBe('Zed Quokka');
    expect(fold(fullwidth('Zed Quokka'))).toBe('Zed Quokka');
    expect(fold('Z\u200bed\u2060 Qu\u00adok\u200dka\ufeff')).toBe('Zed Quokka');
    expect(fold('Ze\u0301d Quo\u0308kka\ufe0f')).toBe('Zed Quokka');
    expect(fold('\u1d22ed \u0051\u1d1c\u1d0f\u1d0b\u1d0b\u1d00')).toBe('zed Quokka');
    expect(fold('\ud835\udc19\ud835\udc1e\ud835\udc1d')).toBe('Zed');
    expect(fold('c\u00e1mara')).toBe('c\u00e1mara');
  });

  it('unescapes entities, JavaScript and CSS escapes and percent-encoding, nested ones too', () => {
    expect(unescape('&#90;ed&#x20;Quokka')).toBe('Zed Quokka');
    expect(unescape('\\u005aed \\x51uokka \\u{51}')).toBe('Zed Quokka Q');
    expect(unescape('\\5a ed')).toBe('Zed');
    expect(unescape('Zed%20Quokka and Zed%2520Quokka')).toBe('Zed Quokka and Zed Quokka');
  });

  it('flags a name however it is spelled, once per line', () => {
    for (const line of [
      'by Zed Quokka',
      'by Z\u0435d Quokk\u0430',
      'by ' + fullwidth('ZED QUOKKA'),
      'by Zed\u200b Quokka',
      'by Ze\u0301d Quokka',
      'by &#90;ed Quokka',
      'by \\u005Aed Quokka',
      'by Zed%20Quokka',
    ]) expect(hits(line)).toEqual({ name: 1 });
    expect(hits('const by = "Zed_Quokka"')).toEqual({ name: 1, word: 1 });
    expect(hits('user.zed.quokka')).toEqual({ name: 1, word: 1 });
    expect(hits("const w = 'zed' + 'quokka'")).toEqual({ word: 1 });
    expect(hits('z.e.d.q.u.o.k.k.a and z e d q u o k k a')).toEqual({ word: 2 });
    expect(hits('LUMEN_WARE, lumen-ware and Lumen\u2010Ware')).toEqual({ brand: 3 });
  });

  it('decodes base64 and hex runs that hold text, and images in data: URIs', () => {
    const b64 = Buffer.from('made by Zed Quokka').toString('base64');
    expect(payloads('x = "' + b64 + '"')).toContain('made by Zed Quokka');
    expect(hits('atob("' + b64 + '")')).toEqual({ name: 1 });
    expect(hits('atob("x' + b64 + '")')).toEqual({ name: 1 });
    expect(hits(Buffer.from('Zed_Quokka?').toString('base64url'))).toEqual({ name: 1, word: 1 });
    expect(hits('0x' + Buffer.from('Zed Quokka').toString('hex'))).toEqual({ name: 1 });
  });

  it('leaves alone words that only touch a name, and random-looking runs', () => {
    for (const line of [
      'pending(\'kepler-phone\') and api.phone',
      'lumen-wares-ish, the lumen warehouse, and illumen-ware',
      'sha512-Xrhys9QzK+/aRHYSb2Q== 4f9a1c2e8b7d6a5f3c2b1a0f9e8d7c6b5a4f3e2d',
      'a b c d e f, zed quokkas',
      'downloadName(\'\\u00ADnotes\\u061C\\u180E.txt\')',
    ]) expect(hits(line)).toEqual({});
  });

  it('counts each separate hit on a line, and adds the hits in what the line encodes', () => {
    expect(hits('Zed Quokka, then Zed Quokka')).toEqual({ name: 2 });
    expect(hits('Zed Quokka ' + Buffer.from('Zed Quokka').toString('base64'))).toEqual({ name: 2 });
  });
});
