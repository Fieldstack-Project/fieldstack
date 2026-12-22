#!/usr/bin/env bash
# Fieldstack — Proxmox VE 게스트 만들기 도우미 (Proxmox 호스트에서 root로)
#
#   ⚠ 실기 미검증: 실제 Proxmox VE에서 돌려 보지 않았습니다. 문법 검사(bash -n, shellcheck)와
#     가짜 명령으로 미리보기·멈춤 조건만 시험했습니다 (README의 "확인한 것 / 실기 미검증").
#
#   ./fieldstack-pve.sh lxc --id <ID> --template <스토리지:vztmpl/파일> [옵션]   비특권 LXC
#   ./fieldstack-pve.sh vm  --id <ID> --image <클라우드 이미지 파일> --ssh-key <공개 키 파일> [옵션]
#
# 기본은 미리보기입니다: 확인 결과와 실행할 명령만 보여 주고 아무것도 만들지 않습니다.
# 같은 명령 끝에 --yes 를 붙여야 만듭니다. 이미 쓰는 게스트 ID, 그 ID의 디스크, 비어 있지 않은
# 데이터 폴더가 있으면 멈춥니다(덮어쓰지 않음, pct/qm의 --force는 쓰지 않음). 만든 게스트는 꺼진 채로 둡니다.
# Fieldstack 설치는 게스트 안에서 합니다 (deploy/proxmox/README.md).
#
# 공통    --name fieldstack  --storage local-lvm  --disk <GB>  --cores 2  --memory <MiB>  --bridge vmbr0  --yes
# lxc     --swap 512  --ssh-key <공개 키 파일>
#         --data-dir <호스트 폴더>  게스트 /var/lib/fieldstack 을 호스트 폴더로 바인드 마운트 (없는 폴더나 빈 폴더)
#         --reuse-data              --data-dir 에 이미 있는 Fieldstack 데이터를 그대로 붙임 (소유권은 바꾸지 않음)
# vm      --user fsadmin (cloud-init 로그인 사용자)
set -euo pipefail

die() { echo "오류: $*" >&2; exit 2; }
usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

KIND=${1:-}
[ "$KIND" = lxc ] || [ "$KIND" = vm ] || usage
shift
ID='' NAME=fieldstack STORAGE=local-lvm DISK='' CORES=2 MEMORY='' BRIDGE=vmbr0 YES=no
SWAP=512 SSH_KEY='' DATA_DIR='' REUSE=no TEMPLATE='' IMAGE='' CI_USER=fsadmin
while [ $# -gt 0 ]; do
  case $1 in
    --yes) YES=yes; shift; continue ;;
    --reuse-data) REUSE=yes; shift; continue ;;
    --id|--name|--storage|--disk|--cores|--memory|--bridge|--swap|--ssh-key|--data-dir|--template|--image|--user)
      [ $# -ge 2 ] || die "$1 에 값이 필요합니다" ;;
    *) die "모르는 옵션: $1 (도움말: $0)" ;;
  esac
  case $1 in
    --id) ID=$2 ;; --name) NAME=$2 ;; --storage) STORAGE=$2 ;; --disk) DISK=$2 ;;
    --cores) CORES=$2 ;; --memory) MEMORY=$2 ;; --bridge) BRIDGE=$2 ;; --swap) SWAP=$2 ;;
    --ssh-key) SSH_KEY=$2 ;; --data-dir) DATA_DIR=$2 ;; --template) TEMPLATE=$2 ;;
    --image) IMAGE=$2 ;; --user) CI_USER=$2 ;;
  esac
  shift 2
done
if [ "$KIND" = lxc ]; then
  DISK=${DISK:-12} MEMORY=${MEMORY:-2048} GUEST_CMD=pct CONTENT=rootdir
else
  DISK=${DISK:-20} MEMORY=${MEMORY:-4096} GUEST_CMD=qm CONTENT=images
fi

# 비특권 LXC의 기본 uid·gid 이동: 게스트 안 0 → 호스트 100000 (lxc.idmap을 따로 정했다면 다름)
MAP_BASE=100000
PROBLEMS=0
ok()  { echo "  ✔ $*"; }
bad() { echo "  ✘ $*"; PROBLEMS=$((PROBLEMS + 1)); }
num() { case $2 in ''|*[!0-9]*) bad "$1 은 숫자여야 합니다: '$2'"; return 1 ;; esac; }
first_col() { awk 'NR > 1 { print $1 }'; }   # pvesm 표의 첫 열 (머리 줄 빼고)

# ── 1) 확인만 (아무것도 바꾸지 않음) ─────────────────────────────
if [ "$YES" = yes ]; then MODE='만들기 (--yes)'; else MODE='미리보기 (아무것도 만들지 않음)'; fi
echo "Fieldstack Proxmox 도우미 — $KIND $MODE"
echo "⚠ 실기 미검증 도우미입니다. 아래 명령을 읽고 맞는지 먼저 확인하세요."
echo
echo "확인:"
for c in pvesh pvesm "$GUEST_CMD" ip; do
  command -v "$c" >/dev/null 2>&1 || bad "'$c' 명령이 없습니다 — Proxmox VE 호스트에서 실행하세요"
done
if [ "$(id -u)" = 0 ]; then ok "root로 실행"
elif [ "$YES" = yes ]; then bad "--yes 는 root로 실행하세요"
else echo "  · root가 아니라 일부 확인이 실패할 수 있습니다"; fi
num --cores "$CORES" || true
num --memory "$MEMORY" || true
num --disk "$DISK" || true
[ "$KIND" = vm ] || num --swap "$SWAP" || true

# 게스트 ID: 클러스터 전체 설정(/etc/pve/nodes/*)과 API(/cluster/nextid --vmid = "비어 있는지 확인")
if [ -z "$ID" ]; then
  bad "--id 가 필요합니다 (비어 있는 번호 보기: pvesh get /cluster/nextid)"
elif num --id "$ID"; then
  conf=$(ls /etc/pve/nodes/*/qemu-server/"$ID".conf /etc/pve/nodes/*/lxc/"$ID".conf 2>/dev/null || true)
  if [ "$ID" -lt 100 ]; then bad "ID는 100 이상이어야 합니다"
  elif [ -n "$conf" ]; then bad "ID $ID 는 이미 있는 게스트입니다: $conf — 덮어쓰지 않습니다"
  elif ! pvesh get /cluster/nextid --vmid "$ID" >/dev/null 2>&1; then
    bad "ID $ID 를 쓸 수 없습니다 (이미 쓰는 중이거나 확인 실패: pvesh get /cluster/nextid --vmid $ID)"
  else ok "ID $ID 비어 있음"; fi
fi

if pvesm status --content "$CONTENT" 2>/dev/null | first_col | grep -qx -- "$STORAGE"; then
  ok "스토리지 $STORAGE ($CONTENT 가능)"
  if [ -n "$ID" ]; then
    left=$(pvesm list "$STORAGE" --vmid "$ID" 2>/dev/null | first_col | tr '\n' ' ' || true)
    if [ -n "$left" ]; then bad "스토리지 $STORAGE 에 ID $ID 의 디스크가 남아 있습니다: $left— 덮어쓰지 않습니다"
    else ok "스토리지 $STORAGE 에 ID $ID 디스크 없음"; fi
  fi
else bad "스토리지 '$STORAGE' 가 없거나 $CONTENT 를 담을 수 없습니다 (pvesm status --content $CONTENT)"; fi

if ip link show "$BRIDGE" >/dev/null 2>&1; then ok "브리지 $BRIDGE"
else bad "브리지 '$BRIDGE' 가 없습니다 (ip link show)"; fi
if [ -z "$SSH_KEY" ]; then :
elif [ -r "$SSH_KEY" ]; then ok "공개 키 $SSH_KEY"
else bad "공개 키 파일을 읽을 수 없습니다: $SSH_KEY"; fi

NEW_DATA_DIR=no
if [ "$KIND" = lxc ]; then
  if [ -z "$TEMPLATE" ]; then
    bad "--template 이 필요합니다 (예: local:vztmpl/debian-12-standard_…_amd64.tar.zst — pveam list local)"
  elif pvesm list "${TEMPLATE%%:*}" --content vztmpl 2>/dev/null | first_col | grep -qx -- "$TEMPLATE"; then
    ok "템플릿 $TEMPLATE"
  else bad "템플릿이 없습니다: $TEMPLATE (pveam update → pveam available --section system → pveam download local <파일>)"; fi

  # 바인드 마운트 원본: 절대 경로, 심볼릭 링크 없음, 시스템 폴더 아님 (공식 문서 권장: /mnt/bindmounts 아래)
  if [ -n "$DATA_DIR" ]; then
    case $DATA_DIR in
      /|/etc|/etc/*|/var|/var/lib|/usr|/usr/*|/root|/home|/opt|/boot|/proc|/sys|/dev)
        bad "--data-dir 에 시스템 폴더는 안 됩니다: $DATA_DIR (예: /mnt/bindmounts/fieldstack-$ID)" ;;
      /*) [ "$(realpath -m "$DATA_DIR")" = "$DATA_DIR" ] \
            || bad "--data-dir 에 심볼릭 링크·'..'·끝의 '/'가 없어야 합니다: $DATA_DIR" ;;
      *) bad "--data-dir 는 절대 경로로: $DATA_DIR" ;;
    esac
    if [ "$REUSE" = yes ]; then
      if [ -d "$DATA_DIR" ]; then ok "데이터 폴더 $DATA_DIR 을 그대로 붙임 (소유 uid:gid $(stat -c %u:%g "$DATA_DIR") — 바꾸지 않음)"
      else bad "--reuse-data 인데 폴더가 없습니다: $DATA_DIR"; fi
    elif [ ! -e "$DATA_DIR" ]; then NEW_DATA_DIR=yes; ok "데이터 폴더 $DATA_DIR 새로 만듦"
    elif [ -d "$DATA_DIR" ] && [ -z "$(ls -A "$DATA_DIR")" ]; then NEW_DATA_DIR=yes; ok "데이터 폴더 $DATA_DIR (비어 있음)"
    else bad "데이터 폴더 $DATA_DIR 가 비어 있지 않습니다 — 덮어쓰지 않습니다 (기존 데이터를 붙이려면 --reuse-data)"; fi
  elif [ "$REUSE" = yes ]; then bad "--reuse-data 는 --data-dir 와 같이 씁니다"; fi
else
  if [ -z "$IMAGE" ]; then bad "--image 가 필요합니다 (호스트에 받아 둔 클라우드 이미지, 예: Ubuntu 24.04 …-cloudimg-amd64.img)"
  elif [ -r "$IMAGE" ]; then ok "이미지 $IMAGE"
  else bad "이미지 파일을 읽을 수 없습니다: $IMAGE"; fi
  [ -n "$SSH_KEY" ] || bad "--ssh-key 가 필요합니다 (클라우드 이미지는 비밀번호 로그인이 없음)"
fi

# ── 2) 계획: 미리보기는 보여 주기만, --yes 는 보여 주고 실행 ─────────
step() {
  echo "  \$ $*"
  if [ "$YES" = yes ]; then "$@"; fi
}

plan() {
  if [ "$KIND" = lxc ]; then
    local extra=()
    [ -z "$SSH_KEY" ] || extra+=(--ssh-public-keys "$SSH_KEY")
    if [ -n "$DATA_DIR" ]; then
      extra+=(--mp0 "$DATA_DIR,mp=/var/lib/fieldstack")
      if [ "$NEW_DATA_DIR" = yes ]; then
        # 게스트 root(= 호스트 $MAP_BASE) 소유로 만들면 게스트 안 install.sh가 fieldstack 사용자로 바꿉니다
        step mkdir -p "$DATA_DIR"
        step chown "$MAP_BASE:$MAP_BASE" "$DATA_DIR"
        step chmod 0750 "$DATA_DIR"
      fi
    fi
    step pct create "$ID" "$TEMPLATE" --hostname "$NAME" --unprivileged 1 --features nesting=1 \
      --cores "$CORES" --memory "$MEMORY" --swap "$SWAP" --rootfs "$STORAGE:$DISK" \
      --net0 "name=eth0,bridge=$BRIDGE,ip=dhcp" --onboot 1 "${extra[@]}"
  else
    step qm create "$ID" --name "$NAME" --ostype l26 --cpu host --cores "$CORES" --memory "$MEMORY" \
      --net0 "virtio,bridge=$BRIDGE" --scsihw virtio-scsi-pci \
      --scsi0 "$STORAGE:0,import-from=$IMAGE" --ide2 "$STORAGE:cloudinit" --boot order=scsi0 \
      --serial0 socket --vga serial0 --agent enabled=1 \
      --ciuser "$CI_USER" --sshkeys "$SSH_KEY" --ipconfig0 ip=dhcp --onboot 1
    step qm disk resize "$ID" scsi0 "${DISK}G"
  fi
}

echo
if [ "$PROBLEMS" -gt 0 ]; then
  YES=no
  echo "실행할 명령 (참고용 — 위 문제 때문에 실행하지 않음):"
  plan
  echo
  echo "✘ 문제 $PROBLEMS 개 — 아무것도 만들지 않았습니다. 고친 뒤 다시 실행하세요."
  exit 1
fi
if [ "$YES" = no ]; then
  echo "실행할 명령:"
  plan
  echo
  echo "미리보기만 했습니다 — 아무것도 만들지 않았습니다. 맞으면 같은 명령 끝에 --yes 를 붙여 실행하세요."
  exit 0
fi
echo "실행:"
trap 'echo "✘ 중간에 멈췄습니다 — 위에 보인 명령 중 마지막 것이 실패했고, 그 앞 명령까지만 됐습니다." >&2' ERR
plan
trap - ERR
echo
echo "✔ 만들었습니다 (꺼진 상태). 다음은 deploy/proxmox/README.md:"
if [ "$KIND" = lxc ]; then
  echo "  pct start $ID && pct enter $ID   → 게스트 안에서 deploy/linux/install.sh 로 설치"
else
  echo "  qm start $ID → ssh $CI_USER@<게스트 IP> → 게스트 안에서 Docker(Compose) 또는 deploy/linux/install.sh 로 설치"
fi
