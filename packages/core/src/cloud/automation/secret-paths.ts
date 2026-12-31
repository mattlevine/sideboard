/**
 * Files a prompt run may not name, told from the path alone, so every side
 * answers the same: they hold keys, sign-ins or what someone typed. On top of
 * `namedPathProblem` (named-files.ts); command automations keep that one only.
 * Compared without case, as the Mac's disk does. A key kept in a file with an
 * ordinary name is not caught here.
 */

const NAMES = new Set([
  '.netrc',
  '.npmrc',
  '.yarnrc.yml',
  '.pypirc',
  '.pgpass',
  '.envrc',
  '.git-credentials',
  '.claude.json',
  '.credentials.json',
  '.mcp.json',
  'mcp.json',
  'auth.json',
  'oauth_creds.json',
  'credentials',
  'token.json',
  '.zsh_history',
  '.bash_history',
]);
const PATTERNS = [
  // `.env`, `.env.local`, `.env-local`, `prod.env`, `secrets.env.bak`; `env.example` and `env.py` are not.
  /\.env($|[._-])/,
  /^(secrets?|credentials?|client[_-]secrets?)([._-].*)?\.(json|ya?ml|toml|env|txt|ini)$/,
  /service[._-]?account.*\.json$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/,
  /\.(pem|key|p12|pfx|keystore|jks|ppk)$/,
];
/** Folders of a tool's sign-in, wherever they are. */
const FOLDERS = ['.config/gh', '.config/gcloud', '.config/github-copilot', '.copilot', '.docker', '.kube', '.azure', '.fly', '.supabase', '.vercel', '.terraform.d'];
/** In an agent's own home folder, only what instructs it: its settings, sign-in and transcripts are beside it. */
const AGENT_HOMES = ['.claude/', '.codex/'];
const INSTRUCTIONS = /^\.(claude|codex)\/([^/]+\.md|(skills|agents|commands|rules|prompts)\/.+|projects\/[^/]+\/memory\/.+)$/;
/** Of `~/Library`, only synced documents: app data, Sideboard's with its connected tokens among it, is the rest. */
const LIBRARY_DOCUMENTS = ['library/mobile documents/', 'library/cloudstorage/'];

/** Why a run may not name this file of the Mac's `home`; null when it may. `path` has passed `namedPathProblem`. */
export function secretPathProblem(path: string, home: string): string | null {
  const rel = path.slice(home.replace(/\/+$/, '').length + 1).toLowerCase();
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  const secret =
    NAMES.has(name) ||
    PATTERNS.some((p) => p.test(name)) ||
    FOLDERS.some((f) => `/${rel}`.includes(`/${f}/`)) ||
    (AGENT_HOMES.some((h) => rel.startsWith(h)) && !INSTRUCTIONS.test(rel)) ||
    (rel.startsWith('library/') && !LIBRARY_DOCUMENTS.some((d) => rel.startsWith(d)));
  return secret ? `Keys and sign-ins are not sent: ${path}` : null;
}
