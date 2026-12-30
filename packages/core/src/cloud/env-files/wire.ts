/**
 * A workspace's env files on their way to its cloud copy
 * (docs/system/self-hosted-cloud.md §25.5, C4). They travel on this path and
 * never inside a git bundle. Types and limits only: no Node, so the mirror's
 * wire file, which the phone imports, can name them.
 */

export type EnvFile = {
  /** Relative to the checkout, with `/`. */
  path: string;
  /** base64 of what is sent: the file without the lines that are left out. */
  data: string;
  /** Git ignores it on the Mac, so the cloud checkout ignores it too. */
  ignored: boolean;
};

export type LeftOutWhy =
  | 'token'
  | 'connection'
  | 'vpn'
  | 'private-key'
  | 'settings-local'
  | 'outside'
  | 'too-large'
  | 'total-too-large'
  | 'unreadable'
  | 'not-a-file'
  | 'tracked-there'
  | 'edited'
  | 'unpushed';

/** A file, or one entry of it, that did not go. Names only, never a value. */
export type LeftOut = { file: string; key?: string; why: LeftOutWhy };

export type EnvDelivery = { files: EnvFile[]; left: LeftOut[] };

export const MAX_ENV_FILE_BYTES = 256 * 1024;
export const MAX_ENV_TOTAL_BYTES = 1024 * 1024;
export const MAX_ENV_FILES = 100;

export const LEFT_OUT_TEXT: Record<LeftOutWhy, string> = {
  token: 'a GitHub, Fly or Sprites token',
  connection: 'it holds a connected Vercel or Supabase token, which goes only from Settings → Connectors',
  vpn: 'a VPN config or VPN credential',
  'private-key': 'a private key',
  'settings-local': 'settings.local.toml stays on the Mac',
  outside: 'it is, or links, outside the workspace',
  'too-large': 'it is over 256 KB',
  'total-too-large': 'env files together pass 1 MB',
  unreadable: 'it could not be read',
  'not-a-file': 'it is not a file',
  'tracked-there': 'the cloud checkout has its own committed file there',
  edited: 'committed, with changes not committed: the cloud gets the committed version',
  unpushed: 'committed but not pushed: the cloud gets it once you push',
};

/** `GH_TOKEN in .env (a GitHub, Fly or Sprites token)`. */
export const leftOutLine = (l: LeftOut): string => `${l.key ? `${l.key} in ${l.file}` : l.file} (${LEFT_OUT_TEXT[l.why]})`;
