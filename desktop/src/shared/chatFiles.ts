// What a plain chat in Agents › Chats can attach, and which models read it: images and PDFs go to the model with the
// message in its provider's own format (convex/providers/models.ts). Your own Anthropic or OpenAI key takes both, an
// OpenAI-compatible server takes images (its model has to read them), and the deployment's house model takes text only,
// so a chat on it can't attach anything. The Mac, the phone and Convex share this file, so the composer refuses what
// the backend would.
import type { AgentModelRef, AgentModelStatus } from './agentModels';

export type ChatFileKind = 'image' | 'pdf';

const MIB = 1024 * 1024;
/** Anthropic refuses an image over 5 MB, so that's every provider's limit here. */
export const CHAT_IMAGE_MAX = 5 * MIB;
/**
 * One message's files together, and the most of the chat's files (newest first) a reply sends again. Convex reads them
 * and writes the request as base64 inside its 64 MB action memory, so this stays well under every provider's own limit.
 */
export const CHAT_FILES_MAX = 8 * MIB;
export const CHAT_PDF_MAX = CHAT_FILES_MAX;

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Which kind of attachment a media type is, or null when no model here reads it. */
export const chatFileKind = (type: string): ChatFileKind | null => (IMAGE_TYPES.includes(type) ? 'image' : type === 'application/pdf' ? 'pdf' : null);

/** What a model on this kind of provider reads besides text. */
export function chatTakes(kind: string, model: string): ChatFileKind[] {
  const m = model.toLowerCase();
  if (kind === 'anthropic') return /claude-(2|instant)/.test(m) ? [] : ['image', 'pdf'];
  if (kind === 'openai') return /^(gpt-3\.5|o1-mini|o1-preview|o3-mini|davinci|babbage)/.test(m) ? [] : ['image', 'pdf'];
  if (kind === 'openaiCompatible') return ['image'];
  return [];
}

/** The picker's filter for what a model reads, HEIC and AVIF included since Kepler converts them to JPEG. */
export const chatAccept = (takes: readonly ChatFileKind[]): string =>
  [...(takes.includes('image') ? ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/heic', 'image/heif', '.heic', '.heif'] : []), ...(takes.includes('pdf') ? ['application/pdf'] : [])].join(',');

const kinds = (takes: readonly ChatFileKind[]): string => takes.map((k) => (k === 'image' ? 'PNG, JPEG, GIF and WebP images' : 'PDFs')).join(' and ');

/** Why this file can't go to a model that reads `takes`, or null when it can. */
export function chatFileRefusal(takes: readonly ChatFileKind[], f: { name: string; type: string; size: number }): string | null {
  const kind = chatFileKind(f.type);
  if (!kind || !takes.includes(kind)) return takes.length ? `${f.name} can’t go to this model: it reads ${kinds(takes)}.` : `${f.name} can’t go to this model: it reads text only.`;
  if (f.size < 1) return `${f.name} is empty.`;
  const max = kind === 'image' ? CHAT_IMAGE_MAX : CHAT_PDF_MAX;
  if (f.size > max) return `${f.name} is over the ${max / MIB} MB limit for ${kind === 'image' ? 'an image' : 'a PDF'}.`;
  return null;
}

/**
 * The model a plain chat runs on, as Convex resolves it (convex/models.ts chatRuns): the first pick whose key or sign-in
 * is still there (the chat's own, then Settings › Chats' default), else the model in use; null when nothing answers.
 */
export function chatRunsOn(status: AgentModelStatus | undefined, ...picks: (AgentModelRef | null | undefined)[]): { kind: string; model: string } | null {
  if (!status) return null;
  for (const p of picks) {
    if (!p) continue;
    if (status.house && p.provider === status.house.id) return { kind: 'house', model: p.model };
    const row = status.providers.find((r) => r._id === p.provider);
    if (row) return { kind: row.kind, model: p.model };
  }
  return status.active ? { kind: status.active.kind, model: status.active.model } : null;
}
