FROM node:22-slim

# Use built-in non-root `node` user (UID 1000, compatible with Hugging Face Spaces & Render Docker), plus ffmpeg for WhatsApp OGG/Opus PTT voice notes
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install backend dependencies (copy scripts/ first so postinstall runs cleanly)
COPY package*.json ./
COPY scripts ./scripts
RUN npm ci --omit=dev

# Install and build frontend bundle
COPY frontend/package*.json ./frontend/
RUN npm --prefix frontend ci
COPY frontend ./frontend
RUN npm --prefix frontend run build && rm -rf frontend/node_modules

# Copy backend source and create persistent sessions folder owned by node (UID 1000)
COPY src ./src
RUN mkdir -p /app/.wa_sessions && chown -R node:node /app

USER node

VOLUME ["/app/.wa_sessions"]

ENV NODE_ENV=production
ENV PORT=3001
EXPOSE 3001 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
