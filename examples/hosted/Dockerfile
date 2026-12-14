FROM node:24-bookworm-slim
WORKDIR /app
COPY dist/ ./
ENV NODE_ENV=production SWITCHMAN_DB=/data/switchman.db PORT=8787
RUN mkdir /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=4s --start-period=5s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:8787/ready').then(r=>process.exit(r.ok?0:1))"]
CMD ["node", "node.js"]
