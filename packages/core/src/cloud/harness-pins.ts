/**
 * The harness CLIs every cloud machine runs, pinned
 * (docs/system/self-hosted-cloud.md §21.3, slice SL0). A Sprite's default
 * image ships other versions, so the template and the host Sprite install
 * these. The two Dockerfiles carry the same numbers as build args
 * (harness-pins.test.ts holds them together).
 *
 * A bump changes how a launch behaves (flags, which env holds a key): check
 * harness-launch.ts against the new versions first.
 */
export const CLAUDE_CODE_VERSION = '2.1.347';
export const CODEX_VERSION = '0.177.4';

export const HARNESS_PREFIX = '/usr/local/lib/sideboard-harness';

/** Named in the install, so a machine's npm settings cannot move it off the host the setup's network allows. */
export const HARNESS_REGISTRY = 'https://registry.npmjs.org';

/**
 * Root, on a Sprite, after node is at /usr/local/bin/node: install the pinned
 * CLIs, point `/usr/local/bin` at them (replacing the default image's links),
 * and stop unless each reports its pin.
 */
export const HARNESS_INSTALL_STEP = `NPM="$(dirname "$(readlink -f /usr/local/bin/node)")/npm"
"$NPM" install -g --prefix ${HARNESS_PREFIX} --registry=${HARNESS_REGISTRY} --omit=dev "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" >/tmp/harness-install.log 2>&1 || { tail -5 /tmp/harness-install.log >&2; echo "installing the harness CLIs failed" >&2; exit 1; }
chmod -R go-w ${HARNESS_PREFIX} && chmod -R a+rX ${HARNESS_PREFIX}
for tool in claude codex; do ln -sfn ${HARNESS_PREFIX}/bin/$tool /usr/local/bin/$tool; done
[ "$(/usr/local/bin/claude --version | cut -d' ' -f1)" = "${CLAUDE_CODE_VERSION}" ] || { echo "claude is not ${CLAUDE_CODE_VERSION}" >&2; exit 1; }
[ "$(/usr/local/bin/codex --version)" = "codex-cli ${CODEX_VERSION}" ] || { echo "codex is not ${CODEX_VERSION}" >&2; exit 1; }
`;
