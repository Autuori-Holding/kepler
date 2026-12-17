// Your profile: the name, the line under it and the photo, kept in Convex prefs so they come from your data
// rather than the code, and so Kepler Agent can call you by name. Mac and Convex share this file.

/** The prefs rows that hold the profile. */
export const PROFILE_PREFS = { name: 'profileName', title: 'profileTitle', photo: 'profilePhoto' } as const;
export type ProfileField = keyof typeof PROFILE_PREFS;

export const NAME_MAX = 60;
/** A photo is a small data URL the Mac makes from the picture you choose (PHOTO_SIZE square). */
export const PHOTO_SIZE = 256;
export const PHOTO_MAX = 200_000;

/** Whether a value may be stored for a profile field; an empty one clears it. */
export const PROFILE_VALID: Record<string, (value: string) => boolean> = {
  [PROFILE_PREFS.name]: (value) => value.length <= NAME_MAX,
  [PROFILE_PREFS.title]: (value) => value.length <= NAME_MAX,
  [PROFILE_PREFS.photo]: (value) => !value || (value.length <= PHOTO_MAX && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(value)),
};

/** What Kepler Agent calls you: the first name of your profile, or "the user" before you set one. */
export const callName = (name?: string | null): string => name?.trim().split(/\s+/)[0] || 'the user';

/** The letters of the initials avatar: first and last name, or "?" without a name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (!words.length) return '?';
  const first = (w: string) => (/[\p{L}\p{N}]/u.exec(w)?.[0] ?? '').toUpperCase();
  return words.length === 1 ? first(words[0]) : first(words[0]) + first(words[words.length - 1]);
}
