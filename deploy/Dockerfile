# syntax=docker/dockerfile:1
# Tupor 单容器：同一镜像内跑 API（Express）与 SPA 静态产物（apps/web/dist）。
#
# 构建上下文是**仓库根**：npm run docker:build（= docker build -f deploy/Dockerfile -t tupor:0.1.1 .）
# 因此 .dockerignore 必须放在仓库根，而不是本文件旁边 —— Docker 只读构建上下文根那一份。
# 少了它，阶段 2 的 `COPY . .` 会把宿主机的 node_modules/（含 dev 依赖、含本机编译的原生模块）盖进镜像，
# 阶段 3「只带生产依赖」这句话就静默失效了 —— 现场看不出来，只有换机器构建时才炸。
#
# 三条不要顺手改的接线：
# - CMD 里的 `--conditions=production`：packages/core/package.json 的 exports["."].default 指的是 src/index.ts，
#   镜像里没有 .ts 可跑。`NODE_ENV=production` **不会**启用 production 这个导出条件（本机实测：
#   `NODE_ENV=production node --input-type=module -e "import('@tupor/core')"` → ERR_MODULE_NOT_FOUND，
#   换 `node --conditions=production` 同一条才成功）。隐式的 NODE_ENV→条件映射是版本相关行为，
#   所以启动正确性押在显式条件上，两处只写这一处（不要再加 ENV NODE_OPTIONS）。
# - 阶段 3 COPY **三份** workspace manifest：package-lock.json 的 packages 里有 apps/server、apps/web、packages/core
#   三条 workspace，锁与树要对得上；少一份时 npm 不报错、只是静默少装（实测少 28 个包），
#   这类"静默少装"在跨 npm 版本时不可移植，所以按锁一字不差地给全。
# - 不 COPY .npmrc、不设 --registry：把开发者机器的镜像源塞进生产镜像，等于把海外/CI 的可用性绑死在国内镜像站上。
#   代价是 npmmirror 的那 36 条 resolved 必须能从纯净环境解析（取证见 tools/validate-docker-npmci.mjs 与
#   task-33-report.md；解析不通就停下来重做锁，别在 Dockerfile 里补 .npmrc 蒙过去）。

# ---- 阶段 1：装依赖（含 better-sqlite3 原生编译所需的工具链）----
FROM node:22-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY apps/android/package.json apps/android/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci

# ---- 阶段 2：构建（typecheck + web dist + server dist）----
FROM node:22-slim AS build
WORKDIR /app
COPY --from=deps /app ./
COPY . .

# 前端那两处 SSO 配置是**构建期**烤进产物的：`apps/web/src/env.ts:10-11` 读
# `import.meta.env.VITE_SSO_BASE` / `VITE_SSO_CLIENT_ID`，没给或给空串就退回 dev 缺省
# （`http://localhost:4000` + `tupor-dev`）。不传就构建的话，镜像"构建成功、容器起得来、health 也绿"，
# 而用户在登录页点一下会跳去 localhost:4000 —— 这是错到线上才看得见的静默失败，所以让它**构建即失败**。
# 注意：产物里搜不到 dev 那两个字符串是不成立的判据 —— 兜底字面量本身也在 bundle 里（`pick` 的第二参数），
# 可靠的信号是"注入的那个值在不在产物里"。
ARG VITE_SSO_BASE
ARG VITE_SSO_CLIENT_ID
# Web Push 公钥（可选）：与服务器 VAPID_PUBLIC_KEY 必须是同一枚。留空 = 浏览器通知入口显示"未配置"。
ARG VITE_VAPID_PUBLIC_KEY=
RUN if [ -z "$VITE_SSO_BASE" ] || [ -z "$VITE_SSO_CLIENT_ID" ]; then \
      echo "缺少构建期前端配置。正确命令：" && \
      echo "  docker build -f deploy/Dockerfile --build-arg VITE_SSO_BASE=https://<认证中心> --build-arg VITE_SSO_CLIENT_ID=<注册 client_id> -t tupor:0.1.1 ." && exit 1; \
    fi && echo "构建期前端配置：SSO=$VITE_SSO_BASE client_id=$VITE_SSO_CLIENT_ID"
ENV VITE_SSO_BASE=$VITE_SSO_BASE VITE_SSO_CLIENT_ID=$VITE_SSO_CLIENT_ID VITE_VAPID_PUBLIC_KEY=$VITE_VAPID_PUBLIC_KEY
RUN npm run build

# ---- 阶段 3：运行（只带生产依赖与三份 dist）----
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
# 工具链留在 runtime：better-sqlite3 是生产依赖，`npm ci --omit=dev` 在这一层现场编译，产物随镜像固化
# （命中预编译包时这几行也不碍事）。curl 只给 HEALTHCHECK 用。
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ curl \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY apps/android/package.json apps/android/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/web/dist apps/web/dist
# DATA_DIR 必须显式写：config.ts 的默认值是 <server 包目录>/../data，从 dist/ 跑落到 /app/apps/server/data，
# 那是一个不在数据卷上的镜像内路径 —— 容器重建即丢任务。WEB_DIST_DIR 的默认值本来就能落到 /app/apps/web/dist，
# 写出来是为了让读这个文件的人不必去推 config.ts 里的 HERE。
ENV WEB_DIST_DIR=/app/apps/web/dist DATA_DIR=/app/data PORT=4310
EXPOSE 4310
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4310/api/health || exit 1
CMD ["node", "--conditions=production", "/app/apps/server/dist/index.js"]
