# Self-hosted cloud workspace machine (docs/system/self-hosted-cloud.md §7).
# Build context is the monorepo root:
#   docker build -f apps/workspace/Dockerfile -t sideboard-workspace .
#
# Three uids: sideboard (the single-workspace host), agent (harnesses,
# terminals, run scripts), egress (the stub resolver and the transparent
# proxy); a fourth, sideboard-run, runs a prompt automation's approved command. PID 1 is the supervisor, as root: it installs nftables before any
# other process starts, hides /.fly/api, writes the taint marker, and stops
# the machine when the cloud host's signed lease runs out. No Fly credential
# and no flyctl config are in the image (§2.4). The base is pinned by digest
# (T10); harness CLIs are pinned by version.
FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY apps/workspace/package.json apps/workspace/
RUN pnpm install --frozen-lockfile --filter @sideboard-ai/workspace...

COPY packages/core packages/core
COPY apps/workspace apps/workspace
RUN pnpm --filter @sideboard-ai/core build && pnpm --filter @sideboard-ai/workspace build \
 && pnpm --filter @sideboard-ai/workspace deploy --prod /out

FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
ARG HARNESSES=1
ARG CLAUDE_CODE_VERSION=2.1.347
ARG CODEX_VERSION=0.177.4
ARG OPENCODE_VERSION=1.19.6
ARG COPILOT_VERSION=1.0.129
ARG BRIGHTSY_VERSION=0.1.12
ARG CURSOR_SDK_VERSION=1.7.0
# The Vercel and Supabase CLIs a connected account is used through (§28). The test image can have them without the harnesses.
ARG CONNECTION_CLIS=${HARNESSES}
ARG VERCEL_CLI_VERSION=69.11.1
ARG SUPABASE_CLI_VERSION=3.8.0
# The base image's npm bundles packages with known advisories: a newer npm, plus the tar
# patch that release does not carry yet (docs/system/dependency-security.md).
ARG NPM_VERSION=11.21.3
ARG NPM_TAR_VERSION=7.5.24
ENV NODE_ENV=production
RUN apt-get update \
 && apt-get install -y --no-install-recommends nftables sudo git ca-certificates python3 build-essential curl util-linux procps iputils-ping tini strace \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10010 sbsvc \
 && groupadd --system --gid 10001 sideboard && useradd --system --uid 10001 --gid sideboard --home-dir /nonexistent --shell /usr/sbin/nologin sideboard \
 && groupadd --system --gid 10002 agent && useradd --system --uid 10002 --gid agent --home-dir /work/home --shell /bin/bash agent \
 && groupadd --system --gid 10003 egress && useradd --system --uid 10003 --gid egress --home-dir /nonexistent --shell /usr/sbin/nologin egress \
 && groupadd --system --gid 10020 sideboard-run && useradd --system --uid 10020 --gid sideboard-run --home-dir /nonexistent --shell /usr/sbin/nologin sideboard-run \
 && usermod -aG sbsvc sideboard && usermod -aG sbsvc egress \
 && mkdir -p /work /run/sideboard/boot && chmod 0755 /work
# The two sudo rules: the workspace host starts the agent helper as uid agent, with no new privileges, and
# root's fixed helper that lays out a prompt run's files (docs/system/cloud-automations-prompts.md).
RUN printf '%s\n' \
    'Defaults:sideboard !use_pty, !syslog, !lecture, env_reset' \
    'sideboard ALL=(agent) NOPASSWD: /usr/bin/setpriv --no-new-privs -- /usr/local/bin/node /app/dist/agent-exec.js' \
    'sideboard ALL=(root) NOPASSWD: /usr/local/bin/node /app/dist/run-folder.js' \
    > /etc/sudoers.d/sideboard && chmod 0440 /etc/sudoers.d/sideboard && visudo -cf /etc/sudoers.d/sideboard
RUN npm install -g "npm@${NPM_VERSION}" \
 && cd /tmp && npm pack --silent "tar@${NPM_TAR_VERSION}" >/dev/null \
 && rm -rf /usr/local/lib/node_modules/npm/node_modules/tar && mkdir /usr/local/lib/node_modules/npm/node_modules/tar \
 && tar -xzf "tar-${NPM_TAR_VERSION}.tgz" -C /usr/local/lib/node_modules/npm/node_modules/tar --strip-components=1 \
 && rm "tar-${NPM_TAR_VERSION}.tgz" && npm cache clean --force
RUN if [ "$HARNESSES" = "1" ]; then npm install -g --omit=dev "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" "opencode-ai@${OPENCODE_VERSION}" "@github/copilot@${COPILOT_VERSION}" "@brightsy/cli@${BRIGHTSY_VERSION}" "@cursor/sdk@${CURSOR_SDK_VERSION}" && npm cache clean --force; fi
RUN if [ "$CONNECTION_CLIS" = "1" ]; then npm install -g --omit=dev "vercel@${VERCEL_CLI_VERSION}" "supabase@${SUPABASE_CLI_VERSION}" && npm cache clean --force; fi
COPY --from=build /out /app
# A repo's setup script runs here, and many call pnpm or yarn: corepack's shims fetch the version the repo pins.
RUN corepack enable
WORKDIR /app
VOLUME ["/work"]
# tini is PID 1 and reaps orphans (a killed harness's children); the supervisor runs as root on purpose:
# it is the only process that can install the firewall and enforce the lease. When it exits, tini does,
# and with restart "no" the machine stops.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--no-warnings", "/app/dist/supervisor.js"]
