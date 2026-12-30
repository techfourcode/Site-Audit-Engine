FROM node:20-bookworm-slim

LABEL org.opencontainers.image.source="https://github.com/techfourcode/Site-Audit-Engine"

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
  && npx playwright install chromium --with-deps \
  && rm -rf /var/lib/apt/lists/*

COPY --chown=node:node . .
RUN mkdir -p /app/reports /app/assets && chown -R node:node /app /ms-playwright
USER node
ENV AUDIT_BIND=0.0.0.0
ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npm", "start"]
