#!/usr/bin/env bash
# Fieldstack — Ubuntu·Debian 직접 설치 (Docker 없이, systemd)
#
#   sudo ./install.sh install <fieldstack-….tar.gz>   설치 또는 업데이트 (다시 실행해도 됨)
#   sudo ./install.sh rollback [<릴리스 id>]           바로 전(또는 고른) 릴리스로 되돌리기
#   sudo ./install.sh list                            설치된 릴리스 목록
#   sudo ./install.sh uninstall [--purge --yes]       프로그램 제거 (--purge: 데이터·설정·백업·사용자까지)
#
# 만드는 것
#   /opt/fieldstack/releases/<id>   프로그램 (root 소유, 읽기 전용) — 릴리스마다 하나
#   /opt/fieldstack/current         지금 쓰는 릴리스 (링크), previous = 바로 전 릴리스
#   /var/lib/fieldstack             영구 데이터 (fieldstack 사용자, 0750) = FIELDSTACK_DATA_DIR
#   /etc/fieldstack/fieldstack.env  설정·비밀값 (root:fieldstack, 0640) — 처음 한 번만 만듦
#   /var/backups/fieldstack         업데이트·되돌리기 직전 데이터 폴더 백업 (root, 0700)
#   /etc/systemd/system/fieldstack.service, /usr/local/bin/fieldstack (관리 명령)
#
# node: FIELDSTACK_NODE=/경로/node > 이미 설치된 서비스가 쓰는 node > PATH의 node (22 이상)
set -euo pipefail

APP_USER=fieldstack
PREFIX=/opt/fieldstack
DATA_DIR=/var/lib/fieldstack
CONF_DIR=/etc/fieldstack
ENV_FILE=$CONF_DIR/fieldstack.env
BACKUP_DIR=/var/backups/fieldstack
UNIT=/etc/systemd/system/fieldstack.service
CLI=/usr/local/bin/fieldstack
HERE=$(cd "$(dirname "$0")" && pwd)

die() { echo "오류: $*" >&2; exit 1; }
say() { echo "▶ $*"; }

need_root() { [ "$(id -u)" = 0 ] || die "root로 실행하세요 (sudo $0 $*)"; }

# FIELDSTACK_NODE > 지금 서비스가 쓰는 node(업데이트·되돌리기) > PATH의 node
find_node() {
  NODE=${FIELDSTACK_NODE:-}
  [ -n "$NODE" ] || NODE=$(sed -n 's/^ExecStart=\([^ ]*\) .*/\1/p' "$UNIT" 2>/dev/null || true)
  [ -n "$NODE" ] || NODE=$(command -v node || true)
  [ -n "$NODE" ] && [ -x "$NODE" ] || die "node를 찾지 못했습니다 (Node.js 22 이상 설치, 또는 FIELDSTACK_NODE=/경로/node)"
  case $NODE in /*) ;; *) die "node는 절대 경로로 지정하세요: $NODE" ;; esac
  [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 22 ] \
    || die "Node.js 22 이상이 필요합니다 ($NODE 는 $("$NODE" -v))"
}

# 묶음 안 네이티브 모듈(better-sqlite3)이 이 node와 맞는지
check_abi() {
  [ "$(release_field "$1" node_abi)" = "$("$NODE" -p process.versions.modules)" ] \
    || die "이 릴리스는 Node $(release_field "$1" node)로 만들었습니다. 같은 주 버전의 node로 실행하거나($NODE: $("$NODE" -v)) 이 서버에서 다시 만드세요."
}

release_field() { sed -n "s/^$2=//p" "$1/RELEASE"; }
# releases/<id>를 가리키는 링크($PREFIX/current·previous)의 id, 없으면 none
link_id() { if [ -L "$PREFIX/$1" ]; then basename "$(readlink "$PREFIX/$1")"; else echo none; fi; }
current_id() { link_id current; }
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

# current → $1 로 바꾸고 previous는 그 전 current로
switch_to() {
  local old
  [ -d "$PREFIX/releases/$1" ] || die "릴리스 폴더가 없습니다: $PREFIX/releases/$1"
  old=$(current_id)
  if [ "$old" != none ] && [ "$old" != "$1" ]; then ln -sfn "releases/$old" "$PREFIX/previous"; fi
  ln -sfn "releases/$1" "$PREFIX/current.new"
  mv -Tf "$PREFIX/current.new" "$PREFIX/current"
}

backup_data() {
  # 서비스가 멈춘 상태에서 데이터 폴더 전체(SQLite·영수증·설정)를 묶어 둠. PostgreSQL DB는 들어가지 않음.
  [ -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ] || return 0
  local file
  file=$BACKUP_DIR/data-$(date -u +%Y%m%d-%H%M%S)-before-$1.tar.gz
  tar -C "$(dirname "$DATA_DIR")" -czf "$file" "$(basename "$DATA_DIR")"
  chmod 0600 "$file"
  say "데이터 폴더 백업: $file"
}

install_service_files() {
  sed "s|@NODE@|$NODE|g" "$HERE/fieldstack.service" > "$UNIT"
  sed "s|@NODE@|$NODE|g" "$HERE/fieldstack-cli.sh" > "$CLI"
  chmod 0644 "$UNIT"
  chmod 0755 "$CLI"
  systemctl daemon-reload
}

wait_healthy() {
  local port url
  port=$(env_value PORT); port=${port:-3000}
  url="http://127.0.0.1:$port/health"
  say "시작 확인: $url"
  if "$NODE" -e '
    const url = process.argv[1];
    const until = Date.now() + 60000;
    (async () => {
      while (Date.now() < until) {
        try {
          const r = await fetch(url);
          if (r.ok) { const b = await r.json(); console.log(`  mode=${b.mode} installed=${b.installed} ready=${b.ready}`); return; }
        } catch {}
        await new Promise((ok) => setTimeout(ok, 1000));
      }
      process.exit(1);
    })();' "$url"; then
    echo "✔ 실행 중 (릴리스 $(current_id))"
  else
    echo "⚠ 60초 안에 응답이 없습니다. 로그를 보세요: journalctl -u fieldstack -n 100" >&2
    echo "  바로 전 릴리스로 되돌리기: sudo $0 rollback" >&2
    exit 1
  fi
}

cmd_install() {
  local tarball=${1:-}
  [ -f "$tarball" ] || die "릴리스 묶음(.tar.gz)을 지정하세요: sudo $0 install releases/fieldstack-….tar.gz"
  find_node

  # 1) 묶음 풀기 (이미 같은 릴리스가 있으면 그대로 씀)
  install -d -m 0755 "$PREFIX/releases"
  local id dir
  UNPACK=$(mktemp -d "$PREFIX/releases/.unpack-XXXXXX")
  trap 'rm -rf "${UNPACK:-}"' EXIT
  tar -C "$UNPACK" --no-same-owner -xzf "$tarball"
  dir=$(find "$UNPACK" -mindepth 1 -maxdepth 1 -type d -name 'fieldstack-*' | head -n 1)
  [ -n "$dir" ] && [ -f "$dir/RELEASE" ] || die "Fieldstack 릴리스 묶음이 아닙니다: $tarball"
  id=$(release_field "$dir" id)
  check_abi "$dir"
  if [ -d "$PREFIX/releases/$id" ]; then
    say "릴리스 $id 는 이미 있습니다 — 그대로 씁니다"
  else
    chown -R root:root "$dir"
    chmod -R go-w "$dir"
    mv "$dir" "$PREFIX/releases/$id"
    say "릴리스 $id 풀기 완료"
  fi

  # 2) 서비스 사용자·폴더·설정 (있으면 그대로)
  if ! id "$APP_USER" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin "$APP_USER"
    say "시스템 사용자 $APP_USER 만듦"
  fi
  install -d -o "$APP_USER" -g "$APP_USER" -m 0750 "$DATA_DIR"
  install -d -o root -g "$APP_USER" -m 0750 "$CONF_DIR"
  install -d -o root -g root -m 0700 "$BACKUP_DIR"
  if [ ! -f "$ENV_FILE" ]; then
    local s1 s2
    s1=$("$NODE" -p 'require("crypto").randomBytes(32).toString("hex")')
    s2=$("$NODE" -p 'require("crypto").randomBytes(32).toString("hex")')
    sed -e "s|@JWT_SECRET@|$s1|" -e "s|@JWT_REFRESH_SECRET@|$s2|" "$HERE/fieldstack.env.example" > "$ENV_FILE"
    say "설정 파일 만듦: $ENV_FILE (JWT 키 새로 생성, DB는 SQLite)"
  fi
  chown root:"$APP_USER" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"

  # 3) 바꾸기: 멈춤 → (업데이트면) 데이터 백업 → current 전환 → 서비스 파일 → 시작
  local old
  old=$(current_id)
  if [ "$old" = "$id" ] && systemctl is-active --quiet fieldstack; then
    install_service_files
    say "이미 릴리스 $id 로 실행 중입니다 (서비스 파일만 다시 씀)"
    systemctl enable --quiet fieldstack
    systemctl restart fieldstack
  else
    systemctl stop fieldstack 2>/dev/null || true
    if [ "$old" != none ] && [ "$old" != "$id" ]; then backup_data "$id"; fi
    switch_to "$id"
    install_service_files
    systemctl enable --quiet fieldstack
    systemctl start fieldstack
    [ "$old" = none ] && say "새로 설치했습니다" || say "업데이트: $old → $id"
  fi
  wait_healthy

  if [ ! -f "$DATA_DIR/installed.lock" ]; then
    echo
    local port
    port=$(env_value PORT)
    echo "  다음: 브라우저에서 http://127.0.0.1:${port:-3000} 을 열고 설치 화면을 진행하세요."
    echo "  설치 코드:  sudo journalctl -u fieldstack | grep '설치 코드' | tail -n 1"
    echo "  PostgreSQL을 쓰려면 설치 화면 전에 $ENV_FILE 의 DB 줄을 바꾸고 sudo systemctl restart fieldstack"
  fi
}

cmd_rollback() {
  find_node
  local target=${1:-} cur
  cur=$(current_id)
  [ -n "$target" ] || target=$(link_id previous)
  [ "$target" != none ] || die "되돌릴 릴리스가 없습니다 (sudo $0 list)"
  [ -d "$PREFIX/releases/$target" ] || die "릴리스가 없습니다: $target (sudo $0 list)"
  [ "$target" != "$cur" ] || die "이미 $target 를 쓰고 있습니다"
  check_abi "$PREFIX/releases/$target"
  systemctl stop fieldstack
  backup_data "rollback-to-$target"
  switch_to "$target"
  systemctl start fieldstack
  say "되돌림: $cur → $target (데이터는 그대로입니다 — 새 버전이 바꾼 DB를 되돌리려면 README의 '데이터 백업에서 복원')"
  wait_healthy
}

cmd_list() {
  local cur prev
  cur=$(current_id)
  prev=$(link_id previous)
  [ -d "$PREFIX/releases" ] || die "설치된 릴리스가 없습니다"
  for d in "$PREFIX"/releases/*/; do
    local id mark=""
    id=$(basename "$d")
    [ "$id" = "$cur" ] && mark=" ← current"
    [ "$id" = "$prev" ] && mark=" ← previous"
    echo "$id  ($(release_field "$d" node), $(du -sh "$d" | cut -f1))$mark"
  done
}

cmd_uninstall() {
  local purge=no yes=no
  for a in "$@"; do
    case $a in
      --purge) purge=yes ;;
      --yes) yes=yes ;;
      *) die "모르는 옵션: $a" ;;
    esac
  done
  [ "$purge" = no ] || [ "$yes" = yes ] \
    || die "--purge는 데이터를 되살릴 수 없게 지웁니다. 정말이면 --purge --yes 로 실행하세요. (아무것도 지우지 않았습니다)"
  systemctl disable --now fieldstack 2>/dev/null || true
  rm -f "$UNIT" "$CLI"
  systemctl daemon-reload
  rm -rf "$PREFIX"
  say "프로그램을 지웠습니다 ($PREFIX, 서비스, $CLI)"
  if [ "$purge" = no ]; then
    echo "  남긴 것: $DATA_DIR (데이터), $ENV_FILE (설정·비밀값), $BACKUP_DIR (백업), 사용자 $APP_USER"
    echo "  다시 설치하면 이 데이터로 그대로 이어집니다. 모두 지우려면: sudo $0 uninstall --purge --yes"
    return
  fi
  rm -rf "$DATA_DIR" "$CONF_DIR" "$BACKUP_DIR"
  id "$APP_USER" >/dev/null 2>&1 && userdel "$APP_USER"
  say "데이터·설정·백업·사용자도 지웠습니다. PostgreSQL을 썼다면 DB와 역할은 따로 지우세요 (README)."
}

case ${1:-} in
  install) need_root "$@"; shift; cmd_install "$@" ;;
  rollback) need_root "$@"; shift; cmd_rollback "$@" ;;
  list) cmd_list ;;
  uninstall) need_root "$@"; shift; cmd_uninstall "$@" ;;
  *) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
