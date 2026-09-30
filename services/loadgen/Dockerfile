FROM registry.access.redhat.com/ubi9/nodejs-22-minimal:latest

WORKDIR /opt/app-root/src
COPY --chown=1001:0 loadgen.js package.json ./
USER 1001
CMD ["node", "loadgen.js"]
