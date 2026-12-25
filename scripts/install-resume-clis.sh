#!/usr/bin/env bash
# Installs the harness CLIs the session-resume test (packages/core/src/mirror/session-resume.e2e.test.ts)
# runs: each pinned version and its newer "peer", one npm prefix per version, so the test can run any
# pair side by side. The versions come from the two TypeScript files that name them, so a bump there
# is the only edit (docs/system/self-hosted-cloud.md §25.2).
#
#   scripts/install-resume-clis.sh [DIR]     # default DIR: .context/resume-clis
#   RESUME_CLIS_DIR=DIR pnpm --filter @sideboard-ai/core exec vitest run src/mirror/session-resume.e2e.test.ts
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="${1:-$ROOT/.context/resume-clis}"
mkdir -p "$DIR"
DIR="$(cd "$DIR" && pwd)"

# const NAME FILE: the quoted value of `export const NAME = '...'` in packages/core/src/FILE.
const() {
  sed -n "s/^export const $1 = '\\([^']*\\)'.*/\\1/p" "$ROOT/packages/core/src/$2" | head -n1
}
CLAUDE_VERSIONS=("$(const CLAUDE_CODE_VERSION cloud/harness-pins.ts)" "$(const CLAUDE_CODE_RESUME_PEER mirror/resume-versions.ts)")
CODEX_VERSIONS=("$(const CODEX_VERSION cloud/harness-pins.ts)" "$(const CODEX_RESUME_PEER mirror/resume-versions.ts)")

# install_one TOOL PACKAGE VERSION EXPECTED_VERSION_OUTPUT
install_one() {
  local tool="$1" pkg="$2" version="$3" expect="$4" prefix="$DIR/$1-$3"
  if [ -z "$version" ]; then echo "no version found for $tool" >&2; exit 1; fi
  if [ ! -x "$prefix/bin/$tool" ] || [ "$("$prefix/bin/$tool" --version 2>/dev/null | head -n1)" != "$expect" ]; then
    rm -rf "$prefix"
    npm install -g --prefix "$prefix" --registry=https://registry.npmjs.org --omit=dev --no-audit --no-fund "$pkg@$version" >"$DIR/$tool-$version.log" 2>&1 \
      || { tail -5 "$DIR/$tool-$version.log" >&2; echo "installing $pkg@$version failed" >&2; exit 1; }
  fi
  local got
  got="$("$prefix/bin/$tool" --version | head -n1)"
  [ "$got" = "$expect" ] || { echo "$tool in $prefix reports '$got', wanted '$expect'" >&2; exit 1; }
  echo "$tool $version ok ($prefix)"
}

for v in "${CLAUDE_VERSIONS[@]}"; do install_one claude @anthropic-ai/claude-code "$v" "$v (Claude Code)"; done
for v in "${CODEX_VERSIONS[@]}"; do install_one codex @openai/codex "$v" "codex-cli $v"; done
