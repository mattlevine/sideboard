import { CLAUDE_CODE_VERSION, CODEX_VERSION } from '../cloud/harness-pins.js';

/**
 * The versions the session-resume test (session-resume.e2e.test.ts) runs a
 * session across: the cloud's pin (`harness-pins.ts`) and the newer "peer"
 * the person's Mac runs (docs/system/self-hosted-cloud.md §25.2, §26.2).
 * A session is written on one and resumed on the other, then back.
 * `scripts/install-resume-clis.sh` reads this file, so a bump is one edit.
 */
export const CLAUDE_CODE_RESUME_PEER = '2.1.358';
export const CODEX_RESUME_PEER = '0.180.0';

export const RESUME_CLAUDE_VERSIONS = [CLAUDE_CODE_VERSION, CLAUDE_CODE_RESUME_PEER] as const;
export const RESUME_CODEX_VERSIONS = [CODEX_VERSION, CODEX_RESUME_PEER] as const;
