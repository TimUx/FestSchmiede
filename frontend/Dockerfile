FROM node:22.24.0-alpine3.25 AS builder

WORKDIR /app

ARG VITE_API_URL=
ARG VITE_WS_URL=
ARG VITE_TURNSTILE_SITE_KEY=

ENV VITE_API_URL=$VITE_API_URL
ENV VITE_WS_URL=$VITE_WS_URL
ENV VITE_TURNSTILE_SITE_KEY=$VITE_TURNSTILE_SITE_KEY

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM nginx:1.30.9-alpine3.24 AS runner

# Seit dem Bau des Basis-Images erschienene Sicherheitsupdates einspielen.
RUN apk upgrade --no-cache

ENV BACKEND_HOST=backend
ENV BACKEND_PORT=3001

COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=15s --timeout=5s --retries=5 \
  CMD wget -q --spider http://127.0.0.1:80 || exit 1

CMD ["nginx", "-g", "daemon off;"]
