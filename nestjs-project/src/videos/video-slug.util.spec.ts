import { VIDEO_SLUG_LENGTH, generateVideoSlug } from './video-slug.util';

describe('generateVideoSlug', () => {
  it('should return an 11-character URL-safe slug', () => {
    expect(generateVideoSlug()).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(VIDEO_SLUG_LENGTH).toBe(11);
  });

  it('should not repeat across 1000 generations', () => {
    const slugs = new Set(Array.from({ length: 1000 }, generateVideoSlug));
    expect(slugs.size).toBe(1000);
  });
});
