FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/sync-server/package.json apps/sync-server/
COPY apps/vscode-extension/package.json apps/vscode-extension/

RUN npm ci --omit=dev

COPY packages/shared packages/shared
COPY apps/sync-server apps/sync-server

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=1234

EXPOSE 1234

USER node

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||1234)+'/ready').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npx", "tsx", "apps/sync-server/src/cli.ts"]
