# MCP edge only (SNI router + Mac tunnels).
# Build context is the monorepo root:
#   docker build -f apps/edge/Dockerfile .
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/core/package.json packages/core/
COPY apps/edge/package.json apps/edge/
COPY tsconfig.base.json ./

RUN pnpm install --frozen-lockfile --filter @sideboard-ai/edge...

COPY packages/core packages/core
COPY apps/edge apps/edge

RUN pnpm --filter @sideboard-ai/core build \
 && pnpm --filter @sideboard-ai/edge build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=::
ENV SIDEBOARD_EDGE_TLS_PORT=4443
ENV SIDEBOARD_EDGE_TUNNEL_PORT=8080

RUN corepack enable && corepack prepare pnpm@9.12.3 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/core/package.json packages/core/
COPY apps/edge/package.json apps/edge/
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/apps/edge/dist apps/edge/dist
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/core/node_modules packages/core/node_modules
COPY --from=build /app/apps/edge/node_modules apps/edge/node_modules

WORKDIR /app/apps/edge
EXPOSE 4443 8080
CMD ["node", "dist/index.js"]
