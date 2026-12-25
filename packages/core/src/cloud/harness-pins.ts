/**
 * The harness CLIs every cloud machine runs, pinned
 * (docs/system/self-hosted-cloud.md §21.3, slices SL0 and H0). A Sprite's default
 * image ships other versions, so the template and the host Sprite install
 * these. The two Dockerfiles carry the same numbers as build args
 * (harness-pins.test.ts holds them together).
 *
 * A bump changes how a launch behaves (flags, which env holds a key): check
 * harness-launch.ts against the new versions first. Claude's and Codex's pins
 * must also stay inside what the session resume test passes (F15).
 *
 * Antigravity (`agy`) has no pin yet: its installer is a script that downloads
 * whatever is current and updates itself, from a host the template's network
 * does not allow. H3 settles how it is installed and pinned (§27.3).
 */
export const CLAUDE_CODE_VERSION = '2.1.347';
export const CODEX_VERSION = '0.177.4';
export const OPENCODE_VERSION = '1.19.6';
export const COPILOT_VERSION = '1.0.129';
export const BRIGHTSY_VERSION = '0.1.12';
/** A library, not a command: the Cursor runner imports it. */
export const CURSOR_SDK_VERSION = '1.7.0';

export const HARNESS_PREFIX = '/usr/local/lib/sideboard-harness';

/** Named in the install, so a machine's npm settings cannot move it off the host the setup's network allows. */
export const HARNESS_REGISTRY = 'https://registry.npmjs.org';

/** What `<tool> --version` prints (its first line) for each pinned CLI, with `$V` for the pin; `sh` code that prints it. */
export const HARNESS_CLIS = [
  { tool: 'claude', pkg: '@anthropic-ai/claude-code', version: CLAUDE_CODE_VERSION, report: `/usr/local/bin/claude --version | cut -d' ' -f1` },
  { tool: 'codex', pkg: '@openai/codex', version: CODEX_VERSION, report: `/usr/local/bin/codex --version | sed 's/^codex-cli //'` },
  { tool: 'opencode', pkg: 'opencode-ai', version: OPENCODE_VERSION, report: '/usr/local/bin/opencode --version' },
  { tool: 'copilot', pkg: '@github/copilot', version: COPILOT_VERSION, report: `/usr/local/bin/copilot --version | head -1 | sed 's/^GitHub Copilot CLI //; s/[.]$//'` },
  { tool: 'brightsy', pkg: '@brightsy/cli', version: BRIGHTSY_VERSION, report: '/usr/local/bin/brightsy --version' },
] as const;

const SDK_REPORT = `/usr/local/bin/node -p "require('${HARNESS_PREFIX}/lib/node_modules/@cursor/sdk/package.json').version"`;

/**
 * Root, on a Sprite, after node is at /usr/local/bin/node: install the pinned
 * CLIs, point `/usr/local/bin` at them (replacing the default image's links),
 * and stop unless each reports its pin.
 */
export const HARNESS_INSTALL_STEP = `NPM="$(dirname "$(readlink -f /usr/local/bin/node)")/npm"
"$NPM" install -g --prefix ${HARNESS_PREFIX} --registry=${HARNESS_REGISTRY} --omit=dev ${[...HARNESS_CLIS.map((c) => `"${c.pkg}@${c.version}"`), `"@cursor/sdk@${CURSOR_SDK_VERSION}"`].join(' ')} >/tmp/harness-install.log 2>&1 || { tail -5 /tmp/harness-install.log >&2; echo "installing the harness CLIs failed" >&2; exit 1; }
chmod -R go-w ${HARNESS_PREFIX} && chmod -R a+rX ${HARNESS_PREFIX}
for tool in ${HARNESS_CLIS.map((c) => c.tool).join(' ')}; do ln -sfn ${HARNESS_PREFIX}/bin/$tool /usr/local/bin/$tool; done
pinned() { [ "$2" = "$3" ] || { echo "$1 is not $3" >&2; exit 1; }; }
${HARNESS_CLIS.map((c) => `pinned ${c.tool} "$(${c.report})" ${c.version}`).join('\n')}
pinned @cursor/sdk "$(${SDK_REPORT})" ${CURSOR_SDK_VERSION}
`;
