# Lightweight stdio MCP server container for Glama & local Docker execution
FROM node:22-slim

WORKDIR /app

# Install only production runtime dependency (typescript)
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Copy verified v0.5.0 engine, polyglot adapters, CLI, and MCP server
COPY Gemini-tsop-engine.mjs \
     Gemini-tsop-daemon.mjs \
     Gemini-pyop-adapter.mjs \
     Gemini-pyop-worker.py \
     Gemini-rsop-adapter.mjs \
     Gemini-op-protocol.mjs \
     Gemini-op-protocol-v1.schema.json \
     Gemini-tsop-mcp.mjs \
     Gemini-tsop-cli.mjs \
     server.json \
     glama.json \
     LICENSE \
     README.md \
     ./

COPY GPT-example ./GPT-example

ENV NODE_ENV=production

# Glama wraps stdio MCP servers automatically; local users can run `docker run -i --rm ...`
ENTRYPOINT ["node", "/app/Gemini-tsop-mcp.mjs"]
