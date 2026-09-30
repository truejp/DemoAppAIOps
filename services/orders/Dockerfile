FROM registry.access.redhat.com/ubi9/nodejs-22:latest

WORKDIR /opt/app-root/src
COPY --chown=1001:0 package*.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --chown=1001:0 . .

ENV PORT=8080 NODE_ENV=production
EXPOSE 8080
USER 1001
CMD ["node", "server.js"]
