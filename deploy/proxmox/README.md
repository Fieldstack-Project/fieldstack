# Proxmox VE에 설치 (VM · 비특권 LXC)

> **⚠ 실기 미검증.** 이 문서와 도우미(`fieldstack-pve.sh`)는 실제 Proxmox VE에서 돌려 보지 않았습니다.
> 명령·옵션 이름은 Proxmox VE 공식 문서(9.3.1, 2026-11-25)와 대조했고, 도우미는 문법 검사와 가짜 명령으로만
> 시험했습니다. 무엇을 확인했고 무엇을 못 했는지는 [아래 표](#확인한-것--실기-미검증)에 있습니다.
> 처음 쓸 때는 [실기 확인 순서](#처음-실기로-확인할-때)대로 하나씩 확인하세요.

Proxmox 안에서도 Fieldstack을 설치하는 방법은 둘 중 하나입니다.

- **게스트 안 직접 설치** — [`deploy/linux`](../linux/README.md)의 `install.sh`(systemd). LXC·VM 모두.
- **게스트 안 Docker** — 저장소 README의 Compose 예제. VM에서만 권장.

어느 쪽이든 Fieldstack은 **게스트 안 `127.0.0.1:3000`에서만** 듣습니다. 다른 기기에서는 같은 게스트의
Tailscale Serve(권장)나 리버스 프록시로 엽니다. 바깥 공개는 자동으로 켜지 않습니다.

## 어느 쪽을 고를까

| 방식 | 좋은 점 | 아쉬운 점 |
| --- | --- | --- |
| **비특권 LXC + 직접 설치** (가벼운 기본) | 메모리·디스크가 적게 듦, 빨리 켜짐, 호스트 폴더를 바로 붙일 수 있음(바인드 마운트) | 커널을 호스트와 같이 씀, systemd 보호 설정이 막힐 수 있음, uid가 밀려서(100000+) 바인드 마운트 소유권을 맞춰야 함, 실시간 이전(live migration) 없음 |
| **VM + 직접 설치** | 직접 설치를 확인한 것과 가장 비슷한 환경(Ubuntu 24.04), 보호 설정이 그대로 동작 | LXC보다 무거움(커널·메모리 따로) |
| **VM + Docker** | 이미지 하나로 업데이트, 저장소의 Compose 예제를 그대로 씀, PostgreSQL도 같은 Compose로 | Docker 자체를 관리해야 함, 가장 무거움 |
| LXC + Docker | — | **권장 안 함.** Proxmox 문서는 격리가 중요하면 컨테이너를 VM 안에서 돌리라고 권장하고, LXC 안 Docker에는 `keyctl=1`(문서: systemd-networkd와 Docker 중 하나를 고르는 셈)과 `nesting=1`이 필요합니다 |

**권장 사양** (게스트 크기는 추정값 — 실기 미검증)

| | LXC | VM |
| --- | --- | --- |
| OS | Ubuntu 24.04 LTS 템플릿 (Debian 템플릿은 미검증) | Ubuntu 24.04 LTS 클라우드 이미지 |
| CPU | 2 | 2 |
| 메모리 | 2 GB + 스왑 512 MB (빌드할 때 모자라면 잠시 4 GB로) | 4 GB |
| 디스크 | 12 GB (프로그램 묶음 빌드에 소스·의존성 공간 필요) | 20 GB (Docker 이미지·빌드 캐시 포함) |

Docker로 재 보니 앱은 가벼운 사용에서 메모리 약 50MB(프로세스 RSS 약 95MB), PostgreSQL은 약 60MB였고, 빌드는 스왑 없이 768MB로 제한한
컨테이너에서도 됐습니다(저장소 README "하드웨어 사양"). 그래서 위 크기는 넉넉한 값이고, 도우미의 기본값이기도 합니다. 줄이려면 `--memory`로 정하세요.

SQLite를 쓸 때는 데이터(`/var/lib/fieldstack`)를 로컬 디스크에 두세요. NFS·SMB 같은 네트워크 공유에는 두지 마세요.

## 도우미: `fieldstack-pve.sh` (Proxmox 호스트에서 root로)

게스트를 **만들기만** 하는 짧은 스크립트입니다. Fieldstack 설치는 게스트 안에서 합니다.

```bash
# 저장소를 호스트에 받거나 이 파일만 복사해서
./fieldstack-pve.sh lxc --id 120 --template local:vztmpl/<템플릿 파일>          # 미리보기 (아무것도 안 만듦)
./fieldstack-pve.sh lxc --id 120 --template local:vztmpl/<템플릿 파일> --yes    # 같은 명령 + --yes → 만듦
```

- **기본은 미리보기**입니다. 확인 결과(✔/✘)와 실행할 명령을 그대로 보여 주고 끝납니다. `--yes`가 없으면 아무것도 만들지 않습니다.
- **덮어쓰지 않습니다.** 다음 중 하나라도 있으면 `--yes`여도 멈춥니다:
  - 이미 쓰는 게스트 ID (`/etc/pve/nodes/*/qemu-server|lxc/<ID>.conf`, `pvesh get /cluster/nextid --vmid <ID>`)
  - 그 스토리지에 같은 ID의 디스크가 남아 있음 (`pvesm list <스토리지> --vmid <ID>`)
  - 없는 스토리지·브리지·템플릿·이미지·공개 키 파일, root가 아님
  - `--data-dir`이 비어 있지 않은 폴더(`--reuse-data`를 따로 줘야 붙임), 시스템 폴더, 상대 경로, 심볼릭 링크가 낀 경로
- `pct create`·`qm create`의 `--force`(있는 게스트 덮어쓰기)는 쓰지 않습니다. 게스트는 **꺼진 채로** 만들고, 부팅 때 자동 시작(`--onboot 1`)만 켭니다.
- 중간에 실패하면 거기서 멈추고, 그 앞 명령까지만 된 것을 알려 줍니다(되돌리지는 않음 — 만들다 만 게스트는 직접 확인 후 `pct destroy <ID>` / `qm destroy <ID>`).
- 옵션 전체: `./fieldstack-pve.sh` (인자 없이).
- 시험: `bash deploy/proxmox/test-preview.sh` — 가짜 `pct`·`qm`·`pvesh`·`pvesm`로 멈춤 조건과 넘기는 인자를 확인합니다(Proxmox 없이 돎).

만드는 것 (미리보기에 나오는 명령 그대로):

```bash
# lxc
pct create <ID> <템플릿> --hostname fieldstack --unprivileged 1 --features nesting=1 \
  --cores 2 --memory 2048 --swap 512 --rootfs <스토리지>:12 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp --onboot 1 [--ssh-public-keys <키>] [--mp0 <호스트 폴더>,mp=/var/lib/fieldstack]
# vm
qm create <ID> --name fieldstack --ostype l26 --cpu host --cores 2 --memory 4096 \
  --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-pci \
  --scsi0 <스토리지>:0,import-from=<이미지> --ide2 <스토리지>:cloudinit --boot order=scsi0 \
  --serial0 socket --vga serial0 --agent enabled=1 \
  --ciuser fsadmin --sshkeys <키> --ipconfig0 ip=dhcp --onboot 1
qm disk resize <ID> scsi0 20G
```

## A. 비특권 LXC + 직접 설치

### 1. 템플릿 받기 (호스트)

```bash
pveam update
pveam available --section system | grep -E 'ubuntu-24.04|debian-1[23]'
pveam download local <템플릿 파일>          # 예: ubuntu-24.04-standard_…_amd64.tar.zst
pveam list local
```

### 2. 컨테이너 만들기 (호스트)

```bash
pvesh get /cluster/nextid                     # 비어 있는 ID 보기
./fieldstack-pve.sh lxc --id <ID> --template local:vztmpl/<템플릿 파일> --ssh-key ~/.ssh/id_ed25519.pub
# 미리보기를 읽고 맞으면 같은 명령 끝에 --yes
```

**필요한 LXC 설정**

| 설정 | 값 | 이유 |
| --- | --- | --- |
| `unprivileged` | `1` | 게스트 root가 호스트에서는 일반 사용자(100000)로 돎 |
| `features` | `nesting=1` | Proxmox 문서: "systemd가 서비스를 격리할 때도 필요". 없으면 `fieldstack.service`의 보호 설정이 막힐 가능성이 큼 |
| `keyctl`, `fuse`, `mknod` | 끔 | Fieldstack은 안 씀 (`keyctl`은 LXC 안 Docker용) |
| 장치 | 없음 | Fieldstack 자체는 장치가 필요 없음. 게스트 안에 Tailscale을 두면 `/dev/net/tun`만 ([아래](#tailscale은-어디에)) |
| 바인드 마운트 | 선택 | `--data-dir`로 `/var/lib/fieldstack`을 호스트 폴더에 ([아래](#바인드-마운트와-uid-밀림)) |

### 3. 게스트 안에서 설치

```bash
pct start <ID> && pct enter <ID>               # 호스트에서 → 게스트 root 셸
apt update && apt install -y git curl ca-certificates build-essential python3
# Node.js 22: NodeSource 22.x 저장소 (deploy/linux/README.md "준비") → apt install -y nodejs
corepack enable
git clone https://github.com/fieldstack-project/fieldstack.git /root/fieldstack && cd /root/fieldstack
./deploy/linux/build-release.sh                # LXC 안에서 만들면 OS·Node가 맞음
./deploy/linux/install.sh install releases/fieldstack-<id>.tar.gz
journalctl -u fieldstack | grep '설치 코드' | tail -n 1
```

- 게스트 안은 root 셸이라 `sudo`가 없어도 됩니다(템플릿에 `sudo`가 없을 수 있음). `build-release.sh`는 root로 돌리면 알림만 띄우고 계속합니다.
- 빌드가 메모리 부족으로 죽으면 호스트에서 잠시 `pct set <ID> --memory 4096` 뒤 다시.
- 나머지(PostgreSQL, 업데이트·되돌리기, 제거)는 [`deploy/linux/README.md`](../linux/README.md)와 같습니다.

### 4. 서비스가 시작하지 않을 때 (systemd 보호 설정)

`systemctl status fieldstack`에 **`status=226/NAMESPACE`**가 보이면 보호 설정이 비특권 LXC 안에서 막힌 것입니다.

1. 호스트에서 `pct config <ID> | grep features` → `nesting=1`이 없으면 `pct set <ID> --features nesting=1` 뒤 컨테이너를 껐다 켭니다.
2. 그래도 안 되면 게스트 안에서 [`lxc-systemd-override.conf`](lxc-systemd-override.conf)를 덮어쓰기로 넣습니다:

   ```bash
   sudo systemctl edit fieldstack      # 파일의 [Service] 부분을 붙여 넣고 저장 (1단계부터)
   sudo systemctl restart fieldstack
   ```

   | 단계 | 끄는 항목 | 남는 것 |
   | --- | --- | --- |
   | 1 | `PrivateDevices`, `ProtectKernelTunables`, `ProtectKernelModules`, `ProtectKernelLogs`, `ProtectControlGroups`, `ProtectClock`, `ProtectHostname` | 파일 시스템 격리(`ProtectSystem=strict`, `ReadWritePaths`, `ProtectHome`, `PrivateTmp`) |
   | 2 (1로 안 될 때만) | `ProtectSystem`, `ProtectHome`, `PrivateTmp`, `ReadWritePaths` | 파일 권한(프로그램 폴더는 root 소유·읽기 전용) |

   두 단계 모두 `fieldstack` 사용자, `NoNewPrivileges`, `RestrictSUIDSGID`, `RestrictNamespaces`, `RestrictAddressFamilies`, `LockPersonality`, `UMask`는 그대로입니다.
   덮어쓰기는 `install.sh`로 업데이트해도 남고, `sudo systemctl revert fieldstack`으로 되돌립니다.

어느 항목이 실제로 막히는지는 **실기 미검증**입니다. 위 표는 "마운트 격리가 필요한 설정"을 위험이 작은 것부터 묶은 것입니다.

### 바인드 마운트와 uid 밀림

비특권 LXC는 uid·gid를 밀어서 씁니다. 게스트 안 `0`(root)은 호스트에서 `100000`, 게스트 안 `999`는 호스트에서 `100999`입니다
(기본값. 컨테이너에 `lxc.idmap`을 따로 정했다면 다름 — 도우미는 100000으로 가정).

- **새로 만들 때 (도우미 `--data-dir`):** 호스트 폴더를 만들고 `100000:100000`(= 게스트 root) 소유, 0750으로 둡니다.
  게스트 안에서 `install.sh`가 이 폴더를 `fieldstack` 사용자 소유로 바꿉니다(게스트 root는 자기 범위 안의 uid로 바꿀 수 있음).
  손으로 할 때: `mkdir -p /mnt/bindmounts/fieldstack-<ID> && chown 100000:100000 … && chmod 0750 …` → `pct set <ID> --mp0 /mnt/bindmounts/fieldstack-<ID>,mp=/var/lib/fieldstack`.
- **호스트 폴더 위치:** Proxmox 문서 권장대로 바인드 마운트 전용 폴더(예: `/mnt/bindmounts/…`)에 두고, `/`·`/var`·`/etc` 같은 시스템 폴더는 쓰지 마세요. 경로에 심볼릭 링크가 있으면 안 됩니다.
  호스트 경로 마운트는 `root@pam`만 설정할 수 있습니다(호스트 셸의 root는 해당).
- **확인:** 게스트 안 `id -u fieldstack`(예: 999) ↔ 호스트 `stat -c %u /mnt/bindmounts/fieldstack-<ID>`(예: 100999). 차이가 100000이면 맞습니다.
- **예전 데이터를 새 컨테이너에 다시 붙일 때 (`--reuse-data`):** 도우미는 소유권을 바꾸지 않습니다. 새 게스트 안에서 `install.sh` **전에**
  같은 uid로 사용자를 먼저 만들면 `install.sh`가 그 사용자를 그대로 씁니다:

  ```bash
  # 호스트: stat -c %u:%g /mnt/bindmounts/fieldstack-<ID>  → 예: 100999:100999 → 게스트 uid 999
  useradd --system --user-group --uid 999 --home-dir /var/lib/fieldstack --no-create-home --shell /usr/sbin/nologin fieldstack
  ```

  그 uid가 새 게스트에서 이미 쓰이면, 서비스를 멈추고 호스트에서 새 uid로 맞춥니다:
  `chown -R $((100000 + <새 uid>)):$((100000 + <새 gid>)) /mnt/bindmounts/fieldstack-<ID>`.
  `/etc/fieldstack/fieldstack.env`(DB 비밀번호, 예전 설치면 JWT 키)도 예전 것을 같이 가져와야 같은 로그인·DB가 됩니다.

## B. VM + 직접 설치 또는 Docker

### 1. 클라우드 이미지 받기 (호스트)

Ubuntu 24.04 LTS 클라우드 이미지(`noble-server-cloudimg-amd64.img`)를 [cloud-images.ubuntu.com](https://cloud-images.ubuntu.com/noble/current/)에서 받고
같은 폴더의 `SHA256SUMS`로 확인합니다. 받은 파일은 호스트의 아무 폴더(예: `/var/lib/vz/template/iso/`)에 둡니다.

### 2. VM 만들기 (호스트)

```bash
./fieldstack-pve.sh vm --id <ID> --image /var/lib/vz/template/iso/noble-server-cloudimg-amd64.img --ssh-key ~/.ssh/id_ed25519.pub
# 미리보기를 읽고 맞으면 같은 명령 끝에 --yes
qm start <ID>
```

- 로그인은 cloud-init 사용자(`fsadmin`, `--user`로 바꿈) + 공개 키로만 합니다(비밀번호 없음). IP는 DHCP — 공유기나 `qm guest cmd <ID> network-get-interfaces`(게스트 에이전트 설치 뒤)로 확인.
- 게스트 안: `sudo apt update && sudo apt install -y qemu-guest-agent && sudo systemctl enable --now qemu-guest-agent`.

### 3. VM 안에서 설치 — 둘 중 하나

- **직접 설치:** [`deploy/linux/README.md`](../linux/README.md) 그대로(`sudo` 사용). 직접 설치를 확인한 배포판(Ubuntu 24.04)과 같습니다.
- **Docker:** Docker 공식 문서대로 Docker Engine을 설치한 뒤 저장소 README의 Compose 예제(`compose.sqlite.yml` 또는 `compose.postgres.yml`).
  예제는 `127.0.0.1:3000`에만 게시하고 DB 포트는 내보내지 않습니다. 데이터는 이름 있는 볼륨과 `.env`에 있습니다(`down -v` 금지).

## Tailscale은 어디에

| 위치 | 권장 | 이유 |
| --- | --- | --- |
| **Fieldstack이 도는 게스트 안** | **권장** | `tailscale serve --bg 3000`이 같은 게스트의 `127.0.0.1:3000`만 tailnet에 HTTPS로 엽니다. Fieldstack은 계속 루프백에만 열리고, 게스트를 옮기거나 복원해도 tailnet 기기가 같이 갑니다. `fieldstack.env`(Docker면 `.env`)에 `TRUST_PROXY=on`. |
| Proxmox 호스트 | Proxmox 관리 화면용으로만 | 호스트 관리 화면(8006) 접속에는 좋습니다(Tailscale 문서 방법). 하지만 호스트의 Tailscale로 Fieldstack을 열려면 게스트가 루프백 밖(LAN 주소·`0.0.0.0`)에서 들어야 해서 **루프백 기본 규칙이 깨지고** LAN에도 열립니다. Fieldstack용으로는 쓰지 마세요. |
| Docker 컨테이너(사이드카) | 권장 안 함 | VM + Docker라면 VM에 Tailscale을 깔고 `tailscale serve --bg 3000`(Compose가 `127.0.0.1:3000`에 게시)이 가장 단순합니다. 사이드카 예제는 이 저장소에 없습니다. |

- **LXC 안 Tailscale:** 비특권 LXC에는 `/dev/net/tun`이 필요합니다. 호스트에서 `pct set <ID> --dev0 /dev/net/tun` 뒤 컨테이너를 껐다 켭니다
  (Tailscale 문서. 예전 방법은 `/etc/pve/lxc/<ID>.conf`에 `lxc.cgroup2.devices.allow: c 10:200 rwm`과
  `lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file`). 장치 없이 쓰는 userspace 모드에서 Serve가 되는지는 문서에 없어 미검증입니다.
- Serve 확인·끄기: `tailscale serve status`, `tailscale serve reset`. Serve는 tailnet에서 HTTPS 인증서가 켜져 있어야 합니다.
- 첫 설치 화면을 Tailscale 없이 열 때: 게스트에 SSH가 있으면 내 PC에서
  `ssh -J root@<Proxmox 호스트> -L 3000:127.0.0.1:3000 root@<게스트 IP>`(VM은 `fsadmin@`) → 내 PC 브라우저에서 `http://127.0.0.1:3000`.

## 백업

**챙길 것** — 셋이 같이 있어야 같은 계정·데이터로 되살아납니다.

| 대상 | 내용 |
| --- | --- |
| `/var/lib/fieldstack` | 데이터 (설치 상태·설정·SQLite·영수증·모듈 데이터·키 파일) |
| `/etc/fieldstack/fieldstack.env` | DB 비밀번호 (여기에만 있음). 예전 설치면 JWT 키도 |
| PostgreSQL을 쓰면 `pg_dump` | DB는 데이터 폴더에 없음 |
| (Docker) 볼륨 + `.env` | 데이터 볼륨, PG 볼륨, `.env` |

`/opt/fieldstack`(프로그램)은 묶음에서 다시 만들 수 있어 꼭 백업하지 않아도 됩니다.

**Proxmox 백업(vzdump)과의 관계**

- 데이터가 **게스트 루트 디스크 안**(기본)이면 `vzdump <ID>`가 위 셋(PG 데이터 포함)을 모두 담습니다. 일관성을 위해 `--mode stop`(잠깐 멈춤)을 권장합니다.
  `snapshot` 모드는 멈춤이 짧지만, 돌고 있는 SQLite·PostgreSQL을 디스크 상태 그대로 담습니다(복원 뒤 동작은 미검증). PG면 `pg_dump`를 따로 두면 안전합니다.
- **바인드 마운트는 vzdump에 들어가지 않습니다**(Proxmox 문서: "bind and device mount points are never backed up"). 복원하면 설정만 돌아오고, 데이터는 호스트 폴더에 그대로 있어야 합니다.
  그래서 `--data-dir`을 쓰면 호스트에서 따로 백업합니다:

  ```bash
  pct exec <ID> -- systemctl stop fieldstack
  tar --numeric-owner -C /mnt/bindmounts -czpf /root/fieldstack-<ID>-data-$(date +%F).tar.gz fieldstack-<ID>   # uid 100999 그대로
  pct exec <ID> -- systemctl start fieldstack
  pct pull <ID> /etc/fieldstack/fieldstack.env /root/fieldstack-<ID>.env && chmod 600 /root/fieldstack-<ID>.env
  pct exec <ID> -- runuser -u postgres -- pg_dump -Fc fieldstack > /root/fieldstack-<ID>.dump   # PostgreSQL을 쓸 때
  ```

- 복원은 **새 ID로** 합니다(`pct restore <새 ID> <백업 파일> --storage <스토리지>`, VM은 `qmrestore <백업 파일> <새 ID>`). 있는 게스트를 덮어쓰는 `--force`는 쓰지 마세요. 확인한 뒤 예전 게스트를 지웁니다.
- 게스트 안 `/var/backups/fieldstack`(업데이트 직전 데이터 백업)은 같은 디스크에 있습니다. vzdump 백업은 다른 스토리지에 두세요.

## 확인한 것 / 실기 미검증

| 항목 | 상태 | 비고 |
| --- | --- | --- |
| 도우미 셸 문법 | 확인 | `bash -n`, shellcheck 0.10.0 경고 0 |
| 도우미 미리보기·멈춤 조건 | 확인 (가짜 명령) | `test-preview.sh` 17개: 미리보기는 아무것도 안 만듦·폴더도 안 만듦, 이미 쓰는 ID·남은 디스크·없는 템플릿/스토리지/브리지/이미지/키·비어 있지 않은 데이터 폴더·시스템 폴더·상대 경로·root 아님이면 `--yes`여도 멈춤, `--yes`일 때 넘기는 인자 |
| 명령·옵션 이름 | 확인 (문서 대조) | Proxmox VE 9.3.1 문서(2026-11-25): `pct create`(`--unprivileged`, `--features nesting=1`, `--rootfs`, `--mp0`, `--net0`, `--onboot`, `--ssh-public-keys`, `--dev0`, `--force`), `pct set/start/enter/exec/pull/config/restore`, `qm create`(`import-from`, `cloudinit`, `--sshkeys`, `--ipconfig0`), `qm disk resize`, `qmrestore`, `pvesm status/list`, `pveam`, `pvesh get /cluster/nextid --vmid`("비어 있는지 확인"), vzdump 모드·바인드 마운트 제외, 호스트 경로 마운트는 `root@pam`만. Cloud-Init 위키(2025-11-19 수정). Tailscale 문서(LXC 2026-01-09, Proxmox 2026-01-05, Serve 2026-01-20 확인일) |
| 게스트 안 설치 흐름 자체 | 확인 (Proxmox가 아닌 환경) | WSL2 Ubuntu 24.04, systemd 컨테이너 Ubuntu 24.04·Debian 12에서 `install.sh` 설치·재시작·업데이트·되돌리기 |
| 실제 Proxmox에서 도우미 실행 (`pct create`·`qm create`가 이 인자를 받는지, 클라우드 이미지 부팅, 디스크 늘리기) | **미검증** | Proxmox 없음 |
| 비특권 LXC 안에서 `fieldstack.service` 시작 (nesting=1만으로 되는지, 덮어쓰기 1·2단계 중 무엇이 필요한지) | **미검증** | |
| 바인드 마운트 소유권 흐름 (100000 소유 폴더를 게스트 `install.sh`가 바꾸는지, `--reuse-data` 후 같은 uid) | **미검증** | 기본 이동값 100000은 Proxmox 위키 기준 |
| LXC 안 Tailscale (`--dev0 /dev/net/tun`), userspace 모드에서 Serve | **미검증** | |
| vzdump·`pct restore`·`qmrestore` 뒤 로그인·데이터, snapshot 모드의 SQLite | **미검증** | |
| VM 안 Docker(Compose) | **미검증** | Compose 예제는 Windows Docker Desktop에서 확인 |
| 호스트 재부팅 뒤 게스트 자동 시작(`onboot`)과 서비스 자동 시작 | **미검증** | |
| 게스트 권장 크기(메모리·디스크), Debian 템플릿, arm64, 템플릿의 SSH 서버 유무 | **미검증** | 추정값 |

## 처음 실기로 확인할 때

호스트 조작이라 오너가 직접 합니다. 위에서부터 하나씩:

1. `./fieldstack-pve.sh lxc …` 미리보기 → 출력의 확인 결과가 실제와 맞는지(있는 ID를 넣으면 ✘가 나오는지).
2. 빈 ID로 `--yes` → `pct config <ID>`에 `unprivileged: 1`, `features: nesting=1`, `onboot: 1`(그리고 `mp0`)이 있는지.
3. 게스트 안 설치 → `systemctl status fieldstack`이 `active (running)`인지, 아니면 `226/NAMESPACE`인지(→ 덮어쓰기 1단계부터, 무엇이 필요했는지 기록).
4. `--data-dir`을 썼다면 게스트 `id -u fieldstack`과 호스트 `stat -c %u` 차이가 100000인지, 영수증을 올린 뒤 호스트 폴더에 파일이 생기는지.
5. 게스트 재시작(`pct reboot <ID>`)·호스트 재부팅 뒤 로그인 없이 앱이 뜨는지.
6. `vzdump <ID> --mode stop` → 새 ID로 `pct restore` → 같은 계정·거래·영수증. 바인드 마운트라면 데이터가 백업에 없다는 것도.
7. VM: `qm` 도우미 → 부팅·SSH → 직접 설치 또는 Docker → 같은 확인.
8. 게스트 안 Tailscale Serve로 휴대폰에서 접속, 시도 제한이 실제 주소로 세지는지(`TRUST_PROXY=on`).
