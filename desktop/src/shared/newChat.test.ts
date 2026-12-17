import { describe, expect, it } from 'vitest';
import { chatEntries, chatList } from './agents';
import type { InboxItem } from './integrations';
import { attachType, continueArgs, goneChat, NEW_CANVAS, startArgs, startFailure, type NewChatDraft } from './newChat';
import { CANVAS, CANVAS_NAME } from './canvasAgent';

const row = (id: string, extra: Omit<Partial<InboxItem>, typeof CANVAS> & { [CANVAS]?: Partial<NonNullable<InboxItem[typeof CANVAS]>> } = {}): InboxItem => ({
  _id: id, provider: CANVAS, connectionId: 'c', externalId: id, kind: 'ready', title: 'Done', body: '', author: CANVAS_NAME, context: 'Launch video',
  url: 'u', createdAt: 1000, read: true, archived: false, ...extra,
  [CANVAS]: { eventId: id, canvasId: 'cv1', chatId: 'ch1', turnId: id, outputs: [], ...extra[CANVAS] },
}) as InboxItem;

const draft = (d: Partial<NewChatDraft> = {}): NewChatDraft => ({ brief: '', title: '', place: NEW_CANVAS, requestId: 'r1', files: [], ...d });

describe('starting a chat from a brief', () => {
  it('turns a brief into lumen_chat_start input, canvas or project but never both', () => {
    const d = draft({ brief: '  Brief  ', title: ' ' });
    expect(startArgs(d)).toEqual({ args: { requestId: 'r1', brief: 'Brief' } });
    expect(startArgs({ ...d, title: 'T', place: { kind: 'canvas', canvasId: 'cv1', name: 'Launch' } })).toEqual({ args: { requestId: 'r1', brief: 'Brief', title: 'T', canvasId: 'cv1' } });
    expect(startArgs({ ...d, place: { kind: 'project', projectId: 'p1', name: 'x' } })).toEqual({ args: { requestId: 'r1', brief: 'Brief', projectId: 'p1' } });
    expect(startArgs({ ...d, brief: ' ' })).toEqual({ error: `Write a brief for ${CANVAS_NAME}.` });
    expect(startArgs({ ...d, brief: 'x'.repeat(8001) })).toMatchObject({ error: expect.stringMatching(/1 characters over/) });
    expect(startArgs({ ...d, title: 'x'.repeat(121) })).toMatchObject({ error: expect.stringMatching(/title/) });
  });
});

describe('attachments', () => {
  const up = { requestId: 'f1', name: 'a.png', type: 'image/png' as const, bytes: 5, uploadId: '00000000-1111-4111-8111-000000000001', uploadedAt: Date.now() };
  it('waits for every upload, then sends uploadIds', () => {
    expect(startArgs(draft({ brief: 'b', files: [up, { requestId: 'f2', name: 'b.mp4', type: 'video/mp4' as const, bytes: 9 }] }))).toEqual({ error: 'Wait for the attachments to finish uploading.' });
    expect(startArgs(draft({ brief: 'b', files: [up] }))).toEqual({ args: { requestId: 'r1', brief: 'b', attachments: [{ uploadId: up.uploadId }] } });
  });
  it('types files by MIME or extension, and refuses HEIC and oversize ones', () => {
    expect(attachType({ name: 'x.MOV', type: '', size: 10 })).toEqual({ type: 'video/quicktime' });
    expect(attachType({ name: 'x', type: 'application/pdf', size: 10 })).toEqual({ type: 'application/pdf' });
    expect(attachType({ name: 'IMG_1.HEIC', type: 'image/heic', size: 10 })).toMatchObject({ error: expect.stringMatching(/HEIC/) });
    expect(attachType({ name: 'x.png', type: 'image/png', size: 26 * 1024 * 1024 })).toMatchObject({ error: expect.stringMatching(/25 MB/) });
    expect(attachType({ name: 'x.txt', type: 'text/plain', size: 1 })).toMatchObject({ error: expect.stringMatching(/takes only PDFs/) });
  });
});

describe(`replies to a chat from an older ${CANVAS_NAME} workspace`, () => {
  it(`recognises ${CANVAS_NAME}’s refusals for a canvas the live session doesn’t have, and nothing else`, () => {
    expect(goneChat(undefined, `Uncaught ConvexError: ${CANVAS_NAME}: Canvas not found.`)).toBe(true);
    expect(goneChat(undefined, `${CANVAS_NAME}: This canvas chat does not exist`)).toBe(true);
    expect(goneChat(undefined, `${CANVAS_NAME}: This chat does not belong to the canvas.`)).toBe(true);
    expect(goneChat(undefined, `${CANVAS_NAME}: You have used your session hours for this month.`)).toBe(false);
    expect(goneChat(undefined, `${CANVAS_NAME} 401: sign in to ${CANVAS_NAME} again from Kepler settings`)).toBe(false);
    expect(goneChat('lumen_chat_not_found', `${CANVAS_NAME}: This canvas chat does not exist.`)).toBe(true);
    expect(goneChat('lumen_canvas_not_found', `${CANVAS_NAME}: Studio worded this some new way.`)).toBe(true);
    expect(goneChat('lumen_chat_not_on_canvas', `${CANVAS_NAME}: whatever`)).toBe(true);
    expect(goneChat('lumen_question_unavailable', `${CANVAS_NAME}: canvas not found`)).toBe(false);
    expect(goneChat('lumen_request_id_conflict', `${CANVAS_NAME}: chat does not belong to the canvas`)).toBe(false);
    expect(goneChat('lumen_not_found', `${CANVAS_NAME}: Canvas not found.`)).toBe(true);
    expect(goneChat('lumen_not_found', `${CANVAS_NAME}: Not found.`)).toBe(false);
  });
  it('continues the unsent text as a new canvas named after the old one', () => {
    expect(continueArgs('  Make it shorter ', 'kepler-c1', 'Launch video › Chat 2')).toEqual({ args: { requestId: 'kepler-c1', brief: 'Make it shorter', title: 'Launch video' } });
    expect(continueArgs('x', 'kepler-c1')).toEqual({ args: { requestId: 'kepler-c1', brief: 'x' } });
    expect(continueArgs(' ', 'kepler-c1')).toEqual({ error: `Write a brief for ${CANVAS_NAME}.` });
  });
});

describe('start failures', () => {
  const json = (error: string, message: string) => `${CANVAS_NAME}: ${JSON.stringify({ ok: false, error, message })}`;
  it('maps 409, 404, quota and a session still starting, from the server JSON or plain text', () => {
    expect(startFailure(json('bad_request', 'This requestId already started a different chat. Use a new requestId for a different brief.'))).toMatchObject({ kind: 'conflict', rotate: true });
    expect(startFailure(`${CANVAS_NAME}: This requestId already started a different chat.`)).toMatchObject({ kind: 'conflict', rotate: true });
    expect(startFailure(json('bad_request', 'Project not found.'))).toMatchObject({ kind: 'missing' });
    expect(startFailure(json('not_found', 'Canvas cv9 not found'))).toMatchObject({ kind: 'missing' });
    expect(startFailure(json('rate_limited', 'You have used your session hours for this month.'))).toEqual({ kind: 'quota', message: `${CANVAS_NAME} can’t start a session: You have used your session hours for this month.` });
    expect(startFailure(`${CANVAS_NAME}: The team is at its limit of concurrent sessions. Try again shortly.`)).toMatchObject({ kind: 'quota' });
    expect(startFailure(json('upstream_error', `${CANVAS_NAME} is starting. Try again when your hosted session is ready.`))).toMatchObject({ kind: 'starting' });
    expect(startFailure(`${CANVAS_NAME} 401: sign in to ${CANVAS_NAME} again from Kepler settings`)).toMatchObject({ kind: 'signin' });
    expect(startFailure(`${CANVAS_NAME}: MCP error -32602: Tool lumen_chat_start not found`)).toMatchObject({ kind: 'other', message: expect.stringMatching(/hasn’t turned on new chats for Kepler/) });
    expect(startFailure(`${CANVAS_NAME}: This endpoint does not exist.`)).toMatchObject({ kind: 'starting', message: expect.stringMatching(/Restart the session/) });
    expect(startFailure(`${CANVAS_NAME} 500: boom`)).toEqual({ kind: 'other', message: `${CANVAS_NAME} 500: boom` });
    expect(startFailure(`Uncaught ConvexError: ${CANVAS_NAME}: weird`)).toEqual({ kind: 'other', message: `${CANVAS_NAME} didn’t start the chat: weird` });
    expect(startFailure(`${CANVAS_NAME}: Studio says this brief collides.`, 'lumen_request_id_conflict')).toMatchObject({ kind: 'conflict', rotate: true });
    expect(startFailure(`${CANVAS_NAME}: No such project.`, 'lumen_project_not_found')).toMatchObject({ kind: 'missing' });
    expect(startFailure(`${CANVAS_NAME}: Studio is down.`, 'lumen_studio_unavailable')).toMatchObject({ kind: 'starting' });
    expect(startFailure(`${CANVAS_NAME}: You can’t write to this canvas.`, 'lumen_forbidden')).toEqual({ kind: 'other', message: `${CANVAS_NAME} didn’t start the chat: You can’t write to this canvas.` });
    expect(startFailure(`${CANVAS_NAME}: That question was already answered.`, 'lumen_question_unavailable')).toEqual({ kind: 'other', message: `${CANVAS_NAME} didn’t start the chat: That question was already answered.` });
  });
});

describe('a provisional start in Agents', () => {
  const start = row('s', { kind: 'working', title: 'Working…', createdAt: 900, comments: [{ author: 'You', text: 'Make a plushie ad', createdAt: 900 }], [CANVAS]: { start: { requestId: 'r1' } } });
  it('shows Working… with your brief first, not Sending', () => {
    const [chat] = chatList([start], 1000);
    expect(chat).toMatchObject({ state: 'working', line: 'Working…' });
    expect(chatEntries(chat!).map((e) => e.kind)).toEqual(['you', 'agent']);
  });
  it(`once ${CANVAS_NAME}’s first turn arrives, the brief sits above it and the turn sets the state`, () => {
    const turn = row('t1', { kind: 'ready', body: 'Here it is', createdAt: 950, read: false });
    const [chat] = chatList([{ ...start, kind: 'ready', title: 'Started from kepler', [CANVAS]: { ...start[CANVAS]!, start: { requestId: 'r1', reconciledAt: 960 } } }, turn], 1000);
    expect(chat).toMatchObject({ state: 'ready', unread: true, line: 'Here it is' });
    expect(chatEntries(chat!).map((e) => (e.kind === 'you' ? e.text : e.turn._id))).toEqual(['Make a plushie ad', 't1']);
  });
});
