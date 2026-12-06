FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# Banco principal: Postgres por DATABASE_URL (obrigatoria, passada no docker run/plataforma).
# Em producao o boot nao migra: rode `node server/migrate.mjs` antes de subir cada versao.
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
# /app/data (volume) guarda a base do SUS (sus.sqlite), a chave local, a sessao do WhatsApp e os
# arquivos (fotos, exames, anexos) ate o object storage do M4. O banco principal nao fica aqui.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 4320
# Ciente do papel: a API responde /api/ready (Postgres, fila e storage); o worker (sem HTTP)
# confere o proprio batimento no Postgres (menos de 2 min).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "scripts/healthcheck.mjs"]
# PULSO_ROLE=all|api|worker|migrate (padrao all)
CMD ["node", "server/entry.mjs"]
