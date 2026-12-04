FROM oven/bun:1

WORKDIR /app

COPY package.json ./
COPY bun.lock* ./
RUN bun install --production

COPY src ./src

# Login sessions and the message database live here. Mount a Render persistent disk at /data.
ENV WA_DATA_DIR=/data
ENV PORT=3000
EXPOSE 3000

CMD ["bun", "src/index.ts"]
