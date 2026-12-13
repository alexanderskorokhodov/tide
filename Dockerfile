# Tide — production image: built playground + Twelve Data adapter (REST proxy + SSE stream) on one origin.
# The API key is NOT baked in: pass TWELVE_DATA_API_KEY at runtime (platform secret).
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# git is absent in the image: the build stamp falls back to "unknown" (vite.config.ts)
RUN npm run build

FROM node:24-alpine
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "server/production.mjs"]
