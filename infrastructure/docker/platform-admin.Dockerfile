# syntax=docker/dockerfile:1
# Platform team dashboard, built from the monorepo root as a Next standalone image.
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# pnpm-workspace.yaml `patchedDependencies` names files under patches/; the install needs them.
COPY patches ./patches
COPY apps/platform-admin/package.json ./apps/platform-admin/package.json
COPY packages ./packages
# A plain install avoids Railway's service-specific BuildKit cache mount requirement.
RUN pnpm install --frozen-lockfile

FROM deps AS dev
ENV NODE_ENV=development
COPY . .
EXPOSE 3300
CMD ["pnpm", "--filter", "platform-admin", "dev"]

FROM deps AS builder
ENV NODE_ENV=production
COPY . .
RUN pnpm --filter platform-admin build

FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3300
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nextjs
WORKDIR /app
COPY --from=builder --chown=nextjs:nodejs /app/apps/platform-admin/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/platform-admin/.next/static ./apps/platform-admin/.next/static
USER nextjs
EXPOSE 3300
# Railway uses its service healthcheck instead; it injects PORT at runtime.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3300/api/healthz || exit 1
CMD ["node", "apps/platform-admin/server.js"]
