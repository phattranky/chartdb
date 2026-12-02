FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
    PORT=8080 \
    CHARTDB_DB_PATH=/data/chartdb.sqlite3

# sqlite3 CLI: consistent `.backup` snapshots for the host's backup job.
RUN apk add --no-cache sqlite \
    && mkdir -p /data && chown node:node /data

USER node
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/api/health || exit 1

CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.mjs"]
