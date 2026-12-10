import { randomBytes } from 'node:crypto';

export const VIDEO_SLUG_LENGTH = 11;

// 64 random bits rendered as 11 URL-safe characters.
export function generateVideoSlug(): string {
  return randomBytes(8).toString('base64url');
}
