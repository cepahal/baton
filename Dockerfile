FROM node:20-bookworm-slim
WORKDIR /app
ENV CI=true
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates   && rm -rf /var/lib/apt/lists/*
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/daemon/package.json packages/daemon/
COPY apps/web/package.json apps/web/
COPY e2e/package.json e2e/
RUN pnpm install --frozen-lockfile
COPY packages packages
COPY apps apps
RUN pnpm build
COPY docker/machine.sh /usr/local/bin/baton-machine
COPY docker/server.sh /usr/local/bin/baton-server
RUN chmod +x /usr/local/bin/baton-machine /usr/local/bin/baton-server
COPY scripts/multi/legacy-state /seed
ENTRYPOINT ["node", "packages/daemon/dist/index.js"]
CMD ["--help"]
