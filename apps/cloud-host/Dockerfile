# Self-hosted cloud host (docs/system/self-hosted-cloud.md). Build context is
# the monorepo root:
#   docker build -f apps/cloud-host/Dockerfile -t sideboard-cloud-host .
# The base image is pinned by digest (T10). The process runs as an unprivileged
# user, keeps its state on the /data volume, and listens on no port: its only
# connection is outbound to the relay. There is no EXPOSE on purpose.
FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY apps/cloud-host/package.json apps/cloud-host/
RUN pnpm install --frozen-lockfile --filter @sideboard-ai/cloud-host...

COPY packages/core packages/core
COPY apps/cloud-host apps/cloud-host
RUN pnpm --filter @sideboard-ai/core build && pnpm --filter @sideboard-ai/cloud-host build \
 && pnpm --filter @sideboard-ai/cloud-host deploy --prod /out

FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
# The pinned harness CLIs (packages/core/src/cloud/harness-pins.ts), as the workspace image has them.
# HARNESSES=0 leaves them out of the test image.
ARG HARNESSES=1
ARG CLAUDE_CODE_VERSION=2.1.347
ARG CODEX_VERSION=0.177.4
ARG OPENCODE_VERSION=1.19.6
ARG COPILOT_VERSION=1.0.129
ARG BRIGHTSY_VERSION=0.1.12
ARG CURSOR_SDK_VERSION=1.7.0
ENV NODE_ENV=production
ENV SIDEBOARD_CLOUD_DATA_DIR=/data
RUN groupadd --system --gid 10001 sideboard \
 && useradd --system --uid 10001 --gid sideboard --home-dir /data --shell /usr/sbin/nologin sideboard \
 && mkdir -p /data && chown sideboard:sideboard /data && chmod 0700 /data
# S3b: the assistant connector's child runs as its own uid, through one fixed launcher
# (apps/cloud-host/connector-launch.sh). `sudo` is the only way the host reaches it: one
# rule, no arguments, fd 3 kept (closefrom_override for `-C 4`). util-linux gives unshare
# and setpriv. Nothing here runs unless the person turns Assistants on.
RUN apt-get update && apt-get install -y --no-install-recommends sudo \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10004 connector \
 && useradd --system --uid 10004 --gid connector --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin connector \
 && printf '%s\n' 'Defaults!/usr/local/bin/sideboard-connector-launch closefrom_override' 'Defaults!/usr/local/bin/sideboard-connector-launch !requiretty' 'sideboard ALL=(root) NOPASSWD: /usr/local/bin/sideboard-connector-launch ""' > /etc/sudoers.d/sideboard-connector \
 && chmod 0440 /etc/sudoers.d/sideboard-connector && visudo -cf /etc/sudoers.d/sideboard-connector
RUN if [ "$HARNESSES" = "1" ]; then npm install -g --omit=dev "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" "opencode-ai@${OPENCODE_VERSION}" "@github/copilot@${COPILOT_VERSION}" "@brightsy/cli@${BRIGHTSY_VERSION}" "@cursor/sdk@${CURSOR_SDK_VERSION}" && npm cache clean --force; fi
# The host never runs a package manager, so none ships (docs/system/dependency-security.md).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --chown=root:root --chmod=0755 apps/cloud-host/connector-launch.sh /usr/local/bin/sideboard-connector-launch
COPY --from=build /out /app
WORKDIR /app
USER sideboard
VOLUME ["/data"]
CMD ["node", "--no-warnings", "dist/index.js"]
