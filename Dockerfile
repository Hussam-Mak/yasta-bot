FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production DB_PATH=/data/inbox.db
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
EXPOSE 8787
CMD ["node", "src/main.ts"]
