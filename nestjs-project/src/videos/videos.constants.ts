export const ALLOWED_VIDEO_CONTENT_TYPES = [
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
] as const;

// Contract ceiling (10 GiB); VIDEO_MAX_SIZE_BYTES may only lower it.
export const MAX_VIDEO_SIZE_BYTES = 10737418240;

export const VIDEO_SLUG_MAX_ATTEMPTS = 5;

export const MAX_PROCESSING_ERROR_LENGTH = 1000;

export const videoStorageKeys = {
  original: (videoId: string): string => `videos/${videoId}/original`,
  thumbnail: (videoId: string): string => `videos/${videoId}/thumbnail.jpg`,
} as const;
