/**
 * Settings reads race with saves: the modal's first read can land after a save
 * made from the screen it opened on. A read that started before the latest save
 * is stale and must not replace what the save returned.
 */
export function createSettingsReadGuard() {
  let saves = 0;
  return {
    /** A save's result was applied. */
    saved(): void {
      saves += 1;
    },
    /** A read is starting. The check is false once a save landed after this point. */
    begin(): () => boolean {
      const at = saves;
      return () => at === saves;
    },
  };
}
