FROM node:22.23.4-bookworm-slim
ENV NODE_ENV=production
WORKDIR /opt/egeek
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node connector ./connector
COPY --chown=node:node src/publication-rules.js ./src/publication-rules.js
COPY --chown=node:node src/publication-destination.js ./src/publication-destination.js
USER node
CMD ["node", "connector/server.js"]
