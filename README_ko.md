# Fieldstack

> 개인용 모듈형 생산성 프레임워크

[![English](https://img.shields.io/badge/README-English-red)](README.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![GitHub Org](https://img.shields.io/badge/GitHub-fieldstack--project-181717?logo=github)](https://github.com/fieldstack-project)

---

## 소개

Fieldstack은 개인 생산성과 재무 관리를 위한 오픈소스 기반의 셀프호스팅 모듈형 프레임워크입니다.

**개발 및 유지관리:** [PSquare DIVISION](https://github.com/psquare-division)

### 핵심 가치
- ✅ **완전 무료** - 기능 제한 없음
- ✅ **셀프호스팅** - 내 데이터는 내가 통제
- ✅ **모듈형** - 필요한 것만 설치
- ✅ **오픈소스** - MIT 라이선스
- ✅ **커뮤니티 중심** - 함께 만들어가는 프로젝트

---

## 개발 현황

Fieldstack은 한 사람이 자기 서버에 설치해서 매일 쓰고, 업데이트나 서버 이전 후에도 기록과 첨부파일이 그대로 남도록 **리팩토링 중**입니다.

- 지금 코드에 있는 것: 기본 인증(이메일·비밀번호, TOTP 2단계 인증, 패스키, 싱글 사인온, 초대 링크, 관리자 PIN), 설치 마법사, 모듈 시스템, Docker·리눅스
  설치, 파일 저장소(로컬·NAS·S3 호환), 백업·복원, 앱 안 알림, **가계부(Ledger)**·**구독 관리(Subscription)**·**미디어 기록(Media)** 모듈
- 진행 상황(단계·순서·완료 기준)은 이 README에 적지 않습니다. 저장소 밖의 계획 문서 한 곳(오너 문서 볼트의
  `Current_Plan.md`)에서 관리합니다.

---

## 기술 스택

| 레이어 | 기술 |
| ------ | ---- |
| 프론트엔드 | React 19, Vite, TypeScript (strict) |
| 백엔드 | Node.js, Express 5, tsx |
| 데이터베이스 | PostgreSQL 16 (1순위) · SQLite (`better-sqlite3`) |
| 인증 | JWT, TOTP 2FA, 패스키(WebAuthn), 싱글 사인온(OpenID Connect), bcrypt(`bcryptjs`, 비밀번호·관리자 PIN) |
| 국제화 | i18next · react-i18next (ko / en) |
| 스케줄러 | node-cron (DB 로그 포함 Core Scheduler) |
| 환율 | Frankfurter API (DB 캐시) |
| 모노레포 | pnpm workspaces |
| 테스트 | Vitest |
| UI 컴포넌트 | `@fieldstack/controls` (내부 패키지), Storybook |
| 스타일링 | CSS 커스텀 프로퍼티 (디자인 토큰 시스템) + 화면별 CSS, Tailwind 안 씀 |
| 터널링 | Cloudflare Tunnel (Quick / Named) |

---

## 시작하기

### 하드웨어 사양

| | 최소 | 권장 |
| --- | --- | --- |
| CPU | 1코어 (x86-64) | 2코어 |
| 메모리 | 1GB | 2GB |
| 남은 디스크 | 5GB | 10GB + 첨부파일·백업 크기 |

앱 자체는 가볍습니다. 여유는 운영체제·Docker와, 같은 컴퓨터에서 하는 빌드를 위한 것입니다. 2026-12-29에 잰 값입니다
(Docker Desktop, PostgreSQL 16, 거의 빈 데이터, 한 사람이 1분 동안 화면을 돌아다님):

| | 앱 (SQLite형) | 앱 (PostgreSQL형) | PostgreSQL 컨테이너 |
| --- | --- | --- | --- |
| 메모리, 설치 직후 가만히 (평균) | 38MB | 40MB | 36MB |
| 메모리, 가벼운 사용 (평균 / 최고) | 48 / 51MB | 54 / 70MB | 62 / 66MB |
| CPU, 가만히 / 가벼운 사용 (평균, 100% = 코어 하나) | 0.4% / 3.0% | 0.5% / 3.8% | 1.3% / 3.1% |

- 메모리는 `docker stats` 값입니다(파일 캐시 제외). 앱 프로세스 자체의 메모리(RSS)는 약 95MB입니다. CPU는 데스크톱 PC에서 쟀고, 느린 CPU에서는 비율이 더 높습니다.
- 앱을 256MB·0.5코어, PostgreSQL을 128MB·0.5코어로 제한해도 같은 사용이 문제없이 됐습니다.
- 빌드(의존성 설치 + 빌드)는 스왑 없이 768MB로 제한한 컨테이너에서도 됐고, 2코어로 약 4분 걸렸습니다.
- 디스크: 앱 이미지 413MB, PostgreSQL 이미지 395MB, 새 PostgreSQL DB 49MB. 나머지는 빌드 캐시입니다.
- 첫 표의 최소·권장은 이 값을 보고 정한 판단입니다. 실제 1GB 컴퓨터, arm64(Raspberry Pi), 많은 데이터, 여러 사람의
  동시 사용은 재지 않았습니다.

### Docker로 설치

호스트에는 Docker(Compose v2)만 있으면 됩니다. Node.js·pnpm은 필요 없습니다. 예제는 두 가지입니다. 기본은 PostgreSQL이고,
SQLite는 가볍고 설치가 간편한 다른 선택지입니다(컨테이너 하나, 파일 하나).

| | `compose.postgres.yml` (기본) | `compose.sqlite.yml` (가벼운 간편형) |
| --- | --- | --- |
| 컨테이너 | 앱 + PostgreSQL | 앱 하나 |
| DB | 따로 된 볼륨, DB 포트는 호스트에 공개하지 않음 | 데이터 볼륨 안 파일 하나 (`/data/db/fieldstack.db`) |
| 남겨야 할 볼륨 | `fieldstack-pg_app-data`, `fieldstack-pg_db-data` | `fieldstack-sqlite_data` |

```bash
git clone https://github.com/fieldstack-project/fieldstack.git
cd fieldstack
cp .env.example .env
# PostgreSQL형만: .env의 POSTGRES_PASSWORD에 새 무작위 값을 넣습니다 (SQLite형은 넣을 값이 없음).
openssl rand -hex 32
# (openssl이 없으면) docker run --rm node:22-bookworm-slim node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

docker compose -f compose.postgres.yml up -d --build    # 가벼운 SQLite형: -f compose.sqlite.yml
docker compose -f compose.postgres.yml logs app          # 설치 코드 확인
```

`http://127.0.0.1:3000`을 열고 설치 코드 → "연결 테스트"(DB는 Compose 파일이 정해 둠) → 관리자 → 설치.
끝나면 방금 만든 관리자로 로그인된 메인 화면이 바로 열립니다.

- 기본은 이 컴퓨터(`127.0.0.1`)에만 게시합니다. 다른 기기에서는 같은 컴퓨터의 Tailscale Serve로
  (`tailscale serve --bg 3000`, 그리고 `TRUST_PROXY=on` — 아래 참고). 내부망에서 바로 열려면 Compose 파일의
  `ports` 주석대로 바꾸세요.
- 업데이트·되돌리기·복원은 [Docker에서 업데이트·복원](#docker에서-업데이트복원)을 보세요. 데이터는 볼륨에 남습니다.
  **`down -v`는 볼륨까지 지우니 쓰지 마세요.** Compose 파일의 `name:`도 바꾸지 마세요(볼륨 이름이 바뀜).
- 백업할 것: 볼륨 **그리고** `.env`(DB 비밀번호는 여기에만 있음). 앱 백업은 기본으로 데이터 볼륨 안
  `/data/backups/app`에 생깁니다 — 관리자 → 백업 또는 `docker compose -f <파일> exec app node dist/cli/fieldstack.js backup`으로
  만들고, 호스트 밖으로 복사하거나(`docker compose cp app:/data/backups/app ./backups`) 다른 디스크를 붙여 `FIELDSTACK_BACKUP_DIR`로 정하세요.
- 컨테이너 상태 확인은 `/health/ready`를 봅니다. 설치를 마치기 전에는 unhealthy로 보이는 것이 정상입니다.
- 컨테이너 안에서는 설치 마법사가 DB를 직접 띄우지 않습니다(`FIELDSTACK_DB_AUTO_SETUP=off`).
- PostgreSQL은 16을 지원·검증 버전으로 씁니다(Compose 예제·CI·개발용 DB 모두 `postgres:16-alpine`). 다른 버전은 검증하지 않았습니다.
- SQLite형 주의: 데이터 볼륨 하나에 앱 컨테이너 하나만, 볼륨은 로컬 디스크에(네트워크 공유 폴더 X).
  SQLite와 PostgreSQL 사이에 데이터를 옮기는 도구는 아직 없습니다.
- Cloudflare Tunnel: 이미지에 `cloudflared` 실행 파일이 없어서, 지금은 관리 화면에서 터널을 시작하면 실패합니다.

#### Docker에서 업데이트·복원

```bash
F=compose.postgres.yml                                   # 또는 compose.sqlite.yml
# 업데이트: 백업 → 지금 이미지 남겨 두기 → 새로 빌드
docker compose -f $F exec app node dist/cli/fieldstack.js backup
docker tag fieldstack:local fieldstack:before-update
git pull && docker compose -f $F up -d --build

# 이 설치에 백업 복원 (지금 상태를 먼저 자동으로 백업함)
docker compose -f $F exec app node dist/cli/fieldstack.js backup --list
docker compose -f $F stop app
docker compose -f $F run --rm app node dist/cli/fieldstack.js restore /data/backups/app/<파일> --dry-run
docker compose -f $F run --rm app node dist/cli/fieldstack.js restore /data/backups/app/<파일> --yes
docker compose -f $F up -d
```

- **예전 버전으로 되돌리기:** 앱을 멈추고, 위 방법으로 업데이트 전에 만든 백업을 복원한 뒤, 예전 이미지로 켭니다:
  `FIELDSTACK_IMAGE=fieldstack:before-update docker compose -f $F up -d --no-build`. `restore` 명령도 예전 이미지로 하세요
  (앞에 같은 `FIELDSTACK_IMAGE=…`). 복원하지 않으면 예전 프로그램이 새 버전이 바꾼 DB를 쓰게 됩니다.
- **새 컴퓨터:** `.env`를 준비하고 설치 화면은 진행하지 않은 채, 처음 켜기 전에 백업 폴더를 붙여 복원합니다:
  `docker compose -f $F run --rm -v "$PWD/backups:/restore:ro" app node dist/cli/fieldstack.js restore /restore/<파일> --dry-run`
  → 같은 명령에 `--yes` → `up -d`.

### 리눅스 직접 설치 (Ubuntu·Debian, systemd)

Docker 없이 서버에 설치합니다. 전용 사용자 `fieldstack`으로 돌고, 부팅하면 저절로 켜지며, 로그는 journald에 남습니다.
기본은 서버 안(`127.0.0.1:3000`)에서만 열립니다. 자세한 내용(PostgreSQL, 업데이트·되돌리기, 복원, 제거)은
[`deploy/linux/README.md`](deploy/linux/README.md)에 있습니다.

```bash
# 필요: Node.js 22 이상(Ubuntu 기본 nodejs는 18이라 안 됨 — NodeSource 22.x 또는 공식 tarball), git, build-essential, python3
sudo corepack enable                               # pnpm
git clone https://github.com/fieldstack-project/fieldstack.git && cd fieldstack
./deploy/linux/build-release.sh                    # → releases/fieldstack-<id>.tar.gz (일반 사용자로)
sudo ./deploy/linux/install.sh install releases/fieldstack-<id>.tar.gz
sudo journalctl -u fieldstack | grep '설치 코드' | tail -n 1
```

| 위치 | 내용 |
| --- | --- |
| `/opt/fieldstack/releases/<id>`, `current` | 프로그램 (root 소유, 읽기 전용) |
| `/var/lib/fieldstack` | 데이터 (`FIELDSTACK_DATA_DIR`) |
| `/etc/fieldstack/fieldstack.env` | 설정·비밀값 (DB 주소) — 데이터와 함께 백업 |
| `/var/backups/fieldstack` | 업데이트·되돌리기 직전 데이터 폴더 백업 |

- 업데이트: `git pull` → `build-release.sh` → `install.sh install <새 묶음>` (멈춤 → 데이터 폴더 백업 → 바꾸기 → 시작 확인).
  되돌리기: `sudo ./deploy/linux/install.sh rollback`. 이 업데이트 백업에는 PostgreSQL DB가 없으니 업데이트 전에 앱 백업(관리자 → 백업 또는
  `sudo fieldstack backup` — PostgreSQL 데이터 포함)을 만드세요.
- 상태·로그: `systemctl status fieldstack`, `journalctl -u fieldstack -f`.
- 확인한 환경: Ubuntu 24.04·Debian 12(systemd 컨테이너, Node 22.24.0 NodeSource 패키지, SQLite), Ubuntu 24.04(WSL2, SQLite·PostgreSQL 16.16).
  실제 서버·VM, 실제 전원 재부팅, Debian 13, arm64는 미검증.

### Proxmox VE에 설치 (VM · 비특권 LXC) — 실기 미검증

> ⚠ 안내와 도우미는 **실제 Proxmox VE에서 돌려 보지 않았습니다.** 명령 이름은 Proxmox VE 9.3.1 공식 문서와 대조했고,
> 도우미는 가짜 명령으로만 시험했습니다. 확인한 것과 못 한 것은 [`deploy/proxmox/README.md`](deploy/proxmox/README.md)에 있습니다.

- **비특권 LXC**(가장 가벼움): 컨테이너 안에서 위의 리눅스 직접 설치(systemd). `features: nesting=1`이 필요하고,
  서비스 보호 설정이 막힐 때 쓸 systemd 덮어쓰기 파일이 있습니다.
- **VM**: VM 안에서 리눅스 직접 설치 또는 Docker Compose 중 하나.
- `deploy/proxmox/fieldstack-pve.sh lxc|vm`은 Proxmox 호스트에서 게스트만 만듭니다. 기본은 미리보기이고 `--yes` 없이는 아무것도
  바꾸지 않으며, 게스트 ID·그 ID의 디스크·비어 있지 않은 데이터 폴더가 이미 있으면 멈춥니다.
- Fieldstack은 게스트 안에서도 `127.0.0.1`에서만 듣습니다. Tailscale은 같은 게스트에 둡니다(`tailscale serve --bg 3000`).
- 백업: `/var/lib/fieldstack`, `/etc/fieldstack/fieldstack.env`(PostgreSQL이면 `pg_dump`도). Proxmox 백업(vzdump)은 이것들이
  게스트 디스크 안에 있을 때만 담습니다 — 바인드 마운트는 담지 않습니다.

### Railway에 배포 — 실제 배포 미검증

> ⚠ 실제 Railway에 배포해 보지 않았습니다. Railway 공식 문서(2026-12-23)와 대조하고 로컬 Docker로 조건만 흉내 냈습니다.
> 순서와 확인 못 한 것은 [`deploy/railway/README.md`](deploy/railway/README.md)에 있습니다.

- 루트 `Dockerfile`로 빌드, 시작 명령은 비워 둠, `PORT`는 Railway가 넣는 값을 그대로 씀.
- 상태 검사 경로는 `/health`(`/health/ready`는 설치 전 503이라 첫 배포가 실패함).
- 앱 서비스에 볼륨 하나를 `/data`에 붙이고 `RAILWAY_RUN_UID=0`(Railway 볼륨은 root 소유),
  DB는 `DB_PROVIDER=sqlite` 또는 Railway PostgreSQL(`DATABASE_URL=${{Postgres.DATABASE_URL}}`). 인스턴스는 하나.
- 공개 도메인을 만들지 않고 `railway ssh` 포트 넘기기 + 설치 코드로 첫 설치. `TRUST_PROXY`는 `off`.
- 볼륨 없이 재배포하면 설치 상태·설정·SQLite·영수증이 사라집니다.

### 로컬 개발 환경

```bash
# Node.js 22 이상, pnpm 11 필요 (package.json에 버전 고정 — `corepack enable`로 맞출 수 있음)
git clone https://github.com/fieldstack-project/fieldstack.git
cd fieldstack
pnpm install

# 개발용 PostgreSQL 실행 (Docker 필요, 127.0.0.1:5432에만 — 운영용 아님)
docker compose up -d

# 개발 서버 실행 (web + api 병렬)
pnpm dev              # web + api 병렬 (설치 마법사 포함) — 리눅스·macOS·WSL
# Windows에서는 `pnpm dev`가 web만 켭니다: 터미널 두 개에서 `pnpm dev:api`와 `pnpm dev:web`
# → Web:  http://127.0.0.1:5173
# → API:  http://127.0.0.1:3000

# Storybook (UI 컴포넌트 확인)
pnpm storybook        # http://localhost:6007

# 빌드·검사 (CI와 같은 명령)
pnpm build            # core → controls → web → api(+모듈) → 웹 빌드를 apps/api/public에 복사
pnpm typecheck        # 빌드 뒤에 실행 (패키지를 dist/에서 찾음)
pnpm test
```

미리 만들어진 개발용 계정은 없습니다. 첫 관리자 계정은 설치 마법사에서 만듭니다.

### 버전과 채널

[SemVer](https://semver.org/lang/ko/)(`MAJOR.MINOR.PATCH`)를 따르고 `0.1.0`에서 시작합니다. 정식 공개가 `1.0.0`입니다.

| 채널 | 모양 | Docker 태그 (계획 — 아직 공개 이미지 없음) |
| --- | --- | --- |
| 안정 | `0.3.0` | `0.3.0`, `stable`(= `latest`) |
| 베타 | `0.3.0-beta.1` | `0.3.0-beta.1`, `beta` |
| 알파 | `0.3.0-alpha.1` | `0.3.0-alpha.1`, `alpha` |

- 순서는 `alpha` < `beta` < `rc` < 꼬리표 없음입니다. 베타가 끝나면 꼬리표만 뗍니다. `0.3.0-rc.1`은 출시 직전에 필요할 때만 씁니다.
- 버전의 원본은 루트 `package.json`입니다. `pnpm version:set 0.2.0`으로 바꾸면 모든 패키지에 옮겨집니다(손으로 고치지 마세요 — 서로 다르면 `pnpm test`가 실패합니다).
- 기본 모듈은 `module.json`에 각자 버전이 있고, 그 모듈이 바뀔 때만 올립니다.
- 지금 버전은 관리자 → **상태**, 서버 로그 첫 줄, `GET /health`, `pnpm fieldstack --version`에서 봅니다. 백업에도 기록됩니다.
- 모듈을 만들 때: `>=0.3.0` 같은 범위에는 베타가 들지 않습니다. 베타도 지원하려면 `>=0.3.0-beta.1`로 적습니다. 이것은 `0.3.0`의 베타만 뜻하므로 다음 베타는 `|| >=0.4.0-beta.1`처럼 더 적습니다. (Fieldstack은 아직 `engines.fieldstack`을 읽지 않습니다.)

### 설치 (첫 실행)

- 서버를 켜면 콘솔(로그)의 설치 안내 상자에 **설치 코드**가 나옵니다. 설치 화면 첫 단계에서 이 코드를 넣어야
  관리자를 만들 수 있습니다(서버 주인 확인). 콘솔을 보기 어려운 환경이면 `FIELDSTACK_SETUP_CODE`(8글자 이상)로
  미리 정할 수 있습니다.
- 설치 단계: DB 연결 → 기존 데이터 확인 → 스키마 → 관리자 → 설정 저장 → 설치 상태 저장 → 앱 시작.
  중간에 끊기면 같은 화면에서 다시 시도하면 됩니다(끝난 단계는 건너뛰거나 안전하게 다시 함).
- 설치가 끝나면 **서버를 다시 켜지 않고** 같은 주소에서 방금 만든 관리자로 로그인된 메인 화면이 바로 열립니다. 설치를 진행한
  그 브라우저만 로그인됩니다. 도중에 새로 고치거나 연결이 끊겼으면 로그인 화면에서 로그인하면 됩니다.
- 로그인 키(JWT)는 처음 켤 때 `<데이터 폴더>/jwt.key`에 자동으로 만듭니다. 따로 정하지 않아도 됩니다.
- 설치 표시(`installed.lock`)가 없는데 예전 데이터(설정 파일의 설치 기록, 계정이 있는 DB, 예전 위치 파일)가 있으면
  새 관리자를 만들지 않고 복구 안내를 보여 줍니다. 설치된 서버가 DB에 닿지 않으면 설치 화면 대신 DB 오류 안내를
  보여 주고, DB가 돌아오면 저절로 이어집니다.
- SQLite: 설치 표시는 있는데 DB 파일이 없거나 계정이 없는 빈 DB면 빈 DB로 시작하지 않고 `SQLITE_DATA_MISSING` 안내를
  보여 줍니다(새 관리자 등록도 막힘). 백업에서 파일을 되돌리면 재시작 없이 로그인 화면으로 갑니다.
- 상태 확인: `GET /health`(살아 있으면 항상 200, `status`가 `ok`/`degraded`, `mode`·`installed`·`ready`·`db`로 자세히),
  `GET /health/ready`(로그인할 수 있고 DB가 정상일 때만 200, 아니면 503), `GET /setup/status`(화면 선택용).

### 관리자 PIN · 시도 제한 · 초기화

- **관리자 PIN**: 숫자 4~6자리(길수록 안전). 새로 정할 때 같은 숫자 반복(1111)이나 1씩 오르내리는 숫자(1234, 98765)는 쓸 수 없습니다(9→0으로 넘어가는 9012 등은 됨). 설치 화면에서 정하고, 관리자 → 보안 설정에서 바꿀 수 있습니다.
  이미 정해 둔 PIN은 그대로 씁니다(bcrypt 해시로 저장. 예전 설치 화면이 받던 12자리까지의 PIN도 확인은 됩니다).
- **시도 제한**(로그인, TOTP 코드, 관리자 PIN — `/auth/pin/verify`·`/auth/password/recovery/issue` 포함):
  같은 IP나 같은 대상(계정·관리자 PIN)으로 연속 5번 틀리면 1분 잠깁니다. 맞히기 전에 또 틀리면 5분 → 15분 → 1시간으로
  잠금이 길어집니다. 맞히면 처음으로 돌아가고, 24시간 동안 틀린 적이 없어도 처음으로 돌아갑니다. 잠긴 동안에는 맞는 값도
  받지 않습니다(HTTP 429, 남은 대기 시간만 알려 줌). 잠금은 DB에 남아서 서버를 다시 켜도 풀리지 않습니다.
  실패는 로그에 남기지만 PIN·비밀번호 값은 찍지 않습니다.
- **모듈 관리**: 모듈 다시 읽기·설치(`/core/modules/reload`, `/core/modules/:name/install`)는 관리자만 할 수 있습니다.
  자기 모듈 켜기/끄기는 로그인만 하면 됩니다.
- **완전 초기화**는 Fieldstack이 DB에 만든 표를 모두 지웁니다(계정·설정·가계부·구독 등 모듈 데이터). 그리고 설치 화면으로
  돌아갑니다. 데이터 폴더의 파일(올린 영수증 등)은 지우지 않습니다. **부분 초기화**는 공유 링크와 그 열람 기록만 비웁니다.

### 로그인 방법 · 새 계정

모두 관리자 → 보안에서 정하고, 비밀번호 로그인 말고는 기본으로 꺼져 있습니다.

- **패스키**: 이메일 없이 로그인. `https://`나 `localhost`에서만 됩니다(Tailscale Serve나 HTTPS 프록시를 쓰세요).
- **싱글 사인온(OpenID Connect)**: 시험용 공급자로만 확인했습니다. 실제 Google·Authentik·Keycloak은 미검증.
- **새 계정**: 회원가입 켜기·끄기, 또는 관리자가 만든 초대 링크(늘 일반 사용자).
- **2단계 인증 요구**: TOTP나 패스키. 관리자가 쓸 수 있는 마지막 로그인 방법은 끌 수 없습니다.
- 관리자 PIN은 중요한 동작(복원·완전 초기화·보안 설정 등)에만 묻고, 맞히면 5분 동안 다시 묻지 않습니다.

### 관리 상태 화면

관리자 → **상태**(관리자만)에서 한 화면으로 봅니다: 버전, 실행 모드, 실행 사용자(root인지), 듣는 주소·포트, 컨테이너/직접
실행, 프록시 신뢰 설정, 데이터 폴더(쓸 수 있는지·디스크 남은 공간·크기), DB(종류·연결·모듈별 마이그레이션),
최근 백업(마지막 성공·실패, 예약, 보관, 폴더), 모듈(켜짐·꺼짐·실패와 이유), 터널·공유 상태, 설정값의
출처. 비밀값(DB 비밀번호, JWT 키, API 키, 터널 토큰, 설치 코드)은 어디에도 보이지 않고 "설정됨/없음"만 나옵니다.

- **외부 API**: 서버가 부르는 외부 API(키 없는 Frankfurter 환율·Wikidata, 키를 넣어야 켜지는 TMDB·MyAnimeList)마다 요청 수, 하루·한 달 한도(선택), 멈추기
  스위치가 있습니다. 한도를 넘으면 그 연동만 멈추고(HTTP 429) 저장해 둔 값은 계속 씁니다. 키가 필요한 연동의 API 키는
  암호화해 저장하고 다시 보여 주지 않습니다(끝 몇 글자만). 암호화 키는 `ENCRYPTION_KEY`, 없으면
  `<데이터 폴더>/secret.key`입니다 — 데이터 폴더와 같이 백업하세요. 없으면 저장한 키를 읽지 못해 다시 넣어야 합니다.
  환율 직접 새로고침(`/core/exchange-rates/refresh`)은 관리자만 할 수 있습니다.
- DB가 꺼져 있으면 관리자 확인을 할 수 없어 공개 상태(`/health`)만 보여 줍니다.

### 파일 저장소 (로컬 · NAS · S3 호환)

관리자 → **저장소**(관리자만)에서 가계부 영수증 같은 첨부파일을 어디에 둘지 정합니다.

- 종류: **로컬**(`<데이터 폴더>/uploads`, 기본값, 지울 수 없음), **NAS**(OS에서 이미 마운트한 폴더 — SMB·NFS.
  Fieldstack은 폴더를 만들지 않고, 처음 시험할 때 표시 파일 `.fieldstack-storage.json`을 남겨 마운트가 풀린 빈 폴더에는
  쓰지 않음), **S3 호환**(엔드포인트·버킷·지역·경로 스타일·접두어 — MinIO·RustFS·R2·B2 등). 추가한 S3에만 접속합니다.
- 기본 저장소 하나 + 모듈·파일 종류별(예: `ledger:receipt`) 덮어쓰기. 가장 좁은 규칙이 이기고 새 파일에만 적용됩니다.
  파일마다 어느 저장소에 있는지 기억하므로 바꾸기 전 파일은 원래 저장소에서 그대로 열립니다. 예전 버전이 저장한 영수증은
  로컬로 봅니다.
- 저장소에 연결하지 못하면 그 저장소가 필요한 작업만 실패합니다(HTTP 503, "다시 시도"). 앱의 나머지는 그대로이고, 상태
  화면에 그 저장소의 이유가 나옵니다. 로컬·NAS는 상태 화면을 열 때 바로 확인하고, S3는 마지막 결과를 보여 줍니다.
- **파일 옮기기**: 미리보기 → 복사 → 검증(SHA-256·크기) → 전환. 전환 전에 실패하면 아무것도 바뀌지 않고 파일은 원래
  저장소에서 열리며, 다시 실행해도 중복이 생기지 않습니다. 원본은 "원본 지우기"를 따로 누를 때까지 남습니다(지우기 전에
  양쪽을 다시 확인).
- S3 키는 API 키와 같은 키(`ENCRYPTION_KEY` 또는 `<데이터 폴더>/secret.key`)로 암호화하고 다시 보여 주지 않습니다
  (접근 키 ID 끝 4자리만). `secret.key`는 데이터 폴더와 같이 백업하세요.

### 백업 · 복원

관리자 → **백업**(관리자만) 또는 명령줄(`pnpm fieldstack …`, 빌드본은 `node dist/cli/fieldstack.js …`).

- **백업 하나에 들어가는 것** (`fieldstack-backup-<시각>-<id>.tar.gz` 파일 하나): DB 전체(SQLite는 실행 중에도 일관된 사본,
  PostgreSQL은 읽기 전용 트랜잭션 하나로 앱이 직접 읽음 — `pg_dump` 필요 없음), **모든 저장소(로컬·NAS·S3)의 첨부 파일 내용**과
  SHA-256, 저장소 표, DB 비밀번호를 지운 설정 파일 사본, 확인용 목록(manifest: 앱·모듈 버전, DB 종류, 마이그레이션, 행 수, 파일 목록·해시).
- **키는 기본으로 넣지 않습니다.** 키 파일 `secret.key`(저장한 S3·API 키를 푸는 키)와 `jwt.key`(로그인 키)는 설정에서 켤 때만 넣고,
  환경변수로 정한 키·DB 비밀번호·터널 토큰은 절대 넣지 않습니다 — 따로 안전한 곳에 보관하세요. 백업에는 지문만 남겨 복원 때 키가 같은지 확인합니다.
  예전 `secret.key`가 없어도 모두 복원되고, 저장한 S3·API 키만 다시 넣으면 됩니다. 예전 `jwt.key`가 없으면 다시 로그인하면 됩니다.
- **예약·보관**: 기본 매일 03:30(cron·시간대 변경 가능), 최근 7개, 30일 넘은 것은 지움. 성공한 백업만 세고 가장 새 정상 백업은
  언제나 남깁니다. 실패한 백업(디스크 가득, 폴더에 쓸 수 없음, 저장소에 닿지 않음)은 반쪽 파일을 남기지 않고 아무것도 지우지 않습니다.
  시도마다 이유와 함께 기록되고, 상태 화면에 마지막 성공·실패가 나옵니다.
- **폴더**: `FIELDSTACK_BACKUP_DIR`(절대 경로, 설정 파일 `backup.dir`), 기본 `<데이터 폴더>/backups/app`. 다른 디스크에 두거나
  파일을 다른 곳에 복사해 두세요 — 같은 디스크면 디스크가 고장 날 때 함께 잃습니다.
- **복원은 언제나 미리보기 먼저**이고 확인하기 전에는 아무것도 바꾸지 않습니다: 해시, 버전(백업보다 오래된 프로그램이면 거절),
  DB 종류(SQLite↔PostgreSQL은 지원 안 함), 저장소마다 닿는지, 내용이 다른 파일을 덮어쓰게 되는지(거절), 남은 공간, 키가 같은지.
  새 환경에 NAS 경로·S3 서버가 없으면 `auto`(기본)는 그 첨부를 로컬 저장소에 되살리고 기록을 로컬로 바꾸며, `original`은 거절,
  `local`은 모두 로컬로 되살립니다.
- 기존 데이터를 바꾸기 전에 지금 상태를 자동으로 백업합니다. DB를 바꾸기 전에 실패하면 DB는 그대로이고 그때까지 쓴 첨부는 지웁니다.
  관리자 화면에서 복원하면 앱이 잠깐 멈췄다가 다시 시작하고, 다시 로그인하면 됩니다.

```bash
pnpm fieldstack backup              # 백업 만들기 (서버가 돌아도 됨), --list는 목록
pnpm fieldstack verify <파일>       # 백업 파일의 모든 해시 확인
pnpm fieldstack restore <파일> --dry-run                 # 미리보기만
pnpm fieldstack restore <파일> --yes [--attachments auto|original|local]   # 서버를 멈춘 뒤
```

새 컴퓨터로 옮길 때: 같거나 더 새 버전을 설치하고 데이터 폴더(PostgreSQL이면 `DATABASE_URL`도)를 정한 뒤, 보관해 둔 `secret.key`가 있으면
복사하고, 처음 시작하기 전에 `restore --dry-run` → `restore --yes`.

### 데이터 위치

앱이 저장하는 것은 모두 프로그램 폴더와 분리된 **데이터 폴더** 한 곳 아래에 있습니다.
프로그램 폴더를 지우고 다시 배치해도 데이터는 남습니다.

- 위치: 환경변수 `FIELDSTACK_DATA_DIR`. 기본값은 사용자 홈의 `.fieldstack`
  (`~/.fieldstack`, Windows는 `%USERPROFILE%\.fieldstack`). 절대 경로를 쓰세요.
- 내용: `installed.lock`(설치 상태), `fieldstack.config.json`(설정 — DB 비밀번호가 들어갈 수 있어 소유자만 읽게 씀),
  `setup-state.json`(설치 도중에만 — 끝나면 지움), `db/fieldstack.db`(SQLite를 쓸 때),
  `uploads/`(가계부 영수증 등), `modules/<이름>/`(모듈 데이터), `tunnel.config.json`(터널 설정을 저장했을 때만),
  `jwt.key`(로그인 키), `secret.key`(API 키나 S3 키를 저장했을 때만 — 위 참고).
- 서버는 시작할 때 데이터 폴더에 쓸 수 있는지 먼저 확인합니다. 못 쓰면(소유자가 다름, 읽기 전용, 디스크 가득) 앱도 설치
  마법사도 열지 않고, 로그와 화면에 이유와 할 일을 보여 줍니다(`DATA_DIR_NOT_WRITABLE`). 고치면 저절로 다시 확인합니다.
- 예전 버전은 `installed.lock`·`fieldstack.config.json`을 저장소 루트에, 영수증을 `apps/api/data/ledger/receipts`에
  두었습니다. 데이터 폴더에 파일이 없고 예전 위치에 있으면 그 자리에서 그대로 읽고(옮기거나 덮어쓰거나 지우지 않음)
  시작할 때 경고를 보여 줍니다. 예전 파일을 지우지 말고 아래 "예전 버전에서 업데이트할 때"대로 옮기세요.

### 예전 버전에서 업데이트할 때

예전 버전(데이터를 프로그램 폴더 안에 두던 때)에서 받은 설치는 이전 도구로 데이터 폴더에 옮깁니다.
옮기는 것: 저장소 루트의 `installed.lock`·`fieldstack.config.json`, `apps/api`의 `tunnel.config.json`·
`data/ledger/receipts/`·`data/database.db`(SQLite), 그리고 DB에 적힌 영수증 위치.

```bash
# 1) 서버를 멈춥니다 (예전 버전 포함). PostgreSQL을 쓰면 DB는 켜 둡니다.
# 2) 미리보기 — 무엇을 어디로 옮기는지, 충돌, 크기만 보여 주고 아무것도 바꾸지 않습니다
pnpm fieldstack migrate-data --dry-run
# 3) 실제로 옮기기 — 백업 → 복사 → 확인(해시·개수) → 전환
pnpm fieldstack migrate-data
# 4) 서버를 다시 켜고 로그인·거래·영수증을 확인합니다
```

- 데이터 폴더는 `FIELDSTACK_DATA_DIR`(없으면 `~/.fieldstack`)입니다. 서버를 띄울 때와 같은 값으로 실행하세요.
  예전 설치가 다른 폴더에 있으면 `--from <예전 프로그램 폴더>`.
- **원본은 지우거나 바꾸지 않습니다.** 예전 SQLite는 사본만 고칩니다. 새 위치에 같은 이름의 다른 파일이 있으면
  덮어쓰지 않고 멈춥니다. 다시 실행해도 이미 옮긴 것은 건너뜁니다.
- 중간에 실패하면 이번에 만든 파일을 지우고 DB의 영수증 위치를 되돌려 **전환 전 상태**로 남깁니다. 원인을 고치고 다시 실행하세요.
- 끝나면 데이터 폴더에 `legacy-migration.json`(이전 기록)과 `backups/migrate-data-<시각>/`(계획·바꾼 DB 값·
  SQLite 원본 사본)이 남고, 앱은 더는 예전 위치를 읽지 않습니다. 잘 쓰이는 것을 확인한 뒤 예전 파일을 직접 지우면 됩니다.
- 빌드본에서는 `cd apps/api && node dist/cli/fieldstack.js migrate-data ...`도 같습니다.
- **리눅스 직접 설치**: `sudo systemctl stop fieldstack` 뒤 `sudo fieldstack migrate-data --dry-run --from <예전 폴더>`
  (서비스와 같은 사용자·데이터 폴더로 실행 — 그 사용자가 예전 폴더를 읽을 수 있어야 함, [`deploy/linux/README.md`](deploy/linux/README.md)).
- **Docker로 옮길 때**: 앱을 멈추고, 예전 프로그램 폴더를 읽기 전용으로 붙여서 같은 데이터 볼륨에 대해 실행합니다.
  ```bash
  docker compose -f compose.sqlite.yml stop app
  docker compose -f compose.sqlite.yml run --rm --no-deps -v /예전/프로그램/폴더:/legacy:ro app \
    node dist/cli/fieldstack.js migrate-data --from /legacy --dry-run   # 확인 후 --dry-run 빼고 다시
  docker compose -f compose.sqlite.yml up -d
  ```
  PostgreSQL형은 `compose.postgres.yml`로 같게 하되 DB 컨테이너가 켜져 있어야 합니다(`--no-deps` 빼기).
  예전 PostgreSQL의 데이터를 Compose의 DB로 옮기는 것은 이 도구가 하지 않습니다 — `pg_dump`/`pg_restore`로 먼저
  옮기거나, 예전 DB를 계속 쓰려면 `DATABASE_URL`을 그 DB로 정하세요. SQLite↔PostgreSQL 사이는 옮기지 못합니다.
  컨테이너는 `node`(uid 1000) 사용자로 돌므로 붙인 폴더의 파일을 그 사용자가 읽을 수 있어야 합니다.

### 설정

우선순위: **환경변수 > 설정 파일(`<데이터 폴더>/fieldstack.config.json`) > 기본값**.
시작 로그에 값마다 어디서 왔는지 나오고, 관리자는 `GET /admin/settings/sources`로도 볼 수 있습니다(비밀값은 가림).

| 설정 | 환경변수 | 설정 파일 키 | 기본값 |
| --- | --- | --- | --- |
| 데이터 폴더 | `FIELDSTACK_DATA_DIR` | — | `~/.fieldstack` |
| 듣는 주소 | `FIELDSTACK_HOST` | `server.host` | `127.0.0.1` |
| 포트 | `PORT` | `server.port` | `3000` |
| DB | `DB_PROVIDER`, `DATABASE_URL`, `SQLITE_PATH` | `db.provider`, `db.url`, `db.sqlitePath` | `postgres` (설치 마법사가 고른 값을 저장) |
| 시간대 (로그 시각, 시간대를 정하지 않은 예약 작업) | `TZ` | — | 이 컴퓨터의 시간대 (Docker는 UTC) |
| 서버 기본 언어 (브라우저 언어가 지원 언어와 맞지 않을 때) | `DEFAULT_LANGUAGE` (`ko`, `en`) | — | `en` |
| 로그 수준 | `LOG_LEVEL` (`error`, `warn`, `info`, `debug`) | — | `info` |
| 밖에서 여는 주소 (공유 링크·초대 링크·패스키) | `APP_URL` | — | 없음 |
| API를 부르게 허용할 오리진(CORS). 보안 탭의 패스키 오리진이 비었을 때도 씀 | `ALLOWED_ORIGINS` | — | 없음 (같은 주소만) |
| http를 https로 돌려보내고 HSTS 붙이기 (`TRUST_PROXY` 필요) | `FORCE_HTTPS` | — | `off` |
| 프록시 믿기 | `TRUST_PROXY` | `server.trustProxy` | `off` |
| 로그인이 이어지는 시간 (마지막으로 쓴 때부터) | `SESSION_DURATION` (`30m`, `24h`, `7d`) | — | `24h` |
| "로그인 상태 유지"를 켰을 때 | `SESSION_DURATION_REMEMBER` | — | `30d` |
| 저장한 S3·API 키를 암호화하는 키 | `ENCRYPTION_KEY` | — | `<데이터 폴더>/secret.key`에 자동 생성 |
| 로그인 키 (정하지 않아도 됨) | `JWT_SECRET`, `JWT_REFRESH_SECRET` | — | `<데이터 폴더>/jwt.key`에 자동 생성 |
| 설치 마법사의 DB 자동 준비 | `FIELDSTACK_DB_AUTO_SETUP` | — | `on` (Docker 이미지·리눅스 직접 설치는 `off`) |
| 백업 폴더 | `FIELDSTACK_BACKUP_DIR` | `backup.dir` | `<데이터 폴더>/backups/app` |

[`.env.example`](.env.example)에 항목마다 짧은 설명이 있습니다. Docker Compose는 `.env`를 저절로 읽고, 서버를 직접 실행할 때는
`node --env-file=.env apps/api/dist/index.js`로 넘깁니다. 앱은 `.env`를 고치지 않습니다.

예전 이름도 계속 읽습니다: `PUBLIC_URL`(지금 `APP_URL`), `FIELDSTACK_TRUST_PROXY`(지금 `TRUST_PROXY`),
`FIELDSTACK_SECRET_KEY`(지금 `ENCRYPTION_KEY`). 둘 다 있으면 새 이름이 먼저이고, 예전 이름을 쓰면 시작 로그에 안내가 나옵니다.

SQLite 상대 경로는 데이터 폴더 기준입니다. `DB_PROVIDER`(PostgreSQL이면 `DATABASE_URL`도)를 환경변수로 주면 설치 마법사는
그 DB를 쓰고, 주소는 비밀번호를 가려서 보여 주며, 설정 파일에 주소를 쓰지 않습니다.

### 알림함 · 개인 설정 · 휴대폰 홈 화면

- **알림함** (사이드바 🔔, 휴대폰은 위쪽 종): 앱 안에만 남습니다(휴대폰 푸시·이메일 없음). 개인 알림(3일 안 구독
  결제 예정, CSV 가져오기 결과)과 관리자 알림(백업 실패와 할 일)은 탭이 나뉘고, 일반 사용자에게는 관리자 알림이 보이지
  않습니다. 알림마다 설정 → 알림에서 켜고 끌 수 있습니다. 읽음 표시, 하나 지우기, 읽은 것 모두 지우기.
- **개인 설정** (⚙ 설정): 언어·시간대(기본은 이 기기)·표시 통화·테마·로그인 후 첫 화면·모듈 순서(사이드바와 홈)를 계정에 저장해 다른 기기에서도
  같습니다. 시각(만든 시각·백업·알림)은 이 시간대로 보이고, 거래일·결제일 같은 날짜는 바뀌지 않습니다. 가계부 거래는
  원래 통화로 저장되고, 합계는 표시 통화로 환산합니다 (아래).
- **홈 화면에 추가 (PWA):** 브라우저 메뉴에서 앱처럼 설치할 수 있습니다. 서비스 워커는 앱 껍데기(빌드한 HTML·JS·CSS·아이콘)만
  저장하고, 로그인 응답·API 응답·영수증·가계부 데이터는 저장하지 않습니다. 연결이 없으면 빈 화면만 보입니다. 로그아웃하면
  세션과 그 밖의 캐시를 지웁니다. 새 버전을 올리면 "새 버전이 있습니다" 띠가 나오고, 새로 고침(또는 탭을 모두 닫았다 열기)하면 바뀝니다.
  브라우저는 `https://` 또는 `http://127.0.0.1`에서만 허용하므로 휴대폰은 Tailscale(`tailscale serve`)이나 다른 HTTPS 프록시로
  접속하세요. `http://<LAN IP>`로도 쓸 수는 있지만 설치는 안 됩니다.

### 구독 결제와 가계부 · 통화

- **예정과 실제 지출은 따로입니다.** 결제일이 되어도 가계부에 지출이 생기지 않습니다. 구독 화면의 "결제 확인 필요"나
  **결제 캘린더**에서 "결제됨"을 누르거나(새 지출 한 건 / 이미 있는 거래에 연결 / 기록 안 함), 가계부 CSV 가져오기에서
  구독 결제와 맞춘 줄만 실제 지출이 됩니다. "이번엔 결제 안 됨"(건너뜀)과 확인 취소도 됩니다.
- **같은 결제는 한 번만:** 같은 구독·같은 예정일은 한 건입니다. 두 번 누르기, 같은 CSV 다시 넣기, 이벤트 재전송이 있어도
  늘지 않습니다. 금액·날짜가 같은 별개 거래는 CSV 미리보기에서 "비슷한 거래" 후보로만 보이고 자동으로 합치지 않습니다
  (내용까지 같거나 구독 이름이 맞을 때만 연결이 기본값, 줄마다 바꿀 수 있음).
- **통화:** 거래·구독은 원래 통화를 가집니다 (예전 거래는 업데이트할 때 그 사용자의 표시 통화로 채움). 가계부 합계는 거래일의
  ECB 환율(Frankfurter, 관리 → 연동)로, 구독 월 합계는 최신 환율로 표시 통화에 환산하고 쓴 환율과 기준일을 함께 보여 줍니다.
  환율을 받지 못한 금액은 합계에 넣지 않고 따로 보입니다. 예산 한도는 환산하지 않습니다 (표시 통화 기준).
- **시간대:** 구독마다 결제 시간대를 정할 수 있고(없으면 개인 설정 시간대), 결제 예정 알림과 "확인 필요"의 "오늘"은 그 시간대
  기준입니다.

### 미디어 기록 (애니메이션 시리즈·영화)

- 작품에 한국어·일본어·영어 제목과 별칭(띄어쓰기·대소문자·가타카나/히라가나 무시하고 검색), 시즌·파트·OVA/OAD·극장판
  항목이 있습니다. 항목마다 상태: 볼 예정·보는 중·완료·보류·후속작 대기.
- **다시 봐도 기록이 남습니다:** 볼 때마다 회차(1회차, 2회차 …)가 따로 생기고 날짜·마지막 화를 따로 가집니다. 모르는 날짜는
  빈칸으로 둡니다. "+1화"는 한 번에 다음 화를 기록하고 되돌릴 수 있습니다(여러 번).
- 후기(본문·메모), 직접 고치는 분류(기본 TOP Pick / Middle Pick / HOT), 태그, 시청과 따로인 소장 목록(종이책·전자책·굿즈,
  수량), 링크(OTT·버전·원작·위키).
- 포스터와 도서 표지는 파일 저장소를 거칩니다(관리 → 저장소, 종류 `media:poster`).
- **원작 도서**(만화·소설): 총 권수와 보유 권수, 종이책·전자책. 작품에 붙이거나 따로 둘 수 있습니다.
- **노션 가져오기**(`#media/import`): 노션의 "Markdown & CSV" 내보내기 ZIP을 읽습니다(HTML은 거절). 신규·중복 후보·충돌·미해석을
  미리 보고 고른 것만 가져옵니다. 같은 파일을 다시 넣어도 늘지 않고, 앱에서 고친 후기는 덮어쓰지 않습니다. 원문에 없는
  날짜·수량은 빈칸으로 둡니다.
- **작품 정보 찾기**(선택): "찾기"를 누르거나 작품 추가 창에 검색어를 적을 때만 서버가 TMDB·MyAnimeList·Wikidata에 묻고(적어 둔 별칭은
  보내지 않음), 무엇을 연결할지는 직접 고릅니다.
  TMDB·MyAnimeList는 자기 API 키가 필요하고(관리 → 연동), 키가 없어도 기록 기능은 모두 됩니다. 직접 적은 값은 덮어쓰지
  않습니다. MyAnimeList 작품의 한국어 제목은 작품 번호를 Wikidata로 보내 찾아 채웁니다(없으면 받은 제목 그대로). 처음에는 켜져 있고,
  끄려면 관리자 → 상태의 외부 API 연동에서 "MyAnimeList 한국어 제목 (Wikidata)"를 멈추세요.

### 다른 기기에서 접속 (기본: 이 컴퓨터에서만)

API 서버와 웹 개발 서버는 기본으로 `127.0.0.1`에서만 받으므로 다른 기기에서는 접속할 수 없습니다.

- **Tailscale (권장):** 기본값 그대로 두고 tailnet에만 공개합니다:
  `tailscale serve --bg 3000` → `https://<기기 이름>.<tailnet>.ts.net` 으로 접속 (끄기: `tailscale serve --https=443 off`).
  또는 Tailscale 주소에서만 받기: `FIELDSTACK_HOST=<내 Tailscale IP, 100.x.y.z>`.
- **내부망(LAN):** `FIELDSTACK_HOST=0.0.0.0`이면 모든 네트워크에서 받습니다. 공인 IP에 바로 연결된 컴퓨터라면
  먼저 방화벽을 확인하세요.
- **Tailscale Serve·리버스 프록시 뒤라면** `TRUST_PROXY=on`을 켜세요. 켜지 않으면 시도 제한이 모든 접속을
  프록시 주소 하나(Docker에서는 172.x 게이트웨이)로 묶어서 셉니다. `on`은 같은 컴퓨터·사설망 주소에서 온 연결의
  `X-Forwarded-For`만 믿습니다. 좁히려면 주소·CIDR 목록(`127.0.0.1,172.16.0.0/12`)으로 적으세요. 프록시를 거치지 않고
  바로 접속할 수 있는 구성(LAN 직접 게시 등)에서는 켜지 마세요 — 헤더로 주소를 꾸밀 수 있습니다.
- **웹 개발 서버(`pnpm dev`):** 같은 `FIELDSTACK_HOST`를 씁니다. 이름(예: Tailscale MagicDNS)으로 열려면
  `FIELDSTACK_ALLOWED_HOSTS=<이름>[,<이름>...]`도 지정하세요.

---

## 문서

📚 [공식 문서](https://docs.fieldstack.dev) (준비 중)<br>
🏪 [마켓플레이스](https://marketplace.fieldstack.dev) (준비 중)<br>
💬 [커뮤니티 디스코드](https://discord.gg/5m4aHKmWgg)

---

## 라이선스

MIT 라이선스 - 자세한 내용은 [LICENSE](LICENSE)를 확인하세요.

**Copyright © 2026 PSquare DIVISION**<br>
**개발 및 유지관리: PSquare DIVISION**
