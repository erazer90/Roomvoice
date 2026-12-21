FROM node:22-alpine
RUN apk add --no-cache ffmpeg openssl
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
ENV NODE_ENV=production DATA_DIR=/data
CMD ["node", "src/server.js"]
