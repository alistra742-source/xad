FROM node:22-bookworm-slim

# Libraries the Camoufox Firefox build needs on a slim image.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      libgtk-3-0 \
      libdbus-glib-1-2 \
      libasound2 \
      libx11-xcb1 \
      libxtst6 \
      libxrandr2 \
      libxcomposite1 \
      libxdamage1 \
      libxfixes3 \
      libxcb-shm0 \
      libxrender1 \
      libpango-1.0-0 \
      libcairo2 \
      libatk1.0-0 \
      libgdk-pixbuf-2.0-0 \
      libnss3 \
      libnspr4 \
      libavcodec59 \
      fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
# ci is exact; the fallback keeps a deploy alive if the lock drifts again.
RUN npm ci --omit=dev || npm install --omit=dev --no-audit --no-fund

# Browser build paired with the installed camoufox package.
RUN npx camoucat fetch

COPY . .

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
