/** Node prints this as the last stderr line after a crash / uncaught exception. */
const NODE_VERSION_FOOTER = /^Node\.js v\d+/i;

/**
 * `process.emitWarning` output: `(node:5723) [CODE] Warning: …`, any
 * `…Warning:` type, and Node's `--trace-warnings` hint after it. A warning
 * is never why a turn failed or stopped, so it must not become lastError.
 */
const NODE_WARNING_LINE = /^\(node:\d+\) (?:\[[^\]]+\] )?\w*Warning: /;
const NODE_TRACE_WARNINGS_HINT = /^\(Use `\S+ --trace-(?:warnings|deprecation) \.\.\.` to show where the warning was created\)$/;

/** Node's own stderr lines that never explain a turn: the version footer and warnings. */
export function isNodeStderrNoise(line: string): boolean {
  const trimmed = line.trim();
  return [NODE_VERSION_FOOTER, NODE_WARNING_LINE, NODE_TRACE_WARNINGS_HINT].some((re) => re.test(trimmed));
}
