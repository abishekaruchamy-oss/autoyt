# services/instagram-extractor/Dockerfile
# Production Dockerfile for AutoShorts Headless Instagram Extractor

FROM node:20-bookworm-slim

# Install Chromium and required font/security packages
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    fonts-liberation \
    ca-certificates \
    libnss3 \
    libatk-bridge2.0-0 \
    libx11-xcb1 \
    libxcb-dri3-0 \
    libdrm2 \
    libgbm1 \
    libasound2 \
    && rm -rf /var/lib/apt/lists/*

ENV EXTRACTOR_BROWSER_PATH=/usr/bin/chromium
ENV PORT=8080
ENV NODE_ENV=production

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY src/ ./src/

EXPOSE 8080

USER node

CMD ["node", "src/server.mjs"]
