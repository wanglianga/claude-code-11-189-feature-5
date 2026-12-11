# 多阶段构建：先在完整镜像里构建静态发布版，运行时只携带 node 与产物
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --registry=https://registry.npmmirror.com
COPY . .
# 重新生成样本并构建，保证发布产物可独立复现
RUN node scripts/generate-samples.mjs && npm run build

FROM node:22-alpine
WORKDIR /app
# 静态服务器零第三方运行时依赖，仅需 server/ 与 release/
COPY --from=build /app/release ./release
COPY --from=build /app/server ./server
ENV HOST=0.0.0.0
ENV PORT=8765
EXPOSE 8765
CMD ["node", "server/throttle-server.mjs"]
