# PorTres HQ: obraz dla Coolify (Build Pack: Dockerfile, Ports Exposes: 3000).
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data
COPY package.json ./
COPY src ./src
COPY public ./public
# /data = trwały wolumen w Coolify (Persistent Storage), tam leży baza hq.db
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
