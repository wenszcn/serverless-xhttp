FROM node:20-alpine

WORKDIR /app

# 安装基础依赖：ca-certificates(SSL证书)、curl(保活任务)、bash(执行后台命令)
RUN apk add --no-cache ca-certificates curl bash

# 复制依赖配置并安装 Node.js 依赖
COPY package*.json ./
RUN npm install --production

# 复制项目代码
COPY . .

# 在镜像构建阶段自动识别架构(amd64/arm64)并预装 cloudflared 为 ./bot
RUN ARCH=$(uname -m) && \
    if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then \
        CF_URL="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64"; \
    else \
        CF_URL="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"; \
    fi && \
    curl -fsSL "$CF_URL" -o /app/bot && \
    chmod +x /app/bot && \
    cp /app/bot /usr/local/bin/cloudflared

EXPOSE 3000

CMD ["node", "app.js"]
