FROM node:22.24.0-alpine3.24 AS builder

WORKDIR /app

COPY package*.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma/
RUN npm ci

COPY tsconfig.json ./
COPY src ./src/
COPY modules ./modules/

RUN npm run prisma:generate
RUN npm run build

FROM node:22.24.0-alpine3.24 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV MODULES_DIR=/app/modules
ENV PLUGINS_DIR=/app/plugins

# Seit dem Bau des Basis-Images erschienene Sicherheitsupdates einspielen.
# PostgreSQL-Clients für alle unterstützten Serverversionen: Ein Dump muss von pg_dump der Server-Hauptversion
# stammen, sonst lässt er sich dort nicht zurückspielen. Alpine 3.25 enthält keinen Client für das mitgelieferte
# PostgreSQL 16 mehr, deshalb bleibt es hier bei 3.24.
# npm wird zur Laufzeit gebraucht (npx prisma, npm run seed); die Version im Basis-Image enthält bekannte Lücken.
RUN apk upgrade --no-cache \
  && apk add --no-cache postgresql16-client postgresql17-client postgresql18-client gzip \
  && npm install -g npm@11.21.3 \
  && npm cache clean --force

COPY package*.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma/
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY modules ./modules/
COPY scripts/docker-entrypoint.sh ./scripts/docker-entrypoint.sh
RUN mkdir -p plugins uploads backups && addgroup -g 1001 app && adduser -u 1001 -G app -D app && chown -R app:app /app && chmod +x /app/scripts/docker-entrypoint.sh

USER app

EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --start-period=40s --retries=5 \
  CMD wget -q --spider http://127.0.0.1:3001/api/health || exit 1

ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
CMD ["start"]
