import { describe, expect, it } from 'vitest';
import { claimImageRequest, dropPendingImages, IMAGE_WAIT_MS, imageCacheKey, publishImage, watchLinkDrop } from './media-cache';

describe('claimImageRequest', () => {
  it('asks once while in flight, again after IMAGE_WAIT_MS, never once answered', () => {
    const key = imageCacheKey('c1', 'shot.png');
    expect(claimImageRequest(key, 1_000)).toBe(true);
    expect(claimImageRequest(key, 2_000)).toBe(false);
    expect(claimImageRequest(key, 1_000 + IMAGE_WAIT_MS)).toBe(true);
    publishImage(key, 'data:image/png;base64,AA==');
    expect(claimImageRequest(key, 99_999_999)).toBe(false);
  });

  it('asks again right after the link drops, and tells waiters', () => {
    const key = imageCacheKey('c1', 'dropped.png');
    let told = 0;
    const unwatch = watchLinkDrop(() => (told += 1));
    expect(claimImageRequest(key, 1_000)).toBe(true);
    dropPendingImages();
    expect(told).toBe(1);
    expect(claimImageRequest(key, 1_001)).toBe(true);
    unwatch();
    dropPendingImages();
    expect(told).toBe(1);
  });
});
