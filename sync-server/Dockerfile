# Pinned minor: bump deliberately (a digest pin is optional but preferred).
FROM oven/bun:1.2.21 AS base
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src ./src
COPY tsconfig.json ./
RUN mkdir -p /data && chown -R bun:bun /data /app
USER bun
EXPOSE 3001
VOLUME ["/data"]
CMD ["bun", "run", "src/cli.ts", "--port", "3001", "--data-dir", "/data"]
