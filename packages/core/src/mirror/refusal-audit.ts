import type { AuditEntry } from '../cloud/audit-log.js';
import { loggableType, type RecordRefusal } from './session-accept.js';

/**
 * The one way a host logs a session record the receiver turned away
 * (docs/system/self-hosted-cloud.md §25.2): `sessionAcceptOptions(harness, id, refusalAudit(audit))`. The CLIs update
 * themselves and write record types nobody has judged yet; each refusal says which, so a person can decide whether the
 * type belongs on the list (`session-accept.ts`) or stays out.
 *
 * The audit record holds the harness, the file's name (not its folder: that holds the person's directory names), the
 * record's type name (already cut to 40 characters and cleaned), the receiver's reason, and, when the caller knows it,
 * the CLI's version. It never holds anything of a line's content: the reason names only fixed words and fixed field
 * paths (`record-shapes.ts`), and this function builds the record from named fields, not by spreading the refusal.
 */

export const SESSION_RECORD_REFUSED = 'session-record-refused';

export type AuditFn = (event: string, data: AuditEntry['data']) => void;

/** A name fit for a log: the last part of a path, cut and cleaned. */
function fileNameOf(path: string): string {
  return (path.split('/').pop() ?? '').slice(0, 80).replace(/[^A-Za-z0-9._-]/g, '?');
}

/** A version or other label the host supplies: short, no spaces or paths. */
function labelOf(text: string): string {
  return text.slice(0, 40).replace(/[^A-Za-z0-9._:+-]/g, '?');
}

/** The audit record for one refusal (`event` and `data` for `AuditFn`), with no line content. */
export function refusalRecord(refusal: RecordRefusal, context: { cli?: string } = {}): { event: string; data: AuditEntry['data'] } {
  return {
    event: SESSION_RECORD_REFUSED,
    data: {
      harness: refusal.harness,
      file: fileNameOf(refusal.path),
      ...(refusal.recordType ? { recordType: loggableType(refusal.recordType) } : {}),
      why: refusal.why.slice(0, 300),
      ...(context.cli ? { cli: labelOf(context.cli) } : {}),
    },
  };
}

/**
 * An `onRefused` for `sessionAcceptOptions` that writes each refusal to `audit` (the host's `audit(event, data)`).
 * `context.cli`: the CLI version the host runs or was told of (the pin, `harness-pins.ts`, for a cloud workspace),
 * when it has one; the harness id is in every record regardless.
 */
export function refusalAudit(audit: AuditFn, context: { cli?: string } = {}): (refusal: RecordRefusal) => void {
  return (refusal) => {
    const { event, data } = refusalRecord(refusal, context);
    audit(event, data);
  };
}
