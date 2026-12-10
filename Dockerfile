# DigitalTwin Memory Platform — 应用层 Dockerfile
# 同一镜像用于 mcp-http / web / relay 三个服务，启动命令通过 docker-compose command 区分
FROM node:24-alpine

WORKDIR /app

# 只复制 package 文件先安装依赖（利用 layer cache）
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# 复制源码
COPY tsconfig.json ./
COPY src/ ./src/
COPY scripts/ ./scripts/
COPY db/ ./db/

# 健康检查脚本（web 服务用）
COPY scripts/healthcheck.sh /healthcheck.sh
RUN chmod +x /healthcheck.sh

EXPOSE 3001 8080
