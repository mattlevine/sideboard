import { describe, expect, it, vi } from 'vitest';
import { CAN_USE_TOOL_SHADOWED_CODE, muteCanUseToolShadowedWarning } from './claude-sdk-warnings.js';

describe('muteCanUseToolShadowedWarning', () => {
  function fakeProcess() {
    const emitted = vi.fn();
    const proc = { emitWarning: emitted as unknown as NodeJS.Process['emitWarning'] };
    muteCanUseToolShadowedWarning(proc);
    return { proc, emitted };
  }

  it('drops the SDK warning that bypass skips canUseTool', () => {
    const { proc, emitted } = fakeProcess();
    // The SDK's own call shape.
    proc.emitWarning("canUseTool will not be invoked: permissionMode 'bypassPermissions' …", {
      code: CAN_USE_TOOL_SHADOWED_CODE,
    });
    expect(emitted).not.toHaveBeenCalled();
  });

  it('keeps every other warning', () => {
    const { proc, emitted } = fakeProcess();
    proc.emitWarning('punycode is deprecated', { type: 'DeprecationWarning', code: 'DEP0040' });
    proc.emitWarning('plain');
    expect(emitted).toHaveBeenCalledTimes(2);
    expect(emitted.mock.calls[0]).toEqual(['punycode is deprecated', { type: 'DeprecationWarning', code: 'DEP0040' }]);
  });

  it('silences the real process warning and leaves the others', async () => {
    const original = process.emitWarning;
    const seen: string[] = [];
    const onWarning = (w: Error & { code?: string }) => seen.push(w.code ?? w.message);
    process.on('warning', onWarning);
    try {
      muteCanUseToolShadowedWarning();
      process.emitWarning('shadowed', { code: CAN_USE_TOOL_SHADOWED_CODE });
      process.emitWarning('still here', { code: 'SIDEBOARD_TEST_OTHER' });
      await new Promise((r) => setImmediate(r));
    } finally {
      process.emitWarning = original;
      process.off('warning', onWarning);
    }
    expect(seen).toEqual(['SIDEBOARD_TEST_OTHER']);
  });
});
