import { describe, expect, it } from 'vitest';
import { createSettingsReadGuard } from './settings-read-guard';

describe('createSettingsReadGuard', () => {
  it('keeps a read that no save overtook', () => {
    const guard = createSettingsReadGuard();
    const fresh = guard.begin();
    expect(fresh()).toBe(true);
  });

  it('drops the initial read when a save lands before it returns', () => {
    const guard = createSettingsReadGuard();
    const initialRead = guard.begin();
    guard.saved();
    expect(initialRead()).toBe(false);
    expect(guard.begin()()).toBe(true);
  });
});
