FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
RUN mkdir data && chown node data
USER node
ENV NODE_ENV=production DATA_DIR=/app/data
EXPOSE 3000
CMD ["node", "src/server.ts"]
