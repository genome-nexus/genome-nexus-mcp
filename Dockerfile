# The HTTP transport in a container (docs/plan.md T6.3). Build: docker build -t genome-nexus-mcp .
# Run: docker run -p 127.0.0.1:3000:3000 genome-nexus-mcp, which publishes it on this machine only.
# Settings come from the environment (src/config.ts, src/httpconfig.ts). Bound to 0.0.0.0 inside the
# container, the server doesn't check the Host header unless GENOME_NEXUS_HTTP_ALLOWED_HOSTS is set:
# set it to the hostname clients use. A call can take up to GENOME_NEXUS_CALL_TIMEOUT_MS (60 s), longer
# than docker stop's default 10 s; give docker run --stop-timeout to let calls in flight finish.
# The build stage compiles TypeScript; the runtime stage keeps only Node, the compiled server and its
# production dependencies: no npm, no compiler, no credentials.
FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
# Behind a TLS-intercepting proxy, pass its CA bundle as a build secret (never stored in a layer):
# docker build --secret id=ca,src=/path/to/ca.pem .
RUN --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi && npm ci --ignore-scripts
COPY src ./src
# Pruning leaves the emptied scope directories of devDependencies (such as @types) behind.
RUN npm run build && npm prune --omit=dev --ignore-scripts && find node_modules -type d -empty -delete

FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
# Package managers aren't needed to run the server. Removing them here takes them off the PATH and out
# of the final filesystem; their files remain in the base image's layers.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
ENV NODE_ENV=production \
    GENOME_NEXUS_TRANSPORT=http \
    GENOME_NEXUS_HTTP_HOST=0.0.0.0 \
    GENOME_NEXUS_HTTP_PORT=3000
USER node
EXPOSE 3000
ENTRYPOINT ["node", "dist/index.js"]
