# Dashboard viewer container — serves the rendered ROI dashboard over HTTP.
# User config and data are supplied through AGENTQ_HOME, not repository paths.
# Bind-mount a prepared AGENTQ_HOME at runtime; GIT_PULL=1 requires a separate
# full repository mount and suitable credentials.

FROM node:22-alpine

# git for pulling synced bundles; ca-certificates for HTTPS pricing fetch.
RUN apk add --no-cache git ca-certificates wget

WORKDIR /app

# Copy only the inputs the viewer reads, matching the .dockerignore allowlist:
# the sources it requires and the tracked method defaults. Owned by node here,
# so no post-copy chown or prune runs over a wide context.
COPY --chown=node:node src/ ./src/
COPY --chown=node:node config/defaults/ ./config/defaults/

ENV PORT=8088 HOST=0.0.0.0 REFRESH_MINUTES=30 GIT_PULL=0

# The dashboard only needs to read application code and write mounted output.
# Compose can override this to the host user's UID/GID for bind-mounted files.
USER node
EXPOSE 8088

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:8088/healthz >/dev/null 2>&1 || exit 1

CMD ["node", "src/roi-tracker/serve.js"]
