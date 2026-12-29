/**
 * What a state file may not be called (docs/system/cloud-automations-grant.md).
 * A state file is data: what a run writes there goes back to the Mac, so none
 * may be anything that runs, or that a tool runs things from. The Mac, the
 * cloud host and the machine all ask here, so none accepts what another
 * refuses.
 */
import { posix } from 'node:path';

const CODE_EXTENSIONS = new Set(
  (
    'app applescript awk bash bat bin c cc cjs class clj cmd command cpp csh cts dll dylib egg elf erl ex exe exs ' +
    'fish go h jar java js jsx kt kts ksh lua m mjs mk mm mts nix node php pl plist pm ps1 psm1 pth py pyc pyd pyo pyw pyz r rb ' +
    'rs scala scpt sed sh so swift tcl tool ts tsx vbs wasm whl workflow zip zsh'
  ).split(' '),
);
const CODE_NAMES = new Set(
  (
    'makefile dockerfile rakefile gemfile justfile package.json .gitconfig .envrc .zshrc .zshenv .zprofile .zlogin .zlogout ' +
    '.bashrc .bash_profile .bash_login .bash_logout .profile .kshrc .cshrc .tcshrc .login'
  ).split(' '),
);

export function isCodeName(path: string): boolean {
  const name = posix.basename(path).toLowerCase();
  return CODE_EXTENSIONS.has(posix.extname(name).slice(1)) || CODE_NAMES.has(name);
}
