# Runtime-only image: dist/ is built before deploying (deploy.sh), so the small server never
# runs the TypeScript compiler. Only production dependencies are installed here.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts && pnpm store prune
COPY dist ./dist
COPY public ./public
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
