import { fetchWithSession } from './apiClient';

/**
 * A picture the owner attached to an earlier message, as an address a page can show. The bytes need the
 * session, so they are fetched with it and handed back as a blob address; `null` when they cannot be had
 * (the desktop bridge carries text only), and the chip then shows the file name instead.
 * Loaded on demand: a thread without kept pictures never pays for it.
 */
export async function fetchPictureUrl(path: string): Promise<string | null> {
  if (window.kepler?.requestCommandCenter || !path.startsWith('/api/v1/')) return null;
  const response = await fetchWithSession(path);
  return response?.ok ? URL.createObjectURL(await response.blob()) : null;
}
