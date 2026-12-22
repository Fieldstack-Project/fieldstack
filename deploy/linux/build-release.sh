#!/usr/bin/env bash
# Fieldstack — 리눅스 직접 설치용 릴리스 묶음 만들기
#
#   ./deploy/linux/build-release.sh        (저장소 폴더에서, 일반 사용자로)
#   → releases/fieldstack-<날짜>-<커밋>.tar.gz
#
# 묶음에는 실행에 필요한 것만 들어갑니다: api 빌드(dist, 기본 모듈·마이그레이션 포함),
# 웹 화면(public), 운영 의존성(node_modules), package.json, RELEASE(버전 정보).
# better-sqlite3가 네이티브 모듈이라 설치할 서버와 같은 OS·CPU·Node 주 버전에서 만드세요.
# 필요한 것: Node.js 22 이상, pnpm 11 (corepack enable), 그리고 git.
set -euo pipefail

die() { echo "오류: $*" >&2; exit 1; }

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"

command -v node >/dev/null || die "node가 없습니다 (Node.js 22 이상 필요)"
command -v pnpm >/dev/null || die "pnpm이 없습니다 — 'corepack enable' (또는 sudo corepack enable) 후 다시 실행하세요"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || die "Node.js 22 이상이 필요합니다 (지금 $(node -v))"
[ "$(id -u)" != 0 ] || echo "알림: root로 빌드하고 있습니다. 일반 사용자로 빌드하는 것을 권합니다." >&2

COMMIT=$(git rev-parse --short HEAD 2>/dev/null || echo nogit)
if [ "$COMMIT" != nogit ] && ! git diff --quiet HEAD 2>/dev/null; then COMMIT="$COMMIT-dirty"; fi
ID="$(date -u +%Y%m%d-%H%M%S)-$COMMIT"
NAME="fieldstack-$ID"

echo "▶ 의존성 설치·빌드 ($ID)"
pnpm install --frozen-lockfile
pnpm build

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

echo "▶ 운영 의존성만 모으기"
pnpm --filter @fieldstack/api deploy --prod --legacy "$STAGE/deploy"
mkdir "$STAGE/$NAME"
for f in package.json node_modules dist public; do
  [ -e "$STAGE/deploy/$f" ] || die "$f가 없습니다 (pnpm build가 끝까지 됐는지 확인)"
  cp -a "$STAGE/deploy/$f" "$STAGE/$NAME/"
done

cat > "$STAGE/$NAME/RELEASE" <<EOF
id=$ID
commit=$COMMIT
built_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
node=$(node -v)
node_abi=$(node -p process.versions.modules)
platform=$(node -p 'process.platform + "-" + process.arch')
EOF

mkdir -p releases
tar -C "$STAGE" -czf "releases/$NAME.tar.gz" "$NAME"
echo "✔ releases/$NAME.tar.gz ($(du -h "releases/$NAME.tar.gz" | cut -f1))"
echo "  설치·업데이트:  sudo ./deploy/linux/install.sh install releases/$NAME.tar.gz"
