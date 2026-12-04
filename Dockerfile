FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    FFMPEG_PATH=ffmpeg \
    WEB_HOST=0.0.0.0 \
    WEB_PORT=3000

# FFmpeg + polices DejaVu (drawtext) + Python/CA pour yt-dlp & dépendances natives éventuelles
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      ca-certificates \
      fonts-dejavu-core \
      python3 \
      build-essential \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY scripts ./scripts

RUN mkdir -p /app/data && chown -R node:node /app

USER node

EXPOSE 3000

CMD ["node", "src/index.js"]
