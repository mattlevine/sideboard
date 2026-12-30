import { envPathProblem, filterEnvFile } from './filter.js';
import { MAX_ENV_FILE_BYTES, MAX_ENV_FILES, MAX_ENV_TOTAL_BYTES, type EnvDelivery, type EnvFile, type LeftOut, type LeftOutWhy } from './wire.js';

/**
 * What the cloud host keeps of what arrived (docs/system/self-hosted-cloud.md
 * §25.5, C4). It trusts nothing about the sender: a file that the filter would
 * still change, a path that is not a plain file in the checkout, or one over
 * the limits is not stored, and the sender is told which.
 */

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const WHY = new Set<LeftOutWhy>(['token', 'connection', 'vpn', 'private-key', 'settings-local', 'outside', 'too-large', 'total-too-large', 'unreadable', 'not-a-file', 'edited', 'unpushed']);

export function acceptEnvFiles(rawFiles: unknown, rawLeft: unknown): { delivery: EnvDelivery; refused: LeftOut[] } {
  const files: EnvFile[] = [];
  const refused: LeftOut[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const raw of Array.isArray(rawFiles) ? rawFiles.slice(0, MAX_ENV_FILES) : []) {
    const { path, data, ignored } = (raw ?? {}) as Partial<EnvFile>;
    if (typeof path !== 'string' || path.length > 500 || seen.has(path)) continue;
    seen.add(path);
    const refuse = (why: LeftOutWhy) => refused.push({ file: path, why });
    const problem = envPathProblem(path);
    if (problem) {
      refuse(problem);
      continue;
    }
    if (typeof data !== 'string' || data.length > MAX_ENV_FILE_BYTES * 2 || !BASE64.test(data)) {
      refuse('too-large');
      continue;
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > MAX_ENV_FILE_BYTES) {
      refuse('too-large');
      continue;
    }
    const filtered = filterEnvFile(path, bytes);
    if (!filtered.content || filtered.left.length) {
      refuse(filtered.left[0]?.why ?? 'token');
      continue;
    }
    if (total + bytes.length > MAX_ENV_TOTAL_BYTES) {
      refuse('total-too-large');
      continue;
    }
    total += bytes.length;
    files.push({ path, data, ignored: ignored === true });
  }
  const left = (Array.isArray(rawLeft) ? rawLeft.slice(0, 500) : []).flatMap((l: Partial<LeftOut>) =>
    typeof l?.file === 'string' && WHY.has(l.why!) ? [{ file: l.file.slice(0, 500), ...(typeof l.key === 'string' ? { key: l.key.slice(0, 200) } : {}), why: l.why! }] : [],
  );
  return { delivery: { files, left: [...left, ...refused] }, refused };
}
