# syntax=docker/dockerfile:1
#
# Fieldstack 운영용 이미지
#
#   빌드:  docker build -t fieldstack:local .
#   실행:  compose.sqlite.yml 또는 compose.postgres.yml 참고 (README "Docker로 설치")
#
# 단계
#   toolchain  — pnpm(package.json의 packageManager 버전) + 네이티브 모듈 빌드 도구
#   build      — 전체 의존성 설치 → core → controls → web → api(+기본 모듈·마이그레이션) 빌드
#                → api 실행에 필요한 것만 /out으로 모음 (pnpm deploy: 운영 의존성만, core 포함)
#   runtime    — /out만 복사. 비루트 사용자(node, uid 1000)로 실행
#
# 이미지에는 비밀값이 없습니다. 로그인 키(jwt.key)는 처음 켤 때 /data에 만들고, DB 비밀번호는 실행할 때 환경변수로 넣습니다.
# 영구 데이터(설치 상태·설정·SQLite·영수증·모듈 데이터)는 모두 /data(볼륨) 아래에만 씁니다.

ARG NODE_VERSION=22

# ── 공통: pnpm(package.json의 packageManager 버전) + 네이티브 모듈 빌드 도구 ──
FROM node:${NODE_VERSION}-bookworm-slim AS toolchain
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# better-sqlite3 미리 빌드된 파일을 받지 못할 때 직접 빌드하는 데 필요 (최종 이미지에는 들어가지 않음)
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json ./
RUN corepack enable && corepack install

# 의존성 목록만 먼저 복사 (소스가 바뀌어도 설치 단계는 캐시를 씀)
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/controls/package.json packages/controls/

# ── build ──────────────────────────────────────────────────────
FROM toolchain AS build
RUN --mount=type=cache,id=fieldstack-pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --store-dir /pnpm/store
COPY . .
RUN pnpm build
# api 패키지 + 운영 의존성만 /out으로 (웹·개발 도구 의존성은 빠짐, @fieldstack/core는 복사돼 들어감)
RUN --mount=type=cache,id=fieldstack-pnpm-store,target=/pnpm/store \
  pnpm --filter @fieldstack/api deploy --prod --legacy --store-dir /pnpm/store /out

# ── runtime ────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-bookworm-slim AS runtime

ENV NODE_ENV=production \
  # 컨테이너 안에서는 모든 주소에서 받는다. 호스트에 어디로 게시할지는 Compose의 ports가 정한다(기본 127.0.0.1).
  FIELDSTACK_HOST=0.0.0.0 \
  PORT=3000 \
  FIELDSTACK_DATA_DIR=/data \
  # 컨테이너 안에서는 설치 마법사가 docker run·systemctl·sudo로 DB를 띄우지 않는다 (DB 주소 입력만)
  FIELDSTACK_DB_AUTO_SETUP=off \
  # 시작 안내(설치 코드 상자)에 컨테이너 안 주소 대신 "Compose ports" 안내를 보여 줌
  FIELDSTACK_RUNTIME=container

WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
# api 빌드: 서버 코드 + Core 마이그레이션(dist/migrations/core) + 기본 모듈(dist/modules)
COPY --from=build /out/dist ./dist
# 웹 화면 (같은 포트에서 내보냄)
COPY --from=build /out/public ./public

# 프로그램 폴더는 root 소유(읽기만), 데이터 폴더만 node 사용자가 쓴다
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

USER node
EXPOSE 3000

# 로그인할 수 있고 DB가 정상일 때만 healthy. 설치 전(설치 화면)에는 unhealthy로 보이는 것이 정상입니다.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "dist/index.js"]
