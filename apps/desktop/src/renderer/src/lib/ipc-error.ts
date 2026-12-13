/** Electron IPC prefixes the main-process message and drops `error.cause`. */
export function errorText(err: unknown): string {
  let msg = err instanceof Error ? err.message : String(err);
  msg = msg.replace(/^Error invoking remote method '[^']+':\s*/i, '');
  msg = msg.replace(/^(?:TypeError|Error):\s*/, '');
  return msg;
}
