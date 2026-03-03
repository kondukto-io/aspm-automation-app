# ── Stage 1: Build ──────────────────────────────────────────────────────────
FROM node:22-alpine AS build

WORKDIR /app

# Copy dependency manifests first (better layer caching)
COPY package.json package-lock.json ./

# Install production dependencies only
RUN npm ci --omit=dev

# ── Stage 2: Runtime ────────────────────────────────────────────────────────
FROM node:22-alpine

# Security: run as non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Install dumb-init for proper PID 1 signal handling,
# plus common tools needed by commands (bash, curl, jq)
RUN apk add --no-cache dumb-init bash curl jq

WORKDIR /app

# Create directories for CA certs and custom scripts (mounted at runtime)
RUN mkdir -p /app/certs /app/scripts \
    && chown -R appuser:appgroup /app/certs /app/scripts

# Copy dependencies from build stage
COPY --from=build /app/node_modules ./node_modules

# Copy application files
COPY package.json ./
COPY index.js ./
COPY commands.yaml ./

# Do NOT copy .env or private-key.pem — these are provided at runtime

# Set ownership
RUN chown -R appuser:appgroup /app

# Switch to non-root user
USER appuser

# Expose port (default 3000, configurable via PORT env var)
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:${PORT:-3000}/healthz || exit 1

# Use dumb-init to handle signals properly
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "index.js"]
