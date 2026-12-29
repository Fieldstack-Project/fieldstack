# 리눅스 직접 설치 (Ubuntu·Debian, systemd)

Docker 없이 서버에 바로 설치합니다. 프로그램은 전용 시스템 사용자(`fieldstack`)로 돌고,
부팅할 때 저절로 켜지며, 로그는 journald에 남습니다. 기본은 **이 서버 안(`127.0.0.1`)에서만** 열립니다.

## 확인한 환경

| 항목 | 확인함 | 확인하지 않음 |
| --- | --- | --- |
| OS | Ubuntu 24.04 LTS (WSL2, systemd 컨테이너), Debian 12 (systemd 컨테이너) | 실제 Ubuntu·Debian 서버·VM, Ubuntu 22.04, Debian 13, arm64 |
| Node.js | 22.24.0 — NodeSource 패키지(`/usr/bin/node`), nodejs.org 공식 tarball(`/opt`) | 다른 버전 |
| DB | SQLite, PostgreSQL 16.16 (WSL2 Ubuntu 24.04의 `postgresql-16` 패키지) | Debian의 PostgreSQL, 다른 PostgreSQL 버전 |
| 확인한 흐름 | 설치 → 로그인 → 거래·영수증 저장 → 서비스 재시작 → 앱 강제 종료 뒤 저절로 다시 시작 → 배포판·컨테이너 재시작 뒤 저절로 시작 → 업데이트 → 되돌리기 → 백업 복원(`fieldstack restore`, WSL2에서는 데이터 폴더 묶음·`pg_restore`도) → `migrate-data`(WSL2) → 제거 → 다시 설치 | 실제 전원 재부팅, 이 설치에서 설치 화면을 브라우저로 클릭(설치 API로 확인, 브라우저 클릭은 Docker에서만) |

## 하드웨어 사양

최소 1코어·메모리 1GB·남은 디스크 5GB, 권장 2코어·2GB·10GB(+ 첨부파일·백업 크기). 앱은 가만히 있을 때 메모리 약 40MB
(프로세스 RSS 약 95MB), 설치된 릴리스 하나는 63MB입니다. 서버에서 묶음을 만들 때는 빌드에 쓸 남은 메모리가 768MB 이상 있어야 합니다
(스왑 없이 768MB로 제한한 컨테이너에서 확인, 2코어로 약 4분). 잰 방법과 값은 저장소 README의 "하드웨어 사양"에 있습니다.

## 무엇이 어디에 생기나

| 위치 | 내용 | 소유·권한 |
| --- | --- | --- |
| `/opt/fieldstack/releases/<id>/` | 프로그램 (릴리스마다 하나) | root, 읽기 전용 |
| `/opt/fieldstack/current` → `releases/<id>` | 지금 쓰는 릴리스 (`previous`는 바로 전 릴리스) | root |
| `/var/lib/fieldstack/` | **영구 데이터** (`FIELDSTACK_DATA_DIR`): 설치 상태, 설정, SQLite DB, 영수증, 모듈 데이터, 키 파일(`jwt.key`·`secret.key`) | `fieldstack`, 0750 |
| `/etc/fieldstack/fieldstack.env` | 설정과 **비밀값**(DB 주소) — 처음 설치 때 한 번만 만듦 | `root:fieldstack`, 0640 |
| `/var/backups/fieldstack/` | 업데이트·되돌리기 직전 데이터 폴더 백업 (`data-<시각>-before-<id>.tar.gz`) | root, 0700 |
| `/etc/systemd/system/fieldstack.service` | 서비스 | root |
| `/usr/local/bin/fieldstack` | 관리 명령 (서비스와 같은 사용자·설정으로 실행) | root |

서비스는 데이터 폴더에만 쓸 수 있습니다(`ProtectSystem=strict`, `ReadWritePaths=/var/lib/fieldstack`).
데이터 폴더를 바꾸려면 `fieldstack.env`의 `FIELDSTACK_DATA_DIR`와 함께 `sudo systemctl edit fieldstack`으로
`ReadWritePaths=`도 같은 곳으로 바꾸세요.

## 준비

```bash
sudo apt update
sudo apt install -y git curl build-essential python3   # build-essential·python3: better-sqlite3를 직접 빌드할 때
```

**Node.js 22 이상**이 필요합니다. Ubuntu 24.04 기본 저장소의 `nodejs`는 18이라 쓸 수 없습니다.

- 권장: [NodeSource](https://github.com/nodesource/distributions)의 22.x 저장소 → `sudo apt install -y nodejs`.
  `apt upgrade`로 보안 업데이트를 받고 `/usr/bin/node`에 설치됩니다.
- 또는 [nodejs.org](https://nodejs.org/en/download)의 linux-x64 tarball을 `/opt`에 풀고(`SHASUMS256.txt`로 확인),
  설치할 때 `FIELDSTACK_NODE=/opt/<폴더>/bin/node`를 줍니다. 이미 다른 버전의 node가 있는 서버라면 이쪽이 기존 것을 건드리지 않습니다.

pnpm은 Node에 들어 있는 corepack으로 켭니다: `sudo corepack enable` (버전은 `package.json`이 정함).

## 설치

```bash
git clone https://github.com/fieldstack-project/fieldstack.git
cd fieldstack
./deploy/linux/build-release.sh                      # 일반 사용자로 → releases/fieldstack-<id>.tar.gz
sudo ./deploy/linux/install.sh install releases/fieldstack-<id>.tar.gz
sudo journalctl -u fieldstack | grep '설치 코드' | tail -n 1
```

`install.sh install`이 하는 일: 묶음을 `/opt/fieldstack/releases/<id>`에 풀기 → 시스템 사용자 `fieldstack` 만들기 →
데이터·설정·백업 폴더 만들기 → `fieldstack.env`가 없으면 만들기(DB는 SQLite, 로그인 키는 처음 켤 때 데이터 폴더의 `jwt.key`에 자동으로 만듦) → `current` 바꾸기 →
서비스 등록·켜기(`enable`) → `/health`로 시작 확인. 다시 실행해도 됩니다(있는 사용자·설정·데이터는 그대로).

그다음 브라우저에서 `http://127.0.0.1:3000`을 열고 설치 코드 → 연결 테스트 → 관리자 → 설치. 끝나면 방금 만든 관리자로 로그인된 메인 화면이 바로 열립니다.
서버에 화면이 없으면 내 PC에서 SSH로 포트를 넘겨서 엽니다: `ssh -L 3000:127.0.0.1:3000 <서버>` → 내 PC 브라우저에서 같은 주소.

- 묶음은 **설치할 서버와 같은 OS·CPU·Node 주 버전**에서 만드세요(better-sqlite3 네이티브 모듈). 다르면 설치 스크립트가 멈춥니다.
- 포트를 바꾸려면 `/etc/fieldstack/fieldstack.env`의 `PORT`를 고치고 `sudo systemctl restart fieldstack`.
- 설치 마법사는 이 설치에서 DB를 직접 띄우지 않습니다(`FIELDSTACK_DB_AUTO_SETUP=off`). DB는 `fieldstack.env`가 정합니다.

### PostgreSQL 16을 쓸 때

설치 화면을 열기 **전에** 정하세요. Ubuntu 24.04는 기본 저장소에 16이 있습니다(Debian은 [PostgreSQL 저장소](https://www.postgresql.org/download/linux/debian/) 필요, 미검증).

```bash
sudo apt install -y postgresql-16          # 기본으로 127.0.0.1:5432에서만 받음
openssl rand -hex 24                       # DB 비밀번호로 쓸 값
sudo -u postgres psql -c "CREATE ROLE fieldstack LOGIN PASSWORD '<비밀번호>'" \
                      -c "CREATE DATABASE fieldstack OWNER fieldstack"
sudo nano /etc/fieldstack/fieldstack.env   # DB_PROVIDER=sqlite 줄을 지우고 아래 두 줄
#   DB_PROVIDER=postgres
#   DATABASE_URL=postgresql://fieldstack:<비밀번호>@127.0.0.1:5432/fieldstack
sudo systemctl restart fieldstack
```

설치 화면은 이 DB를 비밀번호를 가린 채 보여 주고, 데이터 폴더의 설정 파일에는 주소·비밀번호를 쓰지 않습니다.

## 상태 · 로그 · 재시작

```bash
systemctl status fieldstack
journalctl -u fieldstack -f                 # 실시간
journalctl -u fieldstack --since today
sudo systemctl restart fieldstack           # 설정을 바꾼 뒤
curl -s http://127.0.0.1:3000/health        # mode·installed·ready·db
```

- 부팅하면 저절로 켜집니다(`enable`). 앱이 비정상으로 끝나면 5초 뒤 다시 켭니다(`Restart=on-failure`).
- 끌 때는 SIGTERM을 보내고 앱이 스케줄러·DB 연결을 정리합니다.
- DB가 늦게 켜지거나 잠시 끊기면 앱은 오류 모드로 기다리며 저절로 다시 연결합니다.

## 관리자 비밀번호·PIN을 잊었을 때 (서버 셸에서)

```bash
sudo fieldstack reset-admin                      # 관리자가 한 명이면 그 사람. 여럿이면 --email 로 고름
sudo fieldstack reset-admin --email me@example.com --clear-pin   # PIN도 지움 (다음 중요한 동작 때 새로 정함)
```

패스키는 그대로 둡니다. 패스키를 등록한 기기를 잃어버렸으면 `--clear-passkeys`를 붙이세요(그 계정의 패스키를 모두 지움).
비밀번호 로그인이 꺼져 있으면 다시 켭니다(토큰은 비밀번호로 들어가는 길이라서).
싱글 사인온 연결은 그대로 둡니다. "싱글 사인온을 2단계 인증으로 인정" 때문에 비밀번호로 들어올 수 없으면 그 설정만 끕니다.

그 사람의 로그인을 모두 끊고, 한 번만 쓰는 복구 토큰(30분)을 화면에 한 번 보여 주고, 감사 로그에 남깁니다.
브라우저에서 "비밀번호를 잊으셨나요?"를 누르고 이메일·토큰·새 비밀번호를 넣으세요. 서비스는 켜 둔 채로 됩니다.

## 업데이트

```bash
cd fieldstack && git pull
./deploy/linux/build-release.sh
sudo fieldstack backup        # 앱 백업 (DB — PostgreSQL 포함 — 와 모든 첨부). 서비스가 돌아도 됨
sudo ./deploy/linux/install.sh install releases/fieldstack-<새 id>.tar.gz
```

서비스를 멈춤 → **데이터 폴더를 `/var/backups/fieldstack/`에 묶어 둠** → `current`를 새 릴리스로, `previous`를 전 릴리스로 →
시작 → `/health` 확인. 설정 파일(`fieldstack.env`)과 데이터는 그대로입니다.
이 자동 백업(데이터 폴더 묶음)에는 PostgreSQL DB가 없으니 위처럼 앱 백업(`sudo fieldstack backup`)을 먼저 하세요
(원하면 `sudo -u postgres pg_dump -Fc fieldstack > ~/fieldstack-before-update.dump`도 됩니다).

## 되돌리기

```bash
sudo ./deploy/linux/install.sh list                 # 설치된 릴리스 (current·previous 표시)
sudo ./deploy/linux/install.sh rollback             # 바로 전 릴리스로
sudo ./deploy/linux/install.sh rollback <id>        # 고른 릴리스로
```

되돌리기는 **프로그램만** 바꿉니다. 새 버전이 DB 구조를 바꿨는데 예전 버전이 그걸 읽지 못하면, 아래처럼 업데이트 직전 백업에서 데이터도 되돌리세요.

### 데이터 백업에서 복원

```bash
sudo systemctl stop fieldstack
sudo mv /var/lib/fieldstack /var/lib/fieldstack.broken-$(date +%Y%m%d)
sudo tar -C /var/lib -xzf /var/backups/fieldstack/data-<시각>-before-<id>.tar.gz
# PostgreSQL을 썼다면 DB도:
sudo -u postgres pg_restore --clean --if-exists -d fieldstack < ~/fieldstack-before-update.dump
sudo systemctl start fieldstack
```

잘 되는 것을 확인한 뒤 `/var/lib/fieldstack.broken-…`을 지우세요.

SQLite 파일(`/var/lib/fieldstack/db/fieldstack.db`)만 없어졌거나 빈 파일이면, 서버는 빈 DB로 시작하지 않고
`SQLITE_DATA_MISSING` 화면·로그(`journalctl -u fieldstack`)로 알립니다. 백업에서 그 파일만 되돌려도(소유자 `fieldstack`)
재시작 없이 "다시 확인"으로 로그인 화면이 열립니다.

## 백업 · 정리

- **앱 백업**(관리자 → 백업, 기본 매일 03:30, 최근 7개·30일): DB 전체(PostgreSQL 포함)와 모든 저장소(로컬·NAS·S3)의 첨부를
  묶음 하나로 `/var/lib/fieldstack/backups/app/`에 만듭니다. 다른 디스크에 두려면 `fieldstack.env`에
  `FIELDSTACK_BACKUP_DIR=/mnt/backup/fieldstack`(fieldstack 사용자가 쓸 수 있게 `chown fieldstack:fieldstack`)을 넣고 서비스를 다시 시작하세요.
  ```bash
  sudo fieldstack backup                    # 지금 백업, --list는 목록
  sudo fieldstack verify <파일>              # 해시 확인
  sudo systemctl stop fieldstack
  sudo fieldstack restore <파일> --dry-run   # 미리보기 (아무것도 바꾸지 않음)
  sudo fieldstack restore <파일> --yes       # 복원 (지금 데이터는 먼저 자동 백업)
  sudo systemctl start fieldstack
  ```
- 앱 백업에 **들어가지 않는 것**: `/etc/fieldstack/fieldstack.env`(DB 비밀번호)와 키 파일 `secret.key`·`jwt.key`(기본). 앞의 둘은 따로 보관하세요
  (`jwt.key`는 없으면 새로 만들고, 다시 로그인하면 됩니다).
- 평소에 챙길 것: 앱 백업 파일(다른 곳에 복사) **그리고** `/etc/fieldstack/fieldstack.env`, `/var/lib/fieldstack/secret.key`.
  `/var/backups/fieldstack`(업데이트 직전 데이터 폴더 묶음)도 같은 디스크에 있으니 다른 곳에도 복사해 두세요.
- 자동 백업·옛 릴리스는 저절로 지워지지 않습니다. 필요 없는 것은 직접 지우세요:
  `sudo rm /var/backups/fieldstack/data-<…>.tar.gz`, `sudo rm -rf /opt/fieldstack/releases/<current·previous가 아닌 id>`.

## 다른 기기에서 접속

기본 설정은 서버 밖에서 접속할 수 없습니다. 바깥에 공개하는 것은 자동으로 켜지 않습니다.

- **Tailscale Serve (권장):** `sudo tailscale serve --bg 3000` → tailnet 안 기기에서만 `https://<기기>.<tailnet>.ts.net`.
  그리고 `fieldstack.env`에 `TRUST_PROXY=on` → `sudo systemctl restart fieldstack`(시도 제한이 실제 접속 주소로 셈).
- **리버스 프록시(Caddy·nginx):** 같은 서버에서 `127.0.0.1:3000`으로 넘기고 `TRUST_PROXY=on`. 인터넷에 여는 것은
  직접 판단하세요(HTTPS·방화벽 필수).
- `FIELDSTACK_HOST=0.0.0.0`은 모든 네트워크에서 받습니다. 공인 IP에 바로 연결된 서버라면 쓰지 마세요.
- Cloudflare Tunnel: 이 설치에는 `cloudflared` 실행 파일이 없어 관리 화면에서 터널을 시작하면 실패합니다.

## 예전 설치에서 옮기기 (`migrate-data`)

예전 버전(데이터를 프로그램 폴더에 두던 때)의 `installed.lock`·`fieldstack.config.json`·영수증·SQLite를 데이터 폴더로 옮깁니다.
`fieldstack` 명령은 서비스와 같은 사용자·같은 `fieldstack.env`로 돌아서 같은 데이터 폴더에 씁니다.

```bash
sudo systemctl stop fieldstack                       # 예전 서버도 멈춤
sudo fieldstack migrate-data --dry-run --from /srv/fieldstack-old   # 미리보기
sudo fieldstack migrate-data --from /srv/fieldstack-old
sudo systemctl start fieldstack
```

- `fieldstack` 사용자가 예전 폴더를 **읽을 수 있어야** 합니다. 홈 폴더(`/home/<사용자>`, 보통 0750) 아래는 못 읽으니 사본을 둡니다:
  `sudo cp -a ~/fieldstack /srv/fieldstack-old && sudo chmod -R a+rX /srv/fieldstack-old`. 못 읽으면 도구가 오류로 멈춥니다.
- 새로 설치한 직후(설치 화면 단계)에 옮기세요. 이미 설치 화면을 마쳤다면 새 설치 표시와 충돌해서 멈춥니다(덮어쓰지 않음).
- 예전 PostgreSQL DB를 계속 쓰려면 `fieldstack.env`의 `DB_PROVIDER=postgres`·`DATABASE_URL`을 그 DB로 정한 뒤 옮기세요.
  다른 서버로 DB를 옮기는 것은 `pg_dump`/`pg_restore`로 따로 합니다.
- 나머지(원본 보존, 다시 실행, 실패 시 되돌림)는 저장소 README의 "예전 버전에서 업데이트할 때"와 같습니다.

## 제거

```bash
sudo ./deploy/linux/install.sh uninstall                 # 프로그램·서비스·명령만 지움 (데이터·설정·백업·사용자는 남김)
sudo ./deploy/linux/install.sh uninstall --purge --yes   # 데이터·설정·백업·사용자까지 (되살릴 수 없음)
```

일반 제거 뒤 다시 설치하면 남은 데이터로 그대로 이어집니다. PostgreSQL DB는 어느 쪽도 지우지 않습니다 — 직접:
`sudo -u postgres psql -c "DROP DATABASE fieldstack" -c "DROP ROLE fieldstack"`.

## WSL에서 쓸 때 (시험용)

- `/etc/wsl.conf`에 `[boot]` `systemd=true`가 있어야 합니다.
- WSL은 열린 터미널·명령이 없으면 잠시 뒤 배포판을 끕니다. 서비스는 배포판이 켜질 때 저절로 시작하지만,
  배포판이 꺼져 있으면 Fieldstack도 꺼져 있습니다. 늘 켜 두는 서버로는 실제 리눅스 서버·VM을 쓰세요.
- 기본 NAT 모드에서 WSL 안 `127.0.0.1`의 포트는 Windows의 `localhost`로만 넘어옵니다(다른 기기에는 안 열림).
