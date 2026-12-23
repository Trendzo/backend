# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=development
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY . .
RUN npm run build
# keep devDeps: `npm run db:migrate` (tsx) runs inside this image
ENV NODE_ENV=production PORT=3099
EXPOSE 3099
CMD ["node", "dist/server.js"]
