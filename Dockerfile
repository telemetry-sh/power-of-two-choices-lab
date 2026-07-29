FROM node:24-alpine AS build
WORKDIR /app
RUN apk add --no-cache git
COPY package.json package-lock.json spago.yaml ./
RUN npm ci
COPY src/Model.purs src/Model.purs
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY package.json ./
COPY src src
COPY public public
COPY --from=build /app/output output
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O - http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "src/server.mjs", "serve"]
