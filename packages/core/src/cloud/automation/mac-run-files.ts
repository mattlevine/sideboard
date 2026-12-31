/**
 * The files of a prompt automation's approval, read from this Mac for the
 * upload (docs/system/cloud-automations-mac.md): the approved paths only, each
 * checked as it is read (named-files.ts). Nothing is listed.
 */
import { SOURCE_BYTES_MAX, STATE_BYTES_MAX } from './grant.js';
import { asUpload } from './mac-grant.js';
import { NamedFileError, namedFileStamp, readNamedFile, type NamedFile } from './named-files.js';
import type { RunUses } from './run-uses.js';
import type { AutomationFile, AutomationFileRole } from './types.js';

type Uses = Pick<RunUses, 'source' | 'instructions' | 'state'>;

/** What the run reads: the source files and the instruction files, which go alike. */
export const readOnlyPaths = (uses: Pick<Uses, 'source' | 'instructions'>): string[] => [...uses.source, ...uses.instructions];

export function readRunFiles(
  uses: Uses,
  role: AutomationFileRole,
  home: string,
  privateDirs: readonly string[],
): Array<NamedFile & { role: AutomationFileRole }> {
  const max = role === 'source' ? SOURCE_BYTES_MAX : STATE_BYTES_MAX;
  // A state file the job has not written yet is not there to send.
  const paths = role === 'source' ? readOnlyPaths(uses) : uses.state.filter((path) => namedFileStamp(path) !== null);
  let total = 0;
  return paths.map((path) => {
    const file = readNamedFile(path, { home, role, maxBytes: max, privateDirs });
    total += file.bytes.length;
    if (total > max) throw new NamedFileError(`The ${role === 'source' ? 'files it reads' : 'state files'} are over ${max / 1024 / 1024} MB together`);
    return { ...file, role };
  });
}

export const uploadRunFiles = (uses: Uses, role: AutomationFileRole, home: string, privateDirs: readonly string[]): AutomationFile[] =>
  asUpload(readRunFiles(uses, role, home, privateDirs));
