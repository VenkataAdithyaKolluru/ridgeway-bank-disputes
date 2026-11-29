FROM node:24-slim

WORKDIR /app

# Install workspace dependencies
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/llm/package.json packages/llm/
COPY packages/mcp/package.json packages/mcp/
COPY packages/agents/package.json packages/agents/
COPY packages/workflows/package.json packages/workflows/
COPY packages/api/package.json packages/api/
COPY packages/eval/package.json packages/eval/
COPY apps/web/package.json apps/web/

RUN npm ci

# Copy application source and fixtures
COPY tsconfig.base.json tsconfig.json ./
COPY packages/ packages/
COPY apps/ apps/
COPY fixtures/ fixtures/

# Build the React frontend (enable demo tools for synthetic prototype)
ARG VITE_DEMO_TOOLS=true
ENV VITE_DEMO_TOOLS=$VITE_DEMO_TOOLS
RUN npm run build -w @rw/web

ENV NODE_ENV=development
ENV APP_ENV=prototype
ENV DATA_CLASS=synthetic
ENV AUTH_MODE=dev
ENV LLM_PRIMARY_PROVIDER=stub
ENV LLM_SECONDARY_PROVIDER=stub
ENV CONFIDENCE_THRESHOLD=0.99
ENV PORT=8080

EXPOSE 8080

CMD ["npx", "tsx", "packages/api/src/main.ts"]
