# Railway에 설치하기

> **⚠ 실제 Railway에서 배포해 보지 않았습니다.** 이 안내는 Railway 공식 문서(2026-12-23에 읽음, 아래
> [대조한 공식 문서](#대조한-공식-문서))와 이 저장소의 코드, 그리고 로컬 Docker로 Railway 조건을 흉내 낸
> 시험(같은 이미지, `PORT=8080`, root 소유 볼륨)만으로 만들었습니다. 공식 문서에서 확인하지 못한 것은
> **확인 못 함**으로 적었습니다. Railway는 유료 서비스이고, 화면 이름·요금·제한은 바뀔 수 있습니다.

Fieldstack은 원래 **자기 서버 + Tailscale**에서 쓰도록 만든 앱입니다. Railway는 남의 클라우드이고, 공개 주소를
만들면 인터넷에 열립니다. 그래서 이 안내는 **공개 주소 없이 설치를 끝내는 순서**를 기본으로 둡니다.

## 한눈에 보기

| 항목 | 정할 값 |
| --- | --- |
| 빌드 | 저장소 루트의 `Dockerfile` (Railway가 저절로 찾음). 시작 명령은 비워 둠 (이미지의 `node dist/index.js`) |
| 포트 | `PORT`를 **직접 정하지 않음** — Railway가 넣는 `PORT`를 앱과 상태 검사가 같이 따름 |
| 상태 검사 경로 | **`/health`** (`/health/ready`는 쓰지 않음 — [이유](#5-상태-검사-경로)) |
| 볼륨 | 앱 서비스에 하나, 마운트 경로 **`/data`** |
| 꼭 넣을 변수 | `JWT_SECRET`, `JWT_REFRESH_SECRET`, `RAILWAY_RUN_UID=0`, DB 변수 |
| DB | SQLite(볼륨 안 파일) 또는 Railway PostgreSQL |
| 첫 설치 | 공개 도메인을 만들지 않고 **SSH 포트 넘기기**로 엶 + 설치 코드 |
| `FIELDSTACK_TRUST_PROXY` | `off` 그대로 (기본값) |
| 인스턴스 수 | **하나** (볼륨이 있으면 Railway가 복제본을 허용하지 않음) |

## 1. 미리 준비

- Railway 계정과 결제 수단(볼륨 크기 한도는 요금제마다 다름 — 공식 문서 기준 Free/Trial 0.5GB, Hobby 5GB, Pro 50GB).
- 이 저장소를 배포할 GitHub 저장소(자기 저장소나 fork). Railway가 그 저장소의 `Dockerfile`로 빌드합니다.
- SSH 키(첫 설치 때 포트 넘기기에 씀)와 Railway CLI(선택, 백업·로그에 편함).
- 비밀값 두 개를 **자기 컴퓨터에서** 새로 만들어 둡니다(서로 다른 값, 32글자 이상):

  ```bash
  openssl rand -hex 32   # JWT_SECRET
  openssl rand -hex 32   # JWT_REFRESH_SECRET
  ```

  이 값은 Railway 변수에만 넣고 저장소·채팅·스크린샷에 남기지 마세요. 비밀번호 관리자에 따로 적어 두면 서비스를
  다시 만들 때 로그인 상태를 이어 갈 수 있습니다(바꾸면 모든 로그인이 풀릴 뿐, 데이터는 남습니다).

## 2. 배포 순서

1. **프로젝트·서비스 만들기**: 새 프로젝트 → GitHub 저장소로 서비스 추가. 루트에 `Dockerfile`이 있으니 Railway가
   Dockerfile로 빌드합니다(공식 문서: "Railway will look for and use a `Dockerfile` at the root"). 첫 빌드가 바로
   시작되면 그대로 둬도 됩니다 — 아래 설정을 마친 뒤 다시 배포하면 됩니다. 볼륨이 붙기 전에는 아무것도 남지 않으니
   그 사이에 설치하지 마세요.
2. **볼륨 붙이기**: 앱 서비스에 볼륨을 만들고 마운트 경로를 **`/data`**로 정합니다(이미지의
   `FIELDSTACK_DATA_DIR=/data`와 같아야 함). 서비스 하나에 볼륨은 하나만 붙습니다.
3. **변수 넣기** (서비스 Variables):

   | 변수 | 값 | 이유 |
   | --- | --- | --- |
   | `JWT_SECRET` | 1에서 만든 값 | 운영 실행에 필수 (없으면 설치가 멈춤) |
   | `JWT_REFRESH_SECRET` | 1에서 만든 다른 값 | 같음 |
   | `RAILWAY_RUN_UID` | `0` | Railway 볼륨은 root 소유로 붙음. 이미지는 `node` 사용자로 돌아서 그대로면 `/data`에 못 씀 ([아래](#볼륨과-실행-사용자)) |
   | DB 변수 | [3. DB 고르기](#3-db-고르기) | |
   | `FIELDSTACK_SETUP_CODE` | (선택) 8글자 이상 | 설치 코드를 미리 정함. 비우면 로그에 나온 코드를 씀 |

   **넣지 말 것**: `PORT`(Railway가 넣음), `FIELDSTACK_HOST`(이미지 기본 `0.0.0.0`, Tailscale Forwarder를 쓸 때만
   `::` — [6절](#6-설치-뒤-평소에-여는-방법)), `FIELDSTACK_DB_AUTO_SETUP`·`FIELDSTACK_RUNTIME`(이미지에 이미 `off`·`container`).
4. **상태 검사**: 서비스 Settings의 Healthcheck Path에 **`/health`**. 시간 제한은 기본(300초)으로 충분합니다.
5. **공개 도메인은 만들지 않습니다.** Railway 서비스는 "Generate Domain"을 누르기 전에는 공개 주소가 없습니다
   (공식 문서: "Railway services don't obtain a domain automatically").
6. **배포**(Deploy). Deploy Logs에서 두 줄을 확인합니다:
   - `listening on http://0.0.0.0:<포트>  (주소 출처: 환경변수)` — 이 포트가 Railway가 준 `PORT`입니다.
   - 설치 코드 상자(`FIELDSTACK_SETUP_CODE`를 정했다면 값 대신 "환경변수에 정한 값"). 상자 안의 "Compose의 ports"
     안내는 Docker Compose용이라 Railway에서는 무시하세요.
7. **첫 설치**: [4. 첫 설치를 안전하게 여는 방법](#4-첫-설치를-안전하게-여는-방법).

시작 명령(Start Command)은 비워 두세요. Railway 문서에 따르면 Dockerfile 배포에서 시작 명령을 적으면 이미지의
`ENTRYPOINT`를 덮어씁니다. 이 이미지는 `CMD ["node", "dist/index.js"]`만 쓰므로 비워 두면 그대로 실행됩니다.
굳이 적는다면 `node dist/index.js`입니다.

## 3. DB 고르기

### SQLite (간단, 서비스 하나)

```text
DB_PROVIDER=sqlite
```

- DB 파일은 볼륨 안 `/data/db/fieldstack.db`입니다. 앱 서비스 하나 + 볼륨 하나로 끝납니다.
- **인스턴스는 하나만.** 복제본(replica)을 늘리거나, 같은 데이터를 두 서비스가 같이 쓰게 하지 마세요. Railway도
  "Replicas cannot be used with volumes"라서 볼륨이 붙은 서비스는 늘릴 수 없습니다.
- 백업은 [8절](#8-백업)의 볼륨 백업 + 앱 백업(관리자 → 백업) 파일을 바깥에 받아 두기.

### Railway PostgreSQL

1. 같은 프로젝트에 PostgreSQL을 추가합니다(서비스 이름 예: `Postgres`).
2. 앱 서비스 변수:

   ```text
   DB_PROVIDER=postgres
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   ```

   `${{서비스이름.변수}}`는 Railway의 참조 변수 문법입니다(서비스 이름이 다르면 그 이름으로).
   `DATABASE_URL`은 사설망 주소(`*.railway.internal`)라 인터넷을 거치지 않습니다. DB의 Public Access(TCP Proxy)는
   켜지 마세요 — 켜면 `DATABASE_PUBLIC_URL`이 생기고 DB가 인터넷에 열립니다.
3. 설치 화면은 환경변수로 정한 DB를 보여 주고(비밀번호 가림) 설정 파일에 주소·비밀번호를 쓰지 않습니다.

주의:

- **앱 서비스에도 `/data` 볼륨이 필요합니다.** PostgreSQL에 표는 있지만 설치 표시(`installed.lock`)·설정 파일·
  영수증 등 업로드 파일·모듈 데이터는 `/data`에 있습니다.
- Fieldstack이 검증한 PostgreSQL은 **16**입니다. Railway PostgreSQL의 기본 버전은 공식 문서에서 **확인 못 함**.
  만든 뒤 `railway connect Postgres`로 `SELECT version();`을 확인하고, 16이 아니면 "검증 안 된 버전"으로 생각하세요.
- 사설망 이름은 2025-10-16 이후 만든 환경은 IPv4·IPv6 둘 다, 그 전 환경은 IPv6만 돌려줍니다(공식 문서).
  이 앱의 PostgreSQL 연결을 IPv6만 되는 환경에서 실제로 시험하지는 못했습니다(**미검증**).

### 어느 쪽?

혼자 쓰고 서비스 하나로 끝내고 싶으면 SQLite, DB를 앱과 따로 백업·관리하고 싶으면 PostgreSQL. 둘 다 이 저장소의
Docker 시험에서 설치·사용·컨테이너 교체 뒤 데이터 유지가 확인됐습니다(Railway 위에서는 미검증).
SQLite와 PostgreSQL 사이에 데이터를 옮기는 도구는 없으니 처음에 정하세요.

## 4. 첫 설치를 안전하게 여는 방법

### 설치 코드만으로 충분한가

- 설치 API(`/setup/*`, 상태 조회 `/setup/status` 빼고)는 모두 `x-setup-code` 헤더가 맞아야 받습니다. 코드는 12글자
  무작위(약 59비트)로 서버 로그에만 나오고, 설치 모드에 들어갈 때마다 새로 만듭니다. 그래서 **주소를 아는 사람이
  먼저 관리자를 만들어 가로채는 것은 설치 코드로 막힙니다.** 이 점에서는 공개 도메인을 잠깐 열어도 크게 위험하지 않습니다.
- 그래도 공개 도메인을 기본으로 권하지 않습니다:
  - 도메인을 만든 순간부터 설치 화면과 상태 정보(`/health`·`/setup/status`: 설치 여부·모드)가 인터넷에 보입니다.
  - 설치가 끝나면 그 주소가 그대로 **인터넷에 열린 로그인 화면**이 됩니다(로그인·2단계 인증·시도 제한은 있음).
    Fieldstack의 기본 원칙(외부 공개는 자동으로 켜지 않음)과 맞지 않으니 공개 여부는 따로 정할 일입니다.
  - Railway 로그는 프로젝트 구성원이 모두 봅니다. 설치 코드 = 로그를 볼 수 있는 사람이라는 점은 알고 쓰세요.

### 권장: SSH 포트 넘기기 (공개 주소 없음)

Railway 공식 CLI 문서(`railway ssh`)에 SSH 포트 넘기기가 있습니다. 넘길 수 있는 곳은 컨테이너 안 루프백과 프로젝트
사설망뿐입니다. 앱은 컨테이너 안 모든 주소에서 듣기 때문에 루프백으로 닿습니다.

1. SSH 공개 키를 Railway에 등록합니다(`railway ssh keys` 또는 계정 설정 — 방법은 공식 `railway ssh` 문서).
2. 서비스 인스턴스 ID를 복사합니다(Command Palette → "Copy Service Instance ID"). 공개 도메인이 없으면 이 ID가
   SSH 사용자 이름입니다.
3. 6단계 로그에 나온 포트(`<포트>`)로 넘깁니다:

   ```bash
   ssh -N -L 3000:127.0.0.1:<포트> <서비스-인스턴스-ID>@ssh.railway.com
   ```

4. 자기 컴퓨터 브라우저에서 `http://127.0.0.1:3000` → 설치 코드 입력 → DB 확인 → 관리자 만들기(4~6자리 PIN) →
   설치. 같은 프로세스에서 로그인 화면으로 넘어갑니다(재시작 없음).
5. `FIELDSTACK_SETUP_CODE`를 정했다면 설치 뒤 지웁니다(설치가 끝나면 쓰이지 않음).

이 방법은 공식 문서의 명령 형식만 확인했고, 실제 Railway에서 돌려 보지는 못했습니다(**미검증**).
`railway connect`(데이터베이스 셸·터널)는 공식 문서상 데이터베이스 전용이라 앱 화면을 여는 데는 쓰지 않습니다.

### 다른 방법 (권하지 않음)

- **공개 도메인을 잠깐 만들어 설치**: 위 "충분한가"대로 가로채기는 막히지만, 설치가 끝날 때까지 서둘러야 하고 끝나면
  도메인을 지울지 정해야 합니다. 쓴다면 배포 → 로그에서 코드 확인 → 도메인 만들기 → 바로 설치 → (안 쓸 거면) 도메인 삭제 순서로.
- **`railway ssh` 안에서 설치 API를 직접 호출**: 가능하지만 화면 없이 JSON을 다뤄야 해서 권하지 않습니다.

## 5. 상태 검사 경로

Railway 상태 검사(공식 문서):

- 배포할 때 2xx가 나와야 새 배포가 활성화되고, 기본 300초 안에 안 되면 배포 실패입니다.
- **배포 뒤에도 계속 검사합니다.** 계속 실패하면 "Unresponsive"로 보고 재시작 정책대로 다시 켭니다.
- Railway가 넣는 `PORT`로 검사하고, 요청의 Host는 `healthcheck.railway.app`입니다(이 앱은 Host를 거르지 않음).
- 이미지의 Docker `HEALTHCHECK`를 Railway가 쓰는지는 공식 문서에서 **확인 못 함**(그래서 Railway 설정에 따로 경로를 적음).

Fieldstack의 두 경로:

| 경로 | 설치 전 | 설치 후 정상 | DB 장애·복구 필요·`SQLITE_DATA_MISSING` |
| --- | --- | --- | --- |
| `/health` | 200 | 200 | 200 (`status: degraded`, `mode`·`db`에 이유) |
| `/health/ready` | **503** | 200 | 503 |

**`/health`를 쓰세요.** `/health/ready`를 쓰면:

- 설치 전에는 늘 503이라 **첫 배포가 실패**하고 설치 화면을 열 수 없습니다.
- 계속 검사 때문에 설치 화면에 있는 동안, 그리고 DB 장애·복구 필요 화면에서 재시작이 반복됩니다. 재시작마다 설치
  코드가 새로 바뀌고(직접 정하지 않았다면), 복구 안내 화면을 볼 틈이 없어집니다. 앱은 DB 장애 때 스스로 5·10·30·60초
  간격으로 다시 연결하므로 재시작이 필요 없습니다.

`/health`는 프로세스가 살아 있는지만 봅니다. 설치 뒤 진짜 상태는 `/health`의 응답 내용(`ready`·`db`)이나 로그로 보세요.

## 6. 설치 뒤 평소에 여는 방법

정해야 할 일입니다. 어느 쪽이든 오너가 직접 고르세요.

| 방법 | 공개 | 휴대폰 | 비고 |
| --- | --- | --- | --- |
| **Tailscale Forwarder** (Railway 공식 템플릿) | 아니오 (tailnet 안만) | 됨 | 서비스가 하나 더 생김(비용). 앱이 `::`에서 들어야 함 → 앱 변수 `FIELDSTACK_HOST=::` |
| SSH 포트 넘기기 | 아니오 | 불편 | 4절과 같음. 가끔 관리할 때만 |
| 공개 도메인 (Generate Domain) | **예 (인터넷)** | 됨 | 로그인·2단계 인증·시도 제한에 기댐. 공유 링크는 기본 꺼짐 |

Tailscale Forwarder (공식 가이드, 2026-11-24 수정본 — 예전 "Subnet Router" 템플릿을 대신함):

1. Tailscale 관리 화면에서 재사용 가능한 인증 키를 만들고 MagicDNS를 켭니다.
2. Railway 프로젝트에 Tailscale Forwarder 템플릿을 추가하고 `TS_AUTHKEY`와 연결 규칙을 넣습니다. 형식은
   `CONNECTION_MAPPING_1=<받을 포트>:<대상 이름>:<대상 포트>`, 예:
   `CONNECTION_MAPPING_1=3000:<앱 서비스 이름>.railway.internal:<앱 PORT>`.
   HTTPS로 받으려면 공식 가이드의 `https:` 형식(tailnet HTTPS 필요)을 쓰세요.
3. 앱 서비스에 `FIELDSTACK_HOST=::`를 넣고 다시 배포합니다(가이드: 대상 서비스는 `::`에서 들어야 함).
   `::`로 듣는 것은 로컬 Docker에서 확인했습니다(IPv4·IPv6 둘 다 응답).
4. tailnet 기기에서 `http://<forwarder 기기 이름>:3000`.

Forwarder 경로는 실제로 만들어 보지 않았습니다(**미검증**). 앱 PORT는 서비스 변수에 `PORT`를 직접 적어 고정하면
연결 규칙과 맞추기 쉽습니다(Railway 문서: 직접 정한 `PORT`도 상태 검사에 쓰임). 그 경우에도 앱은 그 값을 따릅니다.

### `FIELDSTACK_TRUST_PROXY`

**`off`(기본) 그대로 두세요.**

- 이 앱은 `X-Forwarded-For`를 읽습니다. Railway 공식 문서가 적은 프록시 헤더는 `X-Real-IP`·`X-Forwarded-Proto`·
  `X-Forwarded-Host` 등이고, `X-Forwarded-For`를 붙이는지·덮어쓰는지와 프록시가 어느 주소에서 들어오는지는
  **확인 못 함**입니다. 확인 없이 켜면 효과가 없거나, 접속자가 헤더로 주소를 꾸밀 수 있습니다.
- `off`면 시도 제한이 모든 접속을 프록시 주소 하나로 묶어 IP 기준 제한이 거칠어집니다. 대상(계정) 기준 제한은 그대로 동작합니다.
- Tailscale Forwarder의 TCP 연결도 헤더를 붙이지 않으므로 `off`가 맞습니다.

## 7. 재배포 뒤 무엇이 남나

재배포 = 새 이미지로 새 컨테이너. **남는 것은 볼륨(`/data`)과 Railway 변수뿐입니다.**

설정·설치 상태가 유지되는 조건:

1. 앱 서비스에 볼륨이 붙어 있고 마운트 경로가 **`/data`**(이미지의 `FIELDSTACK_DATA_DIR`)와 같다. 경로를 바꾸면
   앱은 빈 폴더를 보고 새 설치로 시작합니다.
2. 같은 서비스·같은 환경이다(볼륨은 서비스에 붙음. 다른 환경·새 서비스는 빈 볼륨).
3. `JWT_SECRET`·`JWT_REFRESH_SECRET`가 그대로다(바뀌면 데이터는 남고 로그인만 풀림).
4. PostgreSQL형이면 Postgres 서비스와 그 볼륨이 그대로이고 `DATABASE_URL`이 같은 DB를 가리킨다.
5. 앱 인스턴스는 하나다(SQLite는 특히).

볼륨에 있는 것: `installed.lock`(설치 표시), `fieldstack.config.json`(설정), `setup-state.json`(설치 진행),
`db/fieldstack.db`(SQLite), `uploads/`(영수증), `modules/`(모듈 데이터), `tunnel.config.json`(터널 설정).

| 볼륨 없이(또는 경로가 틀린 채) 재배포하면 | SQLite형 | PostgreSQL형 |
| --- | --- | --- |
| 계정·거래·구독 | **모두 사라짐** | DB에 남음 |
| 설치 표시·설정 | 사라짐 → **새 설치 화면**(새 설치 코드) | 사라짐 → DB에 기존 데이터가 있어 **"복구 필요"**(새 관리자 등록 막힘) |
| 영수증·모듈 파일 | 사라짐 | 사라짐 |

볼륨은 있는데 SQLite 파일만 없으면 앱은 빈 DB로 시작하지 않고 `SQLITE_DATA_MISSING`으로 멈춥니다(새 관리자 등록 막힘).
백업에서 파일을 되돌리고 "다시 확인"을 누르면 재시작 없이 로그인 화면으로 갑니다.

그 밖에 공식 문서에서 확인한 것:

- 볼륨은 시작할 때만 붙고 **빌드 중에는 안 붙습니다.** 빌드 단계에서 `/data`에 쓴 것은 남지 않습니다.
- 볼륨이 붙은 서비스는 재배포 때 **잠깐 멈춥니다**(두 배포가 같은 볼륨을 동시에 붙이지 않게 함). 상태 검사가 있어도 같습니다.
- 지운 볼륨은 48시간 안에 되살릴 수 있습니다. 볼륨을 초기화(wipe)하면 그 볼륨의 백업도 모두 지워집니다.

## 8. 백업

세 가지를 챙깁니다: **볼륨(`/data`)**, **(PostgreSQL형) DB**, **Railway 변수(JWT 키)**.

### 볼륨 백업 (Railway 기능)

- 서비스의 Backups 탭에서 직접 만들거나(볼륨당 10개까지) 예약(매일·매주·매월, 보관 6·27·89일)합니다.
  템플릿 DB가 아닌 앱 볼륨은 예약이 **꺼진 채로** 시작하니 직접 켜세요.
- 실행 중 백업이 SQLite에 대해 일관된 시점 사본인지는 공식 문서에서 **확인 못 함**("incremental and Copy-on-Write"만 적혀 있음).
  그래서 아래 SQLite 사본도 함께 만드는 것을 권합니다.

### 앱 백업을 바깥에 두기

앱 백업(관리자 → 백업, 기본 매일 03:30)은 DB 전체(SQLite·PostgreSQL 모두)와 모든 첨부(로컬·NAS·S3)를 파일 하나로
볼륨 안 `/data/backups/app/`에 만듭니다. 같은 볼륨에 있으니 가끔 자기 컴퓨터로 받아 두세요(Railway에서는 미검증):

```bash
railway ssh -- node /app/dist/cli/fieldstack.js backup --list        # 목록 (지금 만들려면 --list 없이)
railway volume files download /backups/app/<파일 이름> ./<파일 이름>
```

화면에서는 관리자 → 백업의 "받기"로도 받을 수 있습니다. `JWT_SECRET`·`JWT_REFRESH_SECRET`·DB 비밀번호는 백업에 들어가지 않고,
`secret.key`도 기본으로 넣지 않습니다(저장한 S3·API 키를 풀 때만 필요 — 없으면 복원 뒤 다시 넣으면 됨).
볼륨이 0.5GB(Free/Trial)처럼 작으면 보관 개수를 줄이세요(관리자 → 백업 → 보관 개수).

### PostgreSQL

- Postgres 서비스의 Backups(볼륨 백업)를 켭니다(Pro·Enterprise 작업 공간의 템플릿 DB는 기본 예약이 켜짐).
- 바깥 사본: `railway connect Postgres --tunnel-only`가 로컬 터널과 접속 주소를 보여 줍니다. 그 주소로 자기 컴퓨터에서
  `pg_dump -Fc`(서버와 같은 주 버전의 `pg_dump`). 앱 볼륨(`/data`)도 함께 백업해야 합니다.

### 변수

`JWT_SECRET`·`JWT_REFRESH_SECRET`(그리고 직접 정한 값)을 비밀번호 관리자에 적어 둡니다. 볼륨 백업에는 들어가지 않습니다.

## 9. 복원

- **Railway 볼륨 백업으로 되돌리기**: Backups 탭에서 Restore → Railway가 변경을 **준비만** 합니다(백업 날짜 이름의
  새 볼륨을 원래 자리에 붙이고, 원래 볼륨은 떼어서 남겨 둠) → Deploy를 눌러야 적용되고 서비스가 다시 배포됩니다.
  같은 프로젝트·같은 환경 안에서만 됩니다. "Restore into new service"는 공개 도메인 없는 새 서비스로 복사합니다.
- **앱 백업으로 되돌리기**(Railway에서는 미검증):
  - 설치해 쓰는 중이면: 백업 파일을 `/data/backups/app/`에 올리고(`railway volume files upload`) 관리자 → 백업 → 복원.
    미리보기 → PIN·이름 확인 → 지금 상태 자동 백업 → 앱이 잠깐 멈췄다 다시 시작합니다.
  - 새 서비스(빈 `/data` 볼륨, 같은 변수 — PostgreSQL이면 새 DB의 `DATABASE_URL`)라면 **설치하지 않은 상태에서**
    백업 파일을 올리고 명령으로 복원한 뒤 서비스를 다시 시작합니다(설치 전이라 서버가 DB를 쓰지 않으므로 `--force`):
    ```bash
    railway volume files upload ./<파일 이름> /restore/<파일 이름>
    railway ssh -- node /app/dist/cli/fieldstack.js restore /data/restore/<파일 이름> --dry-run
    railway ssh -- node /app/dist/cli/fieldstack.js restore /data/restore/<파일 이름> --yes --force
    ```
    Railway에는 NAS가 없으므로 NAS 첨부는 자동으로 로컬(볼륨)에 되살립니다. S3도 닿지 않거나 키가 없으면 로컬로.
- **PostgreSQL**: 위 앱 백업 복원, 또는 Postgres 서비스의 볼륨 백업 Restore(앱 `/data`도 같은 시점 것으로).
- 복원 뒤 같은 계정으로 로그인해 거래·영수증을 확인하세요.

## 10. 업데이트

GitHub 저장소에 새 커밋을 올리면(또는 Railway에서 다시 배포하면) 새 이미지로 바뀝니다. 마이그레이션은 시작할 때
저절로 돕니다. 데이터는 [7절](#7-재배포-뒤-무엇이-남나) 조건이면 남습니다. 큰 업데이트 전에는 [8절](#8-백업) 백업을 먼저 만드세요.

## 볼륨과 실행 사용자

- 공식 문서: "Volumes are mounted as the `root` user. If you run an image that uses a non-root user, you should set …
  `RAILWAY_RUN_UID=0`". 이 이미지는 `node`(uid 1000)로 돕니다.
- 로컬 Docker에서 root 소유 볼륨을 붙여 시험한 결과: `node` 사용자로는 설치 첫 단계에서
  `EACCES: permission denied, open '/data/setup-state.json…'`로 멈춤. root로 실행하면(= `RAILWAY_RUN_UID=0`) 설치·로그인·
  재시작 뒤 유지가 됨.
- 그래서 Railway에서는 컨테이너 안 프로그램이 root로 돕니다. 다른 설치 방식(Compose·리눅스 직접 설치)은 그대로 비루트입니다.
  설치 중 위 `EACCES`가 보이면 이 변수를 빠뜨린 것입니다.

## railway.json / railway.toml을 저장소에 두지 않는 이유

Railway 문서에서 "Config as Code"(railway.json·railway.toml)는 **사용 중단(deprecated)**이고, 기존 파일도
**2027-01-01부터 읽지 않는다**고 적혀 있습니다. 대신하는 "Infrastructure as Code"(`.railway/railway.ts`)는 프로젝트
전체를 정의하는 방식이고, 적용할 때 파일에서 빠진 볼륨을 지울 수 있다고 문서에 경고가 있습니다. 그래서 이 저장소에는
설정 파일을 두지 않고, 위 값을 서비스 화면에서 직접 정하는 것을 기준으로 합니다.

참고로 2027-01-01 전까지 쓸 수 있는 예전 형식에서 공식 문서의 키 이름으로 적으면 이렇습니다(이 저장소에는 넣지 않음):

```json
{
  "$schema": "https://railway.com/railway.schema.json",
  "build": { "builder": "DOCKERFILE", "dockerfilePath": "Dockerfile" },
  "deploy": {
    "healthcheckPath": "/health",
    "healthcheckTimeout": 300,
    "restartPolicyType": "ON_FAILURE",
    "restartPolicyMaxRetries": 5
  }
}
```

볼륨과 변수는 이 형식으로 정할 수 없습니다(공식 문서에 없음).

## PORT를 코드로 확인한 것

- 앱의 포트는 `apps/api/src/config/settings.ts`에서 환경변수 `PORT` > 설정 파일 `server.port` > 3000 순서로 정합니다.
  설정 파일에 다른 포트가 있어도 Railway가 넣은 `PORT`가 이깁니다(`settings.test.ts`에 시험 있음).
- 이미지의 `ENV PORT=3000`은 실행할 때 준 `PORT`가 덮어씁니다. 로컬 Docker에서 `PORT=8080`으로 실행 →
  `listening on http://0.0.0.0:8080  (주소 출처: 환경변수)`, 이미지 `HEALTHCHECK`도 `process.env.PORT`(8080)로 검사해
  설치 뒤 healthy.
- Railway 상태 검사도 같은 `PORT`로 요청합니다(공식 문서). 그래서 코드 수정은 필요 없었습니다.

## 확인 못 함 / 미검증

| 항목 | 상태 |
| --- | --- |
| 실제 Railway 배포 전체(빌드·볼륨·상태 검사·SSH 포트 넘기기·Forwarder·백업·복원) | **미검증** — 과금 리소스를 만들지 않음 |
| Railway가 Docker `HEALTHCHECK`를 쓰는지 | 확인 못 함 |
| 상태 검사 실패 시 이전 배포가 계속 도는지(볼륨이 있으면 재배포 때 잠깐 멈추는 것과의 관계) | 확인 못 함 |
| 프록시가 `X-Forwarded-For`를 붙이는지, 프록시의 출발 주소 | 확인 못 함 |
| Railway PostgreSQL 기본 주 버전 | 확인 못 함 |
| 실행 중 볼륨 백업이 SQLite에 일관된 사본인지 | 확인 못 함 |
| `RAILWAY_RUN_UID`에 0 말고 1000을 줄 수 있는지 | 확인 못 함 (문서는 0만 안내) |
| IPv6만 되는 예전 환경에서 PostgreSQL 사설망 연결 | 미검증 |
| 앱 잠자기(서버리스) 기능을 켰을 때 예약 작업 | 확인 못 함 — 켜지 않는 것을 권함 |

## 대조한 공식 문서

모두 **2026-12-23**에 읽었습니다. 페이지에 수정 날짜가 표시된 것은 Tailscale Forwarder 가이드뿐입니다.

| 페이지 | 확인한 내용 |
| --- | --- |
| https://docs.railway.com/guides/dockerfiles | 루트 `Dockerfile` 자동 사용, `RAILWAY_DOCKERFILE_PATH`, 빌드 변수는 `ARG` |
| https://docs.railway.com/guides/start-command | Dockerfile 배포에서 시작 명령은 `ENTRYPOINT`를 덮어씀, 없으면 `ENTRYPOINT`/`CMD` |
| https://docs.railway.com/guides/healthchecks (= reference/healthchecks) | 2xx 성공, 기본 300초(`RAILWAY_HEALTHCHECK_TIMEOUT_SEC`), 배포 뒤에도 계속 검사, `PORT`로 검사, Host `healthcheck.railway.app`, 볼륨이 있으면 재배포 때 잠깐 멈춤 |
| https://docs.railway.com/guides/public-networking, https://docs.railway.com/networking/domains/working-with-domains | 도메인은 자동으로 안 생김(Generate Domain), 대상 포트 자동 감지 |
| https://docs.railway.com/networking/public-networking/specs-and-limits | 프록시 헤더 목록(`X-Real-IP`·`X-Forwarded-Proto`·`X-Forwarded-Host` 등) |
| https://docs.railway.com/networking/tcp-proxy | TCP Proxy는 공개 주소를 만듦 |
| https://docs.railway.com/reference/variables | Railway가 넣는 변수(`RAILWAY_VOLUME_MOUNT_PATH` 등), `${{서비스.변수}}`, `RAILWAY_RUN_UID` |
| https://docs.railway.com/guides/volumes, https://docs.railway.com/reference/volumes | 마운트 경로, root 소유 + `RAILWAY_RUN_UID=0`, 빌드 중 안 붙음, 복제본 불가, 서비스당 하나, 크기 한도, 48시간 복구 |
| https://docs.railway.com/volumes/backups (= reference/backups) | 수동·예약 백업, 보관 기간, 복원은 준비 → Deploy, wipe하면 백업 삭제 |
| https://docs.railway.com/guides/postgresql | 기본 비공개, `DATABASE_URL`, Public Access는 TCP Proxy |
| https://docs.railway.com/guides/private-networking, https://docs.railway.com/networking/private-networking/how-it-works | `<서비스>.railway.internal`, 2025-10-16 이후 환경은 IPv4·IPv6 |
| https://railway.com/guides/set-up-a-tailscale-forwarder (2026-08-03 게시, 2026-11-24 수정) | Subnet Router를 대신하는 Forwarder, `TS_AUTHKEY`·`CONNECTION_MAPPING_n`, 대상은 `::`에서 들어야 함 |
| https://docs.railway.com/cli/ssh, https://docs.railway.com/cli/connect, https://docs.railway.com/cli/volume, https://docs.railway.com/guides/cli | `ssh -L` 포트 넘기기(루프백·사설망), 도메인 없으면 인스턴스 ID로 접속, `connect`는 DB 전용, `volume files download/upload` |
| https://docs.railway.com/guides/logs | 로그 보는 곳, 요금제별 보관 기간 |
| https://docs.railway.com/reference/config-as-code, https://docs.railway.com/infrastructure-as-code | Config as Code 사용 중단·2027-01-01부터 안 읽음, 키 이름, IaC가 볼륨을 지울 수 있음 |
