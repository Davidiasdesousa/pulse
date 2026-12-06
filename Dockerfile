FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4320
# Dentro do container precisa escutar em todas as interfaces, senao o -p 4320:4320 nao alcanca.
ENV HOST=0.0.0.0
COPY --from=builder /app/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/server ./server
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
# Roda sem root: se alguem achar uma falha no Node, nao vira dono do servidor.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 4320
# Ciente do papel: a API responde /api/health; o worker (sem HTTP) confere o Postgres.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "scripts/healthcheck.mjs"]
# PULSO_ROLE=all|api|worker|migrate (padrao all)
CMD ["node", "server/entry.mjs"]
