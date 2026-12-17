// For tests: a secret sealed the way rows stored before v3 hold it (tokens.ts), so a fixture row stands for data a
// deployment already has. Unbound v2 tokens open in any field, as they did. Convex skips this file, since its name has two dots.
declare const process: { env: Record<string, string | undefined> };

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** `token` sealed as `kepler-enc:v2:<kid>:<iv>:<ciphertext>` under KEPLER_ENCRYPTION_KEY. */
export async function sealedBefore(token: string): Promise<string> {
  const raw = Uint8Array.from(atob(process.env.KEPLER_ENCRYPTION_KEY ?? ''), (c) => c.charCodeAt(0));
  const hmac = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const id = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, new TextEncoder().encode('kepler-enc key id')));
  const kid = Array.from(id.slice(0, 4), (b) => b.toString(16).padStart(2, '0')).join('');
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token)));
  return `kepler-enc:v2:${kid}:${b64(iv)}:${b64(sealed)}`;
}
