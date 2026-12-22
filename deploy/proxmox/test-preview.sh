#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2001  # 가짜 명령 본문은 일부러 작은따옴표(가짜 명령 안에서 펼침)
# fieldstack-pve.sh 시험 — 가짜 pct·qm·pvesh·pvesm·ip·id·chown으로 (Proxmox 없이, 아무 리눅스·Git Bash에서)
#
#   bash deploy/proxmox/test-preview.sh
#
# 확인하는 것: 미리보기는 아무것도 만들지 않음, 이미 쓰는 ID·남은 디스크·없는 템플릿·비어 있지 않은
# 데이터 폴더·root 아님이면 --yes 여도 멈춤, --yes일 때 넘기는 명령과 인자.
# 실제 Proxmox가 이 인자를 받아들이는지는 시험하지 않습니다(실기 미검증).
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SCRIPT=$HERE/fieldstack-pve.sh
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
FAKE=$WORK/bin
mkdir -p "$FAKE"
export FAKE_LOG=$WORK/calls.log

fake() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$FAKE/$1"; chmod +x "$FAKE/$1"; }
# 만드는 명령은 기록만 함
fake pct   'echo "pct $*" >> "$FAKE_LOG"'
fake qm    'echo "qm $*" >> "$FAKE_LOG"'
fake chown 'echo "chown $*" >> "$FAKE_LOG"'
fake id    'if [ "${1:-}" = -u ]; then echo "${FAKE_UID:-0}"; else exec /usr/bin/id "$@"; fi'
fake ip    'for b in $FAKE_BRIDGES; do [ "$3" = "$b" ] && exit 0; done; exit 1'
fake pvesh '
if [ "$1 $2" = "get /cluster/nextid" ] && [ "${3:-}" = --vmid ]; then
  for u in $FAKE_USED_IDS; do [ "$4" = "$u" ] && { echo "VM $4 already exists" >&2; exit 2; }; done
  echo "$4"; exit 0
fi
echo 100'
fake pvesm '
case $1 in
  status) echo "Name Type Status Total Used Available %"; for s in $FAKE_STORAGES; do echo "$s lvmthin active 1 1 1 1%"; done ;;
  list)
    echo "Volid Format Type Size VMID"
    if [ "${3:-}" = --vmid ]; then for d in $FAKE_LEFT_DISKS; do case $d in "$2":*-"$4"-*) echo "$d raw images 1 $4" ;; esac; done
    else for t in $FAKE_TEMPLATES; do case $t in "$2":*) echo "$t tzst vztmpl 1" ;; esac; done; fi ;;
esac'

export PATH="$FAKE:$PATH"
export FAKE_UID=0 FAKE_BRIDGES=vmbr0 FAKE_USED_IDS="101" FAKE_STORAGES="local local-lvm" FAKE_LEFT_DISKS="local-lvm:vm-105-disk-0"
TPL=local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst
export FAKE_TEMPLATES=$TPL
KEY=$WORK/id.pub; echo "ssh-ed25519 AAAAfake test" > "$KEY"
IMG=$WORK/noble-server-cloudimg-amd64.img; echo fake > "$IMG"

PASS=0 FAIL=0
# run <이름> <기대 종료 코드> -- 인자… ; 출력은 $OUT
run() {
  local name=$1 want=$2; shift 3
  : > "$FAKE_LOG"
  OUT=$(bash "$SCRIPT" "$@" 2>&1); local got=$?
  if [ "$got" = "$want" ]; then CUR_OK=1; else CUR_OK=0; echo "  (종료 코드 $got, 기대 $want)"; fi
  CUR=$name
}
expect()     { grep -qF -- "$1" <<<"$OUT" || { CUR_OK=0; echo "  (출력에 없음: $1)"; }; }
expect_log() { grep -qF -- "$1" "$FAKE_LOG" || { CUR_OK=0; echo "  (실행 기록에 없음: $1)"; }; }
no_calls()   { [ ! -s "$FAKE_LOG" ] || { CUR_OK=0; echo "  (실행된 명령이 있음: $(cat "$FAKE_LOG"))"; }; }
done_case()  { if [ "$CUR_OK" = 1 ]; then PASS=$((PASS + 1)); echo "✔ $CUR"; else FAIL=$((FAIL + 1)); echo "✘ $CUR"; echo "$OUT" | sed 's/^/    | /'; fi; }

run "lxc 미리보기: 계획만 보여 주고 아무것도 안 만듦" 0 -- lxc --id 120 --template "$TPL"
expect "pct create 120 $TPL --hostname fieldstack --unprivileged 1 --features nesting=1"
expect "--rootfs local-lvm:12 --net0 name=eth0,bridge=vmbr0,ip=dhcp --onboot 1"
expect "미리보기만 했습니다"; no_calls; done_case

run "lxc 이미 쓰는 ID → 멈춤 (--yes 여도)" 1 -- lxc --id 101 --template "$TPL" --yes
expect "ID 101 를 쓸 수 없습니다"; expect "아무것도 만들지 않았습니다"; no_calls; done_case

run "lxc 그 ID의 디스크가 스토리지에 남아 있음 → 멈춤" 1 -- lxc --id 105 --template "$TPL" --yes
expect "vm-105-disk-0"; no_calls; done_case

run "lxc 없는 템플릿 → 멈춤" 1 -- lxc --id 120 --template local:vztmpl/nothing.tar.zst --yes
expect "템플릿이 없습니다"; no_calls; done_case

run "lxc 없는 스토리지·브리지 → 멈춤" 1 -- lxc --id 120 --template "$TPL" --storage nope --bridge vmbr9 --yes
expect "스토리지 'nope'"; expect "브리지 'vmbr9'"; no_calls; done_case

FAKE_UID=1000 run "lxc --yes 인데 root 아님 → 멈춤" 1 -- lxc --id 120 --template "$TPL" --yes
expect "root로 실행하세요"; no_calls; done_case

mkdir -p "$WORK/full"; echo keep > "$WORK/full/fieldstack.db"
run "lxc 데이터 폴더가 비어 있지 않음 → 멈춤, 파일 그대로" 1 -- lxc --id 120 --template "$TPL" --data-dir "$WORK/full" --yes
expect "비어 있지 않습니다"; no_calls
[ "$(cat "$WORK/full/fieldstack.db")" = keep ] || { CUR_OK=0; echo "  (파일이 바뀜)"; }; done_case

run "lxc 시스템 폴더를 데이터 폴더로 → 멈춤" 1 -- lxc --id 120 --template "$TPL" --data-dir /var/lib --yes
expect "시스템 폴더는 안 됩니다"; no_calls; done_case

run "lxc 상대 경로 데이터 폴더 → 멈춤" 1 -- lxc --id 120 --template "$TPL" --data-dir data
expect "절대 경로로"; done_case

run "lxc 새 데이터 폴더 미리보기 → 폴더를 만들지 않음" 0 -- lxc --id 120 --template "$TPL" --data-dir "$WORK/new"
expect "chown 100000:100000 $WORK/new"; expect "--mp0 $WORK/new,mp=/var/lib/fieldstack"; no_calls
[ ! -e "$WORK/new" ] || { CUR_OK=0; echo "  (미리보기인데 폴더가 생김)"; }; done_case

run "lxc 새 데이터 폴더 --yes → 폴더·소유권·바인드 마운트·SSH 키" 0 -- lxc --id 120 --template "$TPL" --data-dir "$WORK/new" --ssh-key "$KEY" --yes
expect_log "chown 100000:100000 $WORK/new"
expect_log "pct create 120 $TPL --hostname fieldstack --unprivileged 1 --features nesting=1 --cores 2 --memory 2048 --swap 512 --rootfs local-lvm:12 --net0 name=eth0,bridge=vmbr0,ip=dhcp --onboot 1 --ssh-public-keys $KEY --mp0 $WORK/new,mp=/var/lib/fieldstack"
expect "만들었습니다"
[ -d "$WORK/new" ] || { CUR_OK=0; echo "  (폴더가 없음)"; }; done_case

run "lxc --reuse-data → 소유권을 바꾸지 않고 붙임" 0 -- lxc --id 121 --template "$TPL" --data-dir "$WORK/full" --reuse-data --yes
expect_log "--mp0 $WORK/full,mp=/var/lib/fieldstack"
if grep -q chown "$FAKE_LOG"; then CUR_OK=0; echo "  (chown이 실행됨)"; fi; done_case

run "vm 미리보기" 0 -- vm --id 130 --image "$IMG" --ssh-key "$KEY"
expect "qm create 130 --name fieldstack --ostype l26 --cpu host --cores 2 --memory 4096 --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-pci --scsi0 local-lvm:0,import-from=$IMG --ide2 local-lvm:cloudinit --boot order=scsi0 --serial0 socket --vga serial0 --agent enabled=1 --ciuser fsadmin --sshkeys $KEY --ipconfig0 ip=dhcp --onboot 1"
expect "qm disk resize 130 scsi0 20G"; no_calls; done_case

run "vm SSH 키·이미지 없음 → 멈춤" 1 -- vm --id 130 --image "$WORK/none.img" --yes
expect "--ssh-key 가 필요합니다"; expect "이미지 파일을 읽을 수 없습니다"; no_calls; done_case

run "vm --yes → qm create·disk resize" 0 -- vm --id 130 --image "$IMG" --ssh-key "$KEY" --disk 32 --yes
expect_log "qm create 130 "; expect_log "qm disk resize 130 scsi0 32G"; done_case

run "모르는 옵션 → 종료 2" 2 -- lxc --force
expect "모르는 옵션"; no_calls; done_case

run "숫자가 아닌 값 → 멈춤" 1 -- lxc --id abc --template "$TPL" --memory 2G
expect "--id 은 숫자여야"; expect "--memory 은 숫자여야"; done_case

echo
echo "통과 $PASS · 실패 $FAIL"
[ "$FAIL" = 0 ]
