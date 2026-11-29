FROM node:22-slim

# Non-root user compatible with Hugging Face Spaces (UID 1000) & standard Docker hosts, plus ffmpeg for WhatsApp OGG/Opus PTT voice notes
RUN useradd -m -u 1000 appuser && \
    apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install backend dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Install and build frontend bundle
COPY frontend/package*.json ./frontend/
RUN npm --prefix frontend ci
COPY frontend ./frontend
RUN npm --prefix frontend run build && rm -rf frontend/node_modules

# Copy backend source and create persistent sessions folder owned by appuser
COPY src ./src
RUN mkdir -p /app/.wa_sessions && chown -R appuser:appuser /app

USER appuser

VOLUME ["/app/.wa_sessions"]

ENV NODE_ENV=production
ENV PORT=3001
EXPOSE 3001 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
