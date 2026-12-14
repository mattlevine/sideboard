/**
 * The Agent SDK warns `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` whenever
 * `canUseTool` is set under `bypassPermissions`. That warning is wrong for
 * Sideboard's runner: Claude Code still sends bypass-immune asks under bypass
 * (a dangerous `rm`, restricted mode, blocked outside reads, connector file
 * sends), tools that require user interaction, and the person's own ask rules.
 * Without the callback those asks are denied ("no approval surface"), so the
 * runner keeps it and drops only this warning, which otherwise lands on stderr
 * and reads like the turn's failure.
 */
export const CAN_USE_TOOL_SHADOWED_CODE = 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED';

type EmitWarning = NodeJS.Process['emitWarning'];

/** Drop the SDK's canUseTool-shadowed warning. Every other warning still prints. */
export function muteCanUseToolShadowedWarning(proc: Pick<NodeJS.Process, 'emitWarning'> = process): void {
  const original = proc.emitWarning;
  const filtered = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    // The SDK's only call: emitWarning(message, { code: CAN_USE_TOOL_SHADOWED_CODE }).
    if ((rest[0] as { code?: unknown } | undefined)?.code === CAN_USE_TOOL_SHADOWED_CODE) return;
    return (original as (...args: unknown[]) => void).call(this, warning, ...rest);
  };
  proc.emitWarning = filtered as EmitWarning;
}
