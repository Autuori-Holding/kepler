import { BaseConvexClient } from 'convex/browser';
import { ConvexError } from 'convex/values';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { myTexts, sendSurely, sendUnconfirmed, sentCopies, UNCONFIRMED_SEND, within } from './integrations';
import { CANVAS_NAME } from './canvasAgent';

/** A stand-in for the phone's WebSocket to Convex: it records what the client sends and can drop the way iOS drops it on backgrounding. */
class PhoneSocket {
  static all: PhoneSocket[] = [];
  readyState = 0;
  sent: { type: string; udfPath?: string }[] = [];
  onopen: ((e: unknown) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(readonly url: string) {
    PhoneSocket.all.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  background() {
    this.readyState = 3;
    this.onclose?.({ code: 1001, reason: '' });
  }
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ok()).toBe(true);
};

describe('a reply sent just before the app goes to the background', () => {
  let client: BaseConvexClient | null = null;
  afterEach(() => {
    client?.close();
    client = null;
    PhoneSocket.all = [];
    vi.useRealTimers();
  });

  it('reaches the server, fails on the phone when the socket comes back, and counts as sent once the chat shows it', async () => {
    client = new BaseConvexClient('https://kepler-test-123.convex.cloud', () => undefined, { webSocketConstructor: PhoneSocket as unknown as typeof WebSocket, unsavedChangesWarning: false });
    const text = 'The toggle is too complicated, just use a pill for each.';
    const before = sentCopies(['Rip all of the designs'], text);
    const sending = client.action('inbox:reply', { id: 'i1', text, requestId: 'r1' }).then(() => null, (e: unknown) => e);
    await until(() => !!PhoneSocket.all[0]?.sent.some((m) => m.type === 'Action' && m.udfPath === 'inbox:reply'));
    PhoneSocket.all[0]!.background();
    const failure = await sending;
    expect(PhoneSocket.all.length).toBe(2);
    expect(String((failure as Error).message)).toMatch(/Connection lost while action was in flight/);
    expect(sendUnconfirmed(failure)).toBe(true);
    expect(sentCopies(['Rip all of the designs'], text) > before).toBe(false);
    expect(sentCopies(['Rip all of the designs', text], text) > before).toBe(true);
  });

  it('is unconfirmed too when within gives up while the phone was asleep', async () => {
    vi.useFakeTimers();
    const late = within(new Promise(() => undefined), 30_000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sendUnconfirmed(await late)).toBe(true);
  });

  it('is a real failure when the server refused it', () => {
    expect(sendUnconfirmed(new ConvexError({ code: 'lumen_chat_not_found', message: 'Gone' }))).toBe(false);
    expect(sendUnconfirmed(new Error('Slack said no'))).toBe(false);
  });
});

describe('knowing a held send landed', () => {
  it('needs one more copy of the text than the conversation had when it went out', () => {
    expect(sentCopies(['ok', 'ship  it'], 'Ship it')).toBe(0);
    expect(sentCopies(['ok', 'Ship   it'], ' Ship it ')).toBe(1);
    expect(sentCopies(['Ship it', 'Ship it'], 'Ship it')).toBe(2);
  });

  it(`reads the Slack thread when it is loaded, else the ${CANVAS_NAME} chat item`, () => {
    const item = { comments: [{ author: 'You', text: 'mine', createdAt: 1 }, { author: 'Lena', text: 'theirs', createdAt: 2 }] };
    expect(myTexts(item, null)).toEqual(['mine']);
    expect(myTexts(item, [{ ts: '1', author: 'Mara', text: 'in thread', files: 0, mine: true }, { ts: '2', author: 'Lena', text: 'x', files: 0 }])).toEqual(['in thread']);
  });
});

describe('a Captain message whose send dropped', () => {
  it('is sent again under the same key until it is confirmed', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('[CONVEX A(capy:send)] Connection lost while action was in flight')).mockResolvedValueOnce(null);
    await expect(sendSurely(send)).resolves.toBe(null);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('gives up after three tries and says it could not confirm, and never retries a refusal', async () => {
    const lost = vi.fn().mockRejectedValue(new Error('Connection lost while action was in flight'));
    await expect(sendSurely(lost)).rejects.toThrow(UNCONFIRMED_SEND);
    expect(lost).toHaveBeenCalledTimes(3);
    const refused = vi.fn().mockRejectedValue(new ConvexError('Write something first'));
    await expect(sendSurely(refused)).rejects.toBeInstanceOf(ConvexError);
    expect(refused).toHaveBeenCalledTimes(1);
  });
});
