// Starting an agent chat (the phone's new chat, and Continue in a new chat from a reply the agent refused): the brief,
// where the chat goes, and what the agent's refusals mean. One requestId per brief means a double tap or a retry reaches
// the agent as the same start and never sends the brief twice. The Mac app, the phone app and Convex share this file.
import { CANVAS, CANVAS_NAME, isCode } from './canvasAgent';

export const BRIEF_MAX = 8000;
export const TITLE_MAX = 120;
const REQUEST_ID = /^[a-zA-Z0-9_-]{1,100}$/;

/** Where the chat goes: a new canvas, a new chat on one of your canvases, or a new canvas in a project. */
export type ChatPlace = { kind: 'new' } | { kind: 'canvas'; canvasId: string; name: string } | { kind: 'project'; projectId: string; name: string };
export const NEW_CANVAS: ChatPlace = { kind: 'new' };

/** The files the agent takes as chat attachments, and the most bytes each kind may have (upload_create). */
export const ATTACH_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'video/mp4', 'video/quicktime'] as const;
export type AttachType = (typeof ATTACH_TYPES)[number];
export const ATTACH_MAX = 10;
const MIB = 1024 * 1024;
export const attachLimit = (t: AttachType): number => (t === 'application/pdf' ? 20 * MIB : t.startsWith('video/') ? 250 * MIB : 25 * MIB);
const BY_EXT: Record<string, AttachType> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime' };

/** Whether the agent takes this file, and as what type: the file’s own type, else its extension. */
export function attachType(f: { name: string; type?: string | null; size: number }): { type: AttachType } | { error: string } {
  const own = (f.type ?? '').toLowerCase(), ext = f.name.split('.').pop()?.toLowerCase() ?? '';
  if (own.includes('heic') || own.includes('heif') || ext === 'heic' || ext === 'heif') return { error: `${f.name} is HEIC, which ${CANVAS_NAME} doesn’t take, and Kepler couldn’t convert it to JPEG.` };
  const type = (ATTACH_TYPES as readonly string[]).includes(own) ? (own as AttachType) : BY_EXT[ext];
  if (!type) return { error: `${f.name} can’t go to ${CANVAS_NAME}: it takes only PDFs, images (PNG, JPEG, WebP, GIF, AVIF, HEIC) and MP4 or MOV videos.` };
  if (f.size < 1) return { error: `${f.name} is empty.` };
  if (f.size > attachLimit(type)) return { error: `${f.name} is over ${CANVAS_NAME}’s ${attachLimit(type) / MIB} MB limit for ${type === 'application/pdf' ? 'PDFs' : type.startsWith('video/') ? 'videos' : 'images'}.` };
  return { type };
}

/** One attachment on a draft. It reaches the agent before the brief: upload_create, a direct PUT of the bytes, then its uploadId goes with the start. Only uploaded ones survive a reload; a grant lasts a day. */
export interface DraftFile { requestId: string; name: string; type: AttachType; bytes: number; uploadId?: string; uploadedAt?: number }

/** A brief on its way to chat_start. */
export interface NewChatDraft { brief: string; title: string; place: ChatPlace; requestId: string; files: DraftFile[] }

/** Hermes on the phone has no crypto.randomUUID, so the id falls back to a random v4 there. */
export const newRequestId = (): string =>
  `kepler-${globalThis.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 3) | 8).toString(16); })}`;
export type StartArgs = { requestId: string; brief: string; title?: string; canvasId?: string; projectId?: string; attachments?: { uploadId: string }[] };
export type UploadArgs = { requestId: string; name: string; mimeType: AttachType; bytes: number };
export type UploadResult = { ok: true; uploadId: string; putUrl: string; expiresAt: string } | { ok: false; failure: StartFailure };

/** What chat_start gets for this draft, or why it can't be sent yet. */
export function startArgs(d: NewChatDraft): { args: StartArgs } | { error: string } {
  const brief = d.brief.trim(), title = d.title.trim();
  if (!brief) return { error: `Write a brief for ${CANVAS_NAME}.` };
  if (brief.length > BRIEF_MAX) return { error: `The brief is ${brief.length - BRIEF_MAX} characters over ${CANVAS_NAME}’s ${BRIEF_MAX} limit.` };
  if (title.length > TITLE_MAX) return { error: `The title is ${title.length - TITLE_MAX} characters over ${CANVAS_NAME}’s ${TITLE_MAX} limit.` };
  if (!REQUEST_ID.test(d.requestId)) return { error: 'This draft lost its request id. Close the sheet and open it again.' };
  if (d.files.length > ATTACH_MAX) return { error: `${CANVAS_NAME} takes at most ${ATTACH_MAX} attachments.` };
  if (d.files.some((f) => !f.uploadId)) return { error: 'Wait for the attachments to finish uploading.' };
  const args: StartArgs = { requestId: d.requestId, brief };
  if (d.files.length) args.attachments = d.files.map((f) => ({ uploadId: f.uploadId! }));
  if (title) args.title = title;
  if (d.place.kind === 'canvas') args.canvasId = d.place.canvasId;
  if (d.place.kind === 'project') args.projectId = d.place.projectId;
  return { args };
}

/** One row of the agent's own canvas list (canvases_list), readable while the session is running. */
export interface CanvasRow { id: string; name: string; project_id: string | null; archived: boolean; updated_at: number }

/** Why a start failed, as the sheet says it. `rotate` means this draft needs a new requestId before it can go again. */
export interface StartFailure { kind: 'quota' | 'missing' | 'conflict' | 'starting' | 'signin' | 'other'; message: string; rotate?: boolean }

/** The agent server refuses a tool call with {"ok":false,"error":code,"message":…}; Kepler's call() passes it on as "the agent: …". */
function refusal(raw: string): { code?: string; message: string } {
  const text = raw.replace(/^(Uncaught )?(ConvexError: )?/, '').replace(new RegExp(`^${CANVAS_NAME}: `), '').trim();
  try {
    const j = JSON.parse(text) as { error?: string; message?: string };
    if (j && typeof j.message === 'string') return { code: j.error, message: j.message };
  } catch {}
  return { message: text };
}

const QUOTA = /session hours|limit of concurrent|already have a session running|sessions are paused|not set up yet|session could not start/i;

/** The server's stable codes for Studio refusals; the generic ones by status come back when Studio gave no specific reason. */
const SPECIFIC = ['canvas_not_found', 'chat_not_found', 'chat_not_on_canvas', 'project_not_found', 'request_id_conflict', 'question_unavailable'];
const specific = (code: string | undefined): boolean => SPECIFIC.some((name) => isCode(code, name));

export function startFailure(raw: string, given?: string): StartFailure {
  const parsed = refusal(raw), code = given ?? parsed.code, message = parsed.message;
  if (isCode(code, 'request_id_conflict')) return { kind: 'conflict', rotate: true, message: `${CANVAS_NAME} already started a chat from an earlier version of this brief, so it’s on its way to Agents. Send again to start this version as another chat.` };
  if (isCode(code, 'canvas_not_found') || isCode(code, 'project_not_found')) return { kind: 'missing', message: `That canvas or project isn’t in ${CANVAS_NAME} anymore. Pick another place or a new canvas.` };
  if (isCode(code, 'studio_unavailable')) return { kind: 'starting', message: `Your ${CANVAS_NAME} session is still starting. Send again in a minute; it won’t send twice.` };
  if (specific(code)) return { kind: 'other', message: `${CANVAS_NAME} didn’t start the chat: ${message}` };
  if (/endpoint does not exist/i.test(message)) return { kind: 'starting', message: `Your ${CANVAS_NAME} session is running an older ${CANVAS_NAME} that can’t start chats. Restart the session in ${CANVAS_NAME}, then send again; it won’t send twice.` };
  if (/Tool \w*chat_start not found/i.test(message)) return { kind: 'other', message: 'The agent hasn’t turned on new chats for Kepler yet (its chat_start tool isn’t available to Kepler’s sign-in).' };
  if (/requestId already started a different chat|\b409\b/i.test(message)) {
    return { kind: 'conflict', rotate: true, message: `${CANVAS_NAME} already started a chat from an earlier version of this brief, so it’s on its way to Agents. Send again to start this version as another chat.` };
  }
  if (code === 'rate_limited' || QUOTA.test(message)) return { kind: 'quota', message: `${CANVAS_NAME} can’t start a session: ${message.replace(/\.$/, '')}.` };
  if (code === 'not_found' || /not found|doesn.t exist|does not exist|\b404\b/i.test(message)) {
    return { kind: 'missing', message: `That canvas or project isn’t in ${CANVAS_NAME} anymore. Pick another place or a new canvas.` };
  }
  if (code === 'upstream_error' || /is starting|session is ready|\b503\b/i.test(message)) return { kind: 'starting', message: `Your ${CANVAS_NAME} session is still starting. Send again in a minute; it won’t send twice.` };
  if (code === 'auth_required' || code === 'auth_invalid' || /\b401\b|sign in to/i.test(message)) return { kind: 'signin', message: `Sign in to ${CANVAS_NAME} again from Kepler settings, then send.` };
  return { kind: 'other', message: message.startsWith(CANVAS_NAME) ? message : `${CANVAS_NAME} didn’t start the chat: ${message}` };
}

export type StartResult = { ok: true; canvasId: string; chatId: string; url: string; key: string } | { ok: false; failure: StartFailure };

/**
 * A reply the agent refused because the chat's canvas isn't in your current hosted session (an older workspace's
 * chat): chat_send always goes to the live session. The reply box keeps the text and offers to continue
 * it in a new chat instead.
 */
const GONE_CODES = ['canvas_not_found', 'chat_not_found', 'chat_not_on_canvas'];
/** Decided by the server's code; Studio's wording is matched only when no specific code came back (an older server, or a generic status code). */
export const goneChat = (code: string | undefined, raw: string): boolean =>
  specific(code) ? GONE_CODES.some((name) => isCode(code, name)) : /canvas not found|canvas chat does not exist|chat does not belong to the canvas/i.test(raw);

/** "Continue in a new chat": the unsent reply becomes the brief of a new canvas named after the old one. */
export function continueArgs(text: string, requestId: string, canvasTitle?: string): { args: StartArgs } | { error: string } {
  const title = (canvasTitle ?? '').replace(/ › Chat \d+$/, '').trim().slice(0, TITLE_MAX);
  return startArgs({ brief: text, title, place: NEW_CANVAS, requestId, files: [] });
}

/** The chat a start opens, as Agents keys it. */
export const startedChatKey = (r: { canvasId: string; chatId: string }): string => `${CANVAS}:${r.canvasId}:${r.chatId}`;
