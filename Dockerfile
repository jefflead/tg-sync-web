# syntax=docker/dockerfile:1
# ---------- 构建 ----------
FROM node:20-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev && rm -rf dist/tests

# ---------- cloud189 CLI（固定 v0.7.0，校验 sha256） ----------
FROM debian:bookworm-slim AS cloud189
ARG TARGETARCH
ARG TARGETVARIANT
ARG CLOUD189_VERSION=0.7.0
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
WORKDIR /tmp
RUN case "${TARGETARCH}${TARGETVARIANT}" in \
      amd64)   A=linux_amd64; SHA=2b00e76ba8077ba0f9dbf6ea7b3503ca6ec52291cd5b0e7c7a8074570a10cc83 ;; \
      arm64*)  A=linux_arm64; SHA=5746943ae045483a7e8ccd1e8102dc7ed850d8dccad2acf726a48942afe68f00 ;; \
      armv7)   A=linux_armv7; SHA=29776249df0233e369b4e3ef91bd4a3c2a28ab1ca65ca9a42c1f4be5767e93a9 ;; \
      armv6)   A=linux_armv6; SHA=1ac0f7b4e5b946515b1600fe979b33cfa263ae0f1ac04c06d1554b35e9dbf880 ;; \
      386)     A=linux_386;   SHA=ff64e2ee3f9c560978417693c3b0ab96a4ada3189a59d24577862ebcda3b7f37 ;; \
      *) echo "unsupported arch ${TARGETARCH}${TARGETVARIANT}"; exit 1 ;; \
    esac && \
    F="cloud189_${CLOUD189_VERSION}_${A}.tar.gz" && \
    BASE="https://github.com/gowsp/cloud189/releases/download/v${CLOUD189_VERSION}" && \
    curl -fsSL -o "/tmp/${F}" "${BASE}/${F}" && \
    curl -fsSL -o /tmp/checksums.txt "${BASE}/checksums.txt" && \
    grep " ${F}\$" /tmp/checksums.txt | sha256sum -c - && \
    echo "${SHA}  /tmp/${F}" | sha256sum -c - && \
    tar -xzf "/tmp/${F}" -C /tmp cloud189 && install -m 0755 /tmp/cloud189 /usr/local/bin/cloud189

# ---------- 运行 ----------
FROM node:20-bookworm-slim
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 CLOUD189_BIN=/usr/local/bin/cloud189 TZ=Asia/Shanghai
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tzdata && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown node:node /data
WORKDIR /app
COPY --from=cloud189 /usr/local/bin/cloud189 /usr/local/bin/cloud189
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
