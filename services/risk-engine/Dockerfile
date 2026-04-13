FROM node:20-alpine AS builder
WORKDIR /app
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* ./
COPY packages/ ./packages/
COPY services/risk-engine/ ./services/risk-engine/
RUN npm install -g pnpm && pnpm install --frozen-lockfile
WORKDIR /app/services/risk-engine
RUN pnpm build

FROM node:20-alpine AS runner
WORKDIR /app
COPY --from=builder /app/services/risk-engine/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
EXPOSE 3011
CMD ["node", "dist/main"]
