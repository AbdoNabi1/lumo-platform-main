# syntax=docker/dockerfile:1
# Production-ready, multi-stage image for the storefront (Next.js standalone).
# Build context is the monorepo root. See infrastructure/docker/docker-compose.yml for dev.

# ── Base ──────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

# ── Dependencies ──────────────────────────────────────────────────────────────
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# pnpm-workspace.yaml `patchedDependencies` names files under patches/; the install needs them.
COPY patches ./patches
COPY apps/storefront/package.json ./apps/storefront/package.json
COPY packages ./packages
# No `--mount=type=cache` here. Railway's builder rejects a cache mount whose id lacks its own
# per-service prefix ("flag '--mount=type=cache,id=pnpm,target=/pnpm/store' is missing the cacheKey
# prefix from its id"), and that prefix is the service's id — which would tie this file to one
# Railway service. A plain install costs some build time and works on every builder.
RUN pnpm install --frozen-lockfile

# ── Dev (hot reload; used by docker-compose) ───────────────────────────────────
FROM deps AS dev
ENV NODE_ENV=development
COPY . .
EXPOSE 3000
CMD ["pnpm", "--filter", "storefront", "dev"]

# ── Builder ───────────────────────────────────────────────────────────────────
FROM deps AS builder
ENV NODE_ENV=production
COPY . .
RUN pnpm --filter storefront build

# ── Runner (production) ────────────────────────────────────────────────────────
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nextjs
WORKDIR /app
COPY --from=builder --chown=nextjs:nodejs /app/apps/storefront/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/storefront/.next/static ./apps/storefront/.next/static
USER nextjs
EXPOSE 3000
# A static 200 outside the middleware: `/` is 302 on a locked store and 503 with the Runtime down.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3000/api/healthz || exit 1
CMD ["node", "apps/storefront/server.js"]
