# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## Project Status

진행 단계·우선순위·완료 기준은 **기준 문서 한 곳에서만** 관리합니다 (2026-12-22부터):

`D:\5. Development\A. Project\Fieldstack-Project\Fieldstack Project\Current_Plan.md` (옵시디언 볼트, 저장소 밖)

- 이 파일에는 진행 단계(Phase·단계 번호)를 따로 적지 않고 기준 문서를 가리킵니다(Current_Plan 7장). 작업 전에 기준 문서를 먼저 읽으세요.
- 볼트의 `v2_FINANCIAL-LEDGER/` 문서는 **원래 계획이자 설계 문서**이고, 지금 코드와 결정에 맞게 제자리에서 고쳐 쓰는 중입니다. 결정 목록은 `v2_FINANCIAL-LEDGER/architecture/01-decisions.md`. 아직 고치지 않은 문서는 지금 코드와 다를 수 있고, 그 안의 Phase 번호·체크 표시는 작업 지시가 아닙니다 — 진행 순서·완료 기준은 `Current_Plan.md`를 따르세요.
- 예전 `TODO.md`는 볼트 `history/TODO.md`로 옮겨졌고(끝난 기록, 고치지 않음), 남은 항목은 Current_Plan 3-2에 있습니다.
- 웹 앱은 `@fieldstack/core/browser`로 import 해야 합니다 (아래 Architecture 참고).

---

## Commands

```bash
# 개발 서버
pnpm dev              # web + api 병렬 실행 (설치 마법사 포함)
pnpm dev:web          # web만 (port 5173)
pnpm dev:api          # api만 (port 3000)

# 빌드 (core → controls → web → api(+modules/*/backend) → copy-frontend.js로 api/public에 복사)
pnpm build
pnpm start            # 프로덕션 서버 (apps/api/dist/index.js)

# 테스트
pnpm test                                   # 전체
pnpm --filter api test                      # api만
pnpm --filter core test                     # core만
pnpm exec vitest run apps/api/src/loader/index.test.ts  # 단일 파일

# Storybook (controls 컴포넌트 확인)
pnpm storybook         # http://localhost:6007 (port 6006 충돌 시 6007 사용)

# 화면 문구 편집 도구 (ko·en·ja JSON, 127.0.0.1 전용 — tools/i18n-editor/README.md)
pnpm i18n:edit

# 타입 체크 (pnpm build 뒤에 — 패키지를 dist/에서 찾음)
pnpm typecheck
```

---

## Architecture

### 패키지 구조

```
apps/
  web/     — React 19 + Vite SPA (@fieldstack/web)
  api/     — Node.js + tsx dev server (@fieldstack/api)
packages/
  core/    — 공유 타입·계약·유틸 (@fieldstack/core)
  controls/— UI 컴포넌트 (@fieldstack/controls, P0/P0.5 구현 — combobox만 아직, Icon·Tabs·Card·Badge·PageHeader·Menu·Tooltip·Drawer 포함)
modules/   — 기능 모듈 (ledger, subscription, media)
```

**모듈 템플릿**: `D:\5. Development\A. Project\Fieldstack-Project\module-template` (WSL: `/mnt/d/5. Development/A. Project/Fieldstack-Project/module-template`) — 프로젝트 루트 외부에 별도 존재. `module.json` 스펙 변경 시 함께 업데이트.

pnpm 11 워크스페이스(루트 `package.json`의 `packageManager`로 버전 고정, Node.js 22 이상). pnpm 설정은 `pnpm-workspace.yaml`에 있음(`nodeLinker: hoisted`, `allowBuilds`) — pnpm 11은 `.npmrc`에서 인증·레지스트리 외 설정을 읽지 않음. `modules/*`는 워크스페이스 패키지가 아니라서 루트 `node_modules`로 끌어올려야(hoisted) 의존성을 찾음.

### apps/web — 라우팅 & 상태

- **Hash 기반 라우팅**: 코어 `#login` `#forgot-password` `#change-password` `#home` `#marketplace` `#admin` `#notifications` `#settings`(`apps/web/src/routeConfig.ts`) + 모듈 라우트 `#ledger` `#subscription` `#media`(`moduleRegistry.tsx`, `#ledger/import`처럼 서브 라우트). TOTP 입력은 별도 라우트 없이 로그인 화면 안에서. 관리자·설정의 하위 주소(`#admin/<메뉴>`, `#settings/<탭>`)는 `lib/adminSections.ts`·`lib/settingsTabs.ts`가 단일 소스이고, 이름이 바뀐 예전 주소(`#admin/tunnel` 등)도 여기서 새 주소로 바꿈 — 메뉴 이름을 바꾸면 예전 이름을 `OLD_SECTIONS`에 남길 것(`test/oldAddresses.test.ts`). 초대 링크는 메뉴에 따로 없고 사용자 화면 아래(`#admin/users/invites`, 예전 `#admin/invites`).
- 모든 라우트 상태 머신은 `apps/web/src/main.tsx`의 `App` 컴포넌트에서 관리 (`effectiveRoute` useMemo).
- 인증 상태는 `authSession`을 거쳐 `fs_` 접두사 키로 저장 (`fs_auth`, `fs_admin` 등 — 아래 "로그인 저장").
- **AppShell** (`src/components/AppShell.tsx`): 사이드바 240px, 접으면 56px(아이콘만, 이름은 도움말). 접은 상태는 브라우저가 기억하고 768~1023px에서는 접힌 채 시작, 휴대폰(767px까지)은 같은 메뉴를 왼쪽 서랍(Drawer)으로. 관리자 화면에서는 사이드바가 관리자 메뉴(`AdminNav.tsx`)로 바뀜. login(TOTP 포함)/forgot-password/change-password는 shell 없이 전체 화면.
- **본문 폭**: 셋뿐(`global.css`의 `--page-narrow` 960 설정, `--page-normal` 1200 기본, `--page-wide` 1760 미디어). 모듈은 `moduleRegistry.tsx`의 `width`로 고르고, 화면 CSS에서 `max-width`·바깥 여백을 따로 주지 말 것.
- **설정**(`views/SettingsView.tsx`): 고르는 항목은 바꾸는 즉시 저장(저장 단추 없음), 실패하면 되돌리고 Toast. 개인 설정은 App의 `PrefsSaver`(`lib/prefsSaver.ts` — 요청은 한 번에 하나)를 거칠 것. 묶음·줄은 `components/SettingsSection.tsx`. 모듈이 밝혀야 하는 출처·약관은 모듈의 `about` 컴포넌트를 `moduleRegistry.tsx`에 등록(지금은 `MediaAbout.tsx`) — 공급자 약관·보관 기한을 바꾸면 그 문구도 함께.
- **모듈 순서**: 사람마다 `users.module_order`(마이그레이션 020, 모듈 이름 JSON, NULL=기본 순서), 개인 설정 API의 `moduleOrder`. 적용은 서버 한 곳(`user-prefs.ts`의 `orderModules`, `GET /core/modules/me`)이고 사이드바·홈·설정은 받은 순서를 그대로 씀 — 화면에서 따로 정렬하지 말 것. 순서에 없는 모듈은 맨 아래, 모듈을 끄면 순서에서 빠짐. 바꾸는 곳은 설정 → 모듈(`components/ModuleOrderList.tsx`, 끌어 놓거나 위·아래 단추)과 사이드바(`components/SidebarModuleList.tsx`, 끌어 놓거나 Alt+↑/↓) — 둘 다 놓는 즉시 저장, 실패하면 되돌림. 사이드바 끌기 판정(마우스 5px·터치 꾹 누르기 0.5초)과 저장 차례는 `lib/dragReorder.ts`.
- **`@fieldstack/core` import 규칙**: 웹 앱(`apps/web`)에서는 반드시 `@fieldstack/core/browser`로 import. `@fieldstack/core` 직접 import는 Node.js 전용 패키지(jsonwebtoken 등)를 끌어들여 Vite 번들링 오류 발생.

### apps/api — 모듈 로더

- `apps/api/src/loader/index.ts`: `parseModuleJson` → `scanBackendModules` → `buildBackendRouteRegistrations` → `validateModuleDependencies` 순서로 모듈을 스캔·등록.
- 각 모듈은 `module.json` 매니페스트로 식별되며 `enabled: true`인 것만 활성화.
- **`module.json`의 `icon`**: 이모지가 아니라 아이콘 이름(`"wallet"`) — 쓸 수 있는 이름은 `packages/controls/src/icons.ts`의 표. 서버는 글자를 그대로 넘기고, 사이드바·홈이 `toIconName()`으로 읽어 그림. 없거나 모르는 이름·예전 이모지면 기본 아이콘(`blocks`)이라 오류가 나지 않음.
- 프로덕션 빌드 시 `scripts/copy-frontend.js`가 `apps/web/dist`를 `apps/api/public`으로 복사해 단일 서버에서 서빙.
- api 빌드는 Core 마이그레이션을 `dist/migrations/core`로 복사하고, `modules/*/backend`를 `apps/api/dist/modules`로 변환·복사함(`apps/api/scripts/build-modules.mjs`, 형 검사 없이 변환만). 실행 시 `src/modules-dir.ts`가 `dist/modules`가 있으면 그쪽을, 없으면(개발) 저장소 루트 `modules/`를 읽음.
- 모듈 백엔드 테스트(`modules/*/backend/**/*.test.ts`)는 `apps/api`의 vitest가 함께 실행.
- **설정·데이터 위치**: 설정은 `src/config/settings.ts` 한 곳에서 읽음(환경변수 > `<데이터 루트>/fieldstack.config.json` > 기본값, 값마다 출처 기록). 영구 데이터는 모두 데이터 루트(`FIELDSTACK_DATA_DIR`, 기본 `~/.fieldstack`, `src/config/data-paths.ts`) 아래에만 씀 — `process.cwd()`나 저장소 폴더에 새로 쓰지 말 것. 모듈은 `services.dataPaths`로 위치를 받음. 예전 위치 파일은 읽기만 함 — 옮기는 것은 이전 도구 `pnpm fieldstack migrate-data`(`src/migrate/legacy-data.ts`, `src/cli/fieldstack.ts`)이고, 옮긴 뒤(데이터 루트에 `legacy-migration.json`)에는 예전 위치를 읽지 않음(`paths.legacyRetired`).
- **`.env` 목록**: 켜기 전 기본값만 두고 목록은 `.env.example`. 이름이 바뀐 변수는 `src/config/env-names.ts`에서 예전 이름도 읽음(새 이름이 먼저, 시작 로그에 안내 — 비밀값 없이). 이 값들을 다른 곳에서 `process.env`로 직접 읽지 말 것. JWT 비밀값은 환경변수가 없으면 `<데이터 루트>/jwt.key`에 자동 생성(`src/config/jwt-secrets.ts`, 백업 규칙은 `secret.key`와 같음).
- **로그인 저장**: 웹은 `authSession`(`packages/core/src/browser-session.ts`)만 거침 — 보통은 sessionStorage, "로그인 상태 유지"면 localStorage. 기간은 `sessions.remember`와 `SESSION_DURATION*`.
- **서버에 닿지 못할 때**: `apiFetch`·`apiCall`이 `NetworkError`를 던지고 그 `message`가 지금 언어의 문구(`app.serverError`, 등록은 `i18n/index.ts`)라 화면은 `error.message`를 그대로 보여 주면 됨. 로그인 전이라 `fetch`를 직접 쓰면서 오류 문장을 보여 주는 곳(설치 마법사)은 core의 `reachServer(() => fetch(…))`로 감쌀 것 — 브라우저의 "Failed to fetch"를 보이지 말 것.
- **기본 주소**: API·web 개발 서버 모두 `127.0.0.1`(`FIELDSTACK_HOST`로 변경).
- **서버 모드**: HTTP 서버는 하나이고 `src/runtime.ts`가 설치·시작 중·앱·오류 모드를 같은 프로세스에서 바꿔 끼움(설치·완전 초기화 뒤 `process.exit` 재시작 없음). 앱 시작(마이그레이션·모듈·스케줄러)은 한 번만, 종료 때 정리. 설치 API는 설치 코드(`x-setup-code`, 콘솔 표시 또는 `FIELDSTACK_SETUP_CODE`) 필요. 설치를 마친 `/setup/complete` 응답의 마지막 이벤트에만 첫 관리자 세션을 줌(바로 메인 화면). 관리자 API는 `requireAdmin`.
- **Docker**: 루트 `Dockerfile`(다단계 — `pnpm deploy`로 api 운영 의존성만, 비루트 `node`, 데이터는 `/data` 볼륨, healthcheck `/health/ready`). 운영 예제 `compose.sqlite.yml`·`compose.postgres.yml`(127.0.0.1 게시, DB 포트 비공개), `docker-compose.yml`은 개발용 DB만. 이미지는 `FIELDSTACK_DB_AUTO_SETUP=off`(설치 마법사가 DB를 띄우지 않음)·`FIELDSTACK_RUNTIME=container`. 프록시 뒤 실제 IP는 `TRUST_PROXY`(기본 off).
- **리눅스 직접 설치**: `deploy/linux/`(`build-release.sh` → 실행에 필요한 것만 담은 `.tar.gz`, `install.sh install|rollback|list|uninstall`, `fieldstack.service`, `fieldstack.env.example`, 관리 명령 `fieldstack-cli.sh`). 프로그램 `/opt/fieldstack/releases/<id>`+`current`, 데이터 `/var/lib/fieldstack`, 설정·비밀값 `/etc/fieldstack/fieldstack.env`, 서비스 사용자 `fieldstack`. 사용법은 `deploy/linux/README.md`. 이 폴더 파일은 LF(`.gitattributes`).
- **Proxmox VE (실기 미검증)**: `deploy/proxmox/` — `fieldstack-pve.sh lxc|vm`(호스트에서 게스트만 만듦, 기본 미리보기·`--yes`로 실행, 있는 ID·디스크·데이터 폴더는 덮어쓰지 않음), 시험 `test-preview.sh`(가짜 pct·qm), 비특권 LXC용 systemd 덮어쓰기 `lxc-systemd-override.conf`. 게스트 안 설치는 `deploy/linux/install.sh`(VM은 Docker도). 사용법·미검증 표는 `deploy/proxmox/README.md`.
- **Railway (실제 배포 미검증)**: `deploy/railway/README.md` 한국어 안내만(설정 파일 없음 — Railway Config as Code는 사용 중단). 루트 `Dockerfile`, 상태 검사 `/health`(설치 전 `/health/ready`는 503), 볼륨 `/data` + `RAILWAY_RUN_UID=0`(볼륨이 root 소유), `PORT`는 Railway 값, 첫 설치는 `railway ssh` 포트 넘기기.
- **로그인 방법·패스키**: 정책은 `src/security/auth-policy.ts`(`loginMethods()` — 패스키는 쓸 수 있는 패스키를 가진 활성 관리자가 있을 때만 usable). 그 수를 줄이는 쓰기(패스키 지우기, 관리자 끄기·해제·삭제, 보안 탭 저장)는 반드시 `services.loginGuard.apply()`를 거칠 것(`login-guard.ts`, `LAST_LOGIN_METHOD`). 패스키는 `security/passkeys.ts`(`@simplewebauthn/server`, 챌린지는 메모리·5분·한 번)와 `routes/passkeys.ts`(`/auth/passkey`), 등록·지우기는 본인 확인 증표(`X-Identity-Token`). 쓸 수 있는 주소 규칙은 core `utils/passkey-address.ts` 한 곳(서버·웹 공용, 보안 탭의 RP ID·허용된 오리진 `auth.passkey_rp_id`·`auth.passkey_origins` > `ALLOWED_ORIGINS`·`APP_URL` > 연 주소, localhost는 늘 됨). 2단계 인증을 채웠는지는 `mfa-gate.ts`의 `hasSecondFactor`(TOTP 또는 패스키)로 볼 것. 시험용 인증기는 `test-support/soft-authenticator.ts`.
- **싱글 사인온(OIDC)**: `security/oidc.ts`(`openid-client`, 설정은 `system_settings`의 `auth.oidc_*`, 시크릿은 `SecretBox` — 응답에 넣지 말 것)·`oidc-flow.ts`(진행 중인 로그인은 메모리·10분·한 번, 브라우저 쿠키에 묶음)·`routes/oidc.ts`(`/auth/oidc`). 콜백은 확인만 하고 `#sso/<id>`로 돌려보내고, 웹이 `POST /auth/oidc/finish`로 끝냄 — 주소에 토큰을 넣지 말 것. 연결·본인 확인에 성공하면 finish가 시작한 세션의 새 토큰을 함께 줌(브라우저가 돌아온 뒤 예전 sessionStorage를 줄 수 있어서) — 흐름 쿠키·한 번·돌아온 뒤 2분·살아 있는 세션일 때만, 다른 곳에서 `reissueTokens`를 쓰지 말 것. 연결 표는 `oidc_identities`(마이그레이션 019, 발급자+sub). 저절로 연결은 공급자의 `email_verified`와 계정의 `email_verified`가 모두 참일 때만, 새 계정은 회원가입 켬 또는 초대 링크일 때만(늘 일반 사용자). 로그인 방법으로 세는 것은 지금 설정으로 실제로 성공한 적이 있고(proven) 연결된 활성 관리자가 있을 때만. 2단계 인증으로는 세지 않음(보안 탭 `oidcTrustMfa`로 바꿀 수 있음, 기본 끔). 공급자로 가는 http는 localhost(늘)와, 보안 탭 `oidcAllowPrivateHttp`(기본 끔)를 켰을 때의 내부망 주소(사설 IP·`.lan` 등, Tailscale `100.64.0.0/10`·`.ts.net` 포함)만 됨 — 모양 규칙은 core `utils/private-address.ts`, 실제 요청은 모두 `security/oidc-fetch.ts`(이름이 공인 IP로 풀리면 거절, 확인한 IP로만 연결)를 거칠 것. 콜백 주소 규칙은 core `utils/sso-address.ts`, 본인 확인은 `security/identity-confirm.ts`(비밀번호·TOTP·패스키·싱글 사인온 다시 로그인). 시험용 공급자는 `test-support/fake-oidc.ts`(일부러 틀린 응답)·`oidc-provider.ts`(진짜 서버), 손으로 해 볼 때 `pnpm --filter @fieldstack/api oidc:test-provider`.
- **가입·초대 링크**: 스스로 가입은 보안 탭의 켜기·끄기 하나(`auth.registration` = `'true'|'false'`, 기본 끔), 화이트리스트는 없음(017에서 지움). 초대 링크는 `security/invite-links.ts`(토큰은 해시로만 저장, 쓰기는 계정 만들기와 한 트랜잭션), 가입 `routes/invites.ts`(`/auth/invite`), 관리 `routes/admin-invites.ts`(PIN 없음, 늘 일반 사용자), 화면 `#invite/<토큰>`(`components/SignupForm.tsx`)·`AdminInvitesPanel.tsx`. 관리자가 직접 만든 계정의 30분 토큰은 "비밀번호 설정 토큰"(`/admin/users/:id/password-token`)으로 부르고 초대라고 부르지 않는다.
- **관리 상태·외부 API**: 상태 보고는 `src/system-status.ts`(`GET /admin/system/status`, `routes/admin-system.ts`), 화면은 `apps/web/src/views/AdminStatusPanel.tsx`, 외부 API의 키·한도는 `AdminIntegrationsPanel.tsx`(`#admin/integrations`). 외부 HTTP API는 `services.integrations`(`src/integrations/service.ts`)에 등록하고 `call(id, fn)`으로 불러야 요청 수·한도·멈춤·키(암호화, `secret-box.ts`)가 적용됨. 시작 때 데이터 폴더 쓰기 확인은 `src/config/data-dir-check.ts`(`DATA_DIR_NOT_WRITABLE`). 응답·로그에 비밀값을 넣지 말 것(`system-status.test.ts`가 확인). 정의의 `description`은 짧은 한 줄, 자세한 것은 `help`(이름 옆 (i)). `within: '<다른 id>'`를 주면 그 연동의 카드 안에서 켜고 끄고, 같은 `within`끼리는 스위치 하나로 함께 바뀜(저장은 연동마다 — 예전에 따로 꺼 둔 값은 누르기 전까지 그대로).
- **파일 저장소**: `src/storage/`(`service.ts` StorageService — 로컬 `<데이터 루트>/uploads`·NAS·S3 호환(SigV4 직접 구현 `sigv4.ts`, 의존성 없음), `move.ts` 이동 작업, 표는 `migrations/core/011_storage.sql`, 관리 API `routes/admin-storage.ts`, 화면 `AdminStoragePanel.tsx`). 모듈은 `services.storage`의 `put/read/remove`로만 파일을 다루고 표에는 ref(`file:<uuid>`, 예전 키 `uploads/...`는 로컬)만 저장 — 저장소 경로를 직접 쓰지 말 것. 새 파일 종류는 `registerKind({module, kind, label, folder, listRefs})`로 등록해야 규칙·이동에 나옴. 연결 실패는 `StorageUnavailableError` → 라우트에서 503 `STORAGE_UNAVAILABLE`(retryable). S3 키는 `SecretBox`로 암호화.
- **백업·복원**: `src/backup/`(`service.ts` 만들기·보관·기록, `restore.ts` 미리보기·적용, `db-dump.ts` SQLite `VACUUM INTO`·PG 읽기 전용 트랜잭션 `::text` 덤프(pg_dump 안 씀), `tar.ts` 의존성 없는 tar.gz, `manager.ts` 예약 `core-backup`·한 번에 하나, `target.ts`). 관리 API `routes/admin-backup.ts`, 화면 `AdminBackupPanel.tsx`, CLI `fieldstack backup|verify|restore`(`cli/backup-commands.ts`). 묶음 하나에 DB·모든 저장소 첨부 내용·manifest(SHA-256). 키 파일(secret.key·jwt.key)은 기본 제외, 환경변수로 정한 키·DB 비밀번호는 절대 안 넣음. 보관 정리는 `.json` 요약이 있는(성공한) 백업만 셈. 화면 복원은 `runtime.runMaintenance`('restoring')로 앱을 멈췄다 다시 시작. 새 표를 만들면 PG 복원이 마이그레이션 재실행 + 행 넣기로 되살리므로 마이그레이션에만 표를 만들 것.
- **미디어 노션 가져오기**: `modules/media/backend/import/`(읽기 `zip.ts`·`markdown.ts`·`notion-files.ts` → 뜻 풀기 `interpret.ts`·`records.ts` → 미리보기·저장 `service.ts`·`routes.ts`, Core 를 쓰지 않음), 공통 타입 `types/import.ts`, 화면 `frontend/MediaImport.tsx`(`#media/import`), 표 `migrations/002_import.sql`. "Markdown & CSV" ZIP 만 읽음(HTML 은 거절). 원문에 없는 날짜·회차·수량은 null, 읽지 못한 글은 지어내지 말고 `notes`에 원문으로. 제목이 같아도 합치지 않고(중복 후보), 같은지는 `source_ref`와 원문 지문으로만 봄. 앱에서 고친 후기(`user_edited_at`)는 덮어쓰지 않음 — 가져오기가 후기를 쓸 때는 `byUser: false`. 시험 예제는 가짜만(`apps/api/src/test-support/fake-notion.ts`), 실제 내보내기 원문은 저장소·로그에 넣지 말 것.
- **미디어 원작 도서**: 표 `media_books`(마이그레이션 `media/003_books.sql`) — 애니에 붙거나(`work_id`) 애니 없이 따로. 보유는 오너가 가진 것(전자책 포함): 총 권수·보유 권수(모르면 null)·종이/전자 권수(선택)·예정/미보유, 권수와 보유 상태를 맞추는 것은 `backend/books.ts`(`BookService`). 작품을 지워도 도서는 남음. 화면은 작품 상세·목록 카드와 `#media/books`(`frontend/MediaBooks.tsx`). 표지(`cover_ref`)는 사용자가 올린 것만 — 밖에서 받지 말 것. 포스터와 같은 저장소 종류(`media:poster`)이고 올리기·읽기·지우기는 `backend/file-store.ts`의 `putImage` 등을 함께 씀, 표지만 바꾼 것은 `user_edited_at`으로 치지 않음. 노션 가져오기는 `import/books.ts`가 읽고 작품과 따로 고름(`bookCounts`·`books`, 붙일 곳 `bookTargets`); 붙을 애니를 아직 안 가져왔으면 `link_ref`로 기다렸다가 그 애니를 가져올 때 붙음. 앱에서 고친 도서(`user_edited_at`)는 덮어쓰지 않음.
- **미디어 작품 정보·카드 보기**: `modules/media/backend/info/`(공급자마다 `tmdb.ts`·`mal.ts`·`wikidata.ts`, 흐름은 `service.ts`), 표 `media_work_info`(마이그레이션 `media/004_info.sql`, 작품마다 하나), 화면 `frontend/MediaInfo.tsx`(작품 상세의 정보 칸·찾기 창·`#media/info`)·`MediaCards.tsx`. 공급자는 `services.integrations`에 등록하고 키(TMDB·MyAnimeList)는 관리자 화면에서만 넣음 — 키가 없으면 그 공급자만 꺼짐. 밖으로 보내는 글은 셋뿐 — 사용자가 "찾기"를 누른 작품의 제목, 작품 추가 창에 적은 검색어(적기를 멈추면), MyAnimeList 작품 번호(한국어 제목을 찾으려고 Wikidata로). 연결은 사용자가 고를 때만. 별칭은 밖으로 보내지 말 것. 받은 정보는 `media_works`(사용자가 적은 값)에 쓰지 말 것, 포스터는 올린 것이 먼저. 약관 때문에 지킬 것(각 파일 머리말): TMDB는 6개월 넘게 보관하지 않고 로고·문구(`InfoCredits`)를 그대로 표시, MyAnimeList는 줄거리를 받지 않고 30일마다 다시 받음(없어지면 지움), 받은 정보를 AI 연결·`media.library`로 내보내지 말 것. 보관 기한은 예약 작업 `media-info-refresh`가 지킴. 볼 수 있는 곳(구독·대여·구매)은 사용자가 고른 나라마다(`media_settings.watch_regions`, 처음에는 `KR,JP` — 앞에 있는 나라가 카드에 먼저, 응답 하나에 모든 나라가 있어 요청은 그대로), TMDB에 연결한 작품만 `info/watch.ts`로 함께 받고 볼 수 있는 곳만 30일마다 따로 새로 받음(`media_work_info.watch`(나라 코드 → 목록 JSON)·`watch_fetched_at` — 보관 기한은 `fetched_at` 하나로 지키므로 이것만 갱신할 때 건드리지 말 것, 마이그레이션 `media/005_watch.sql`·`006_…`·`007_watch_regions.sql`, 화면 `MediaWatch.tsx`) — 보이는 곳마다 출처 JustWatch를 밝힐 것(TMDB 문서의 조건), 서비스 로고는 서비스마다 한 번 받아 `media_watch_logos`와 저장소(kind `service-logo`)에 두고 같은 보관 기한을 지킴. 시험은 가짜 공급자 `apps/api/src/test-support/fake-info-providers.ts`로만(실제 호출 금지).
- **미디어 한국어 제목(MyAnimeList)**: MyAnimeList에는 한국어 제목이 없어 Wikidata에서 MyAnimeList 번호로 찾고, 없으면 받은 제목 그대로(고르는 것은 `info/korean-title.ts`, 확실할 때만). TMDB는 거치지 말 것(오너 2027-01-01 — 셋을 함께 켜 쓰는 일이 적음), TMDB 결과는 TMDB 제목 그대로. 연동은 Wikidata 공급자(`wikidata`)와 따로 된 `mal-korean-title`(`info/service.ts`의 `MAL_KOREAN`)이라 MyAnimeList만 켜도 동작하고, 켜고 끄는 것은 그 연동의 멈춤(처음에는 켜짐). 관리자 화면에서는 둘 다 `within: 'mal'` — MyAnimeList 카드 안의 Wikidata 스위치 하나로 함께 켜고 끔 — 화면에는 `InfoStates.malKorean`으로 알림. "찾기"는 후보의 번호를 묶어 한 번에 묻고, 작품 추가 창은 적는 동안 더 묻지 않고 고른 뒤에만 찾음(`POST /info/korean-title`). 사용자가 적은 제목·별칭은 바꾸지 말 것.
- **미디어 작품 추가(검색부터)**: 화면 `frontend/MediaAdd.tsx`, 언제 물을지(기다렸다 보내기·한 번에 하나·늦은 답 버리기)와 고른 후보로 채우기는 `frontend/addSearch.ts`(시험 `backend/add-search.test.ts`), 서버 `POST /info/search-new`(`info/service.ts`의 `searchToAdd` — 같은 번호에 연결한 내 작품을 `workId`로 붙임, TMDB·MyAnimeList가 둘 다 꺼져 있거나 검색어가 내 별칭이면 밖으로 보내지 않고 `held`로 답함). 고른 후보에서는 종류·제목·첫 항목 종류와, 방영이 끝난 작품의 전체 화수(`POST /info/final-episodes`, 공급자의 `finalEpisodes` — TMDB는 시즌이 하나일 때만, 방영 중·모름·극장판은 안 채움)만 채움. 채운 화수는 사용자가 보고 저장하면 사용자가 적은 값이라 다시 받기·보관 기한과 상관없음(오너 2026-12-30). 나머지는 연결한 정보로만 둘 것. 목록 검색은 연결해 받은 원제로도 찾지만(`matchInfo`) `media.library`에서는 쓰지 말 것.
- **미디어 서비스 링크**: 서비스를 누르면 가는 곳은 `modules/media/types/ott.ts` 한 곳에서 정함(저장한 직접 링크 → 서비스 검색 → 첫 화면 → TMDB 순). 서비스 표(`OTT_SERVICES`)에 검색 주소를 넣는 것은 실제로 되는 것을 확인했을 때만, 확실하지 않으면 첫 화면. 직접 링크는 따로 표를 만들지 않고 `media_links`의 주소 도메인으로 알아봄. 라프텔은 넣은 링크만 — 서비스 화면을 자동으로 읽어 오지 말 것.
- **미디어 시리즈 구성**: 표 `media_series`·`media_series_items`(마이그레이션 `media/008_series.sql`) — 공급자마다 받은 그대로 두고, 같은 작품을 하나로 묶는 것은 읽을 때 `info/series-merge.ts`(순수 함수)가 확실할 때만 함. 받기는 `info/series.ts`(MAL 관련 작품은 요청 수·깊이 한도). 공급자 사이를 잇는 것은 Wikidata 관계(`info/wikidata.ts` `relatedItems` — 시즌·같은 원작의 극장판·MyAnimeList 번호)이고, 시리즈에 연결해도 극장판·외전이 나옴(TMDB는 요청 10번까지). 사용자가 직접 더한 작품은 `media_series_added`(20개까지). 더하기 창은 닫지 않고 여러 개를 이어서 더함(`frontend/seriesAdds.ts` — 누른 순서대로 하나씩 보내고 실패하면 그것만 되돌림), "추가됨"은 `WorkSeries.keys`(`types/series.ts`의 `seriesKeyOf` — 서버의 중복 판정과 같은 번호)로 봄. 받는 것만으로 작품·항목을 만들거나 고치지 말 것. 보관 기한·출처 표시는 작품 정보와 같음.
- **미디어 시리즈와 시청 기록 잇기**: 짝은 `media_series_pairs`(마이그레이션 `media/010_series_records.sql`)에 공급자 번호로 두고(카드는 다시 받을 때마다 새로 생김) `info/series-records.ts`에서만 다룸 — 저절로 잇는 것은 `autoPairs`가 확실할 때만, 사용자가 푼 짝(`[]`)은 다시 잇지 않음. 항목이나 시리즈 구성을 바꾸는 코드는 `syncPairs`를 부를 것. 받은 전체 회차는 짝에만 두고 항목의 `total_episodes`에 저절로 쓰지 말 것(작품 추가 창에서 사용자가 보고 저장한 것은 예외), 다 봐도 상태를 저절로 바꾸지 말고 물어보기만. 연결을 끊으면 짝만 지우고 시청 기록은 남김. 진행 계산은 `types/series.ts`(서버·화면 공용).
- **미디어 시작 화수**: 앞부분을 건너뛰고 N화부터 보는 것은 회차마다 `media_watch_runs.start_episode`(마이그레이션 `media/011_start_episode.sql`, NULL = 1화부터, 극장판은 없음). 확인은 `service.ts`의 `checkStart` 한 곳 — 본 기록이나 전체 화수보다 크면 거절하고 기록은 건드리지 않음. +1화·되돌리기는 이 값을 바꾸지 않고 그 아래로 내려가지 않음(되돌리면 "아직 안 봄"). 본 화수에는 건너뛴 화를 세지 말 것(`types/series.ts`의 `episodesOf`, 시리즈 진행의 `skipped`).
- **미디어 작품 상세 배치**: 어느 구역을 어느 칸에 둘지는 `frontend/detailLayout.ts`(순수 함수, 시험 `backend/detail-layout.test.ts`)가 정함 — 구역을 더하면 여기에 높이 어림도 넣을 것. 시리즈 구성은 늘 전체 폭.
- **미디어 정렬·원작 찾기**: 작품·도서 목록 정렬은 서버 `backend/sort.ts`(SQLite·PostgreSQL 결과가 같아야 함), 고른 값은 브라우저가 기억. 도서의 원제·글·그림(`media/009_book_origin.sql`)은 Wikidata "원작" 후보(`GET /works/:id/origins`)에서 사용자가 고르면 빈 칸만 채움. 미디어 화면 폭은 `moduleRegistry.tsx`의 `width: "wide"`(1760px).
- **버전**: 원본은 루트 `package.json` 하나, 바꿀 때는 `pnpm version:set <버전>`(`scripts/version.js` — apps·packages에 똑같이, 다르면 시험 실패). 기본 모듈은 `module.json`에 각자 버전. 앱 버전 읽기·비교·범위 확인은 `apps/api/src/version.ts`(`semver`)만 쓸 것 — 글자로 비교하지 말 것. 채널 표기 규칙은 README "버전과 채널".
- **SQLite**: `SqliteProvider`가 `$n` 파라미터·boolean 변환·BOOLEAN 열 true/false·트랜잭션 차례를 맡고, 마이그레이션 러너가 SQLite에서 `ADD COLUMN IF NOT EXISTS`를 흉내 냄. 새 SQL은 PostgreSQL·SQLite 둘 다 되게 쓰고 `sqlite-compat.test.ts`(모듈)처럼 두 DB 결과를 비교할 것.

### packages/core

- `auth/` — TOTP, JWT, admin PIN, 비밀번호 복구 계약. 비밀번호·관리자 PIN 해시는 `bcryptjs`(`auth/services/password.ts`·`admin-pin-service.ts`, Argon2 아님)
- `db/` — DB provider 추상 인터페이스 + 마이그레이션. 실제로 동작하는 것은 PostgreSQL·SQLite뿐. Supabase·MongoDB는 이후 목표이고 지금은 "not yet implemented" 뼈대(`db/providers/supabase.ts`·`mongodb.ts`, 볼트 결정 #24)
- `types/` — API·User·Module·Integration 공통 타입
- `utils/` — 날짜·포맷·검증·암호화

### packages/controls

TypeScript 계약(`ControlDescriptor`, `CONTROL_DESCRIPTORS`)과 P0/P0.5 React 컴포넌트(`packages/controls/src/components/`)가 있음. 다크 모드 CSS 토큰 시스템 기반. Control 목록·계획은 볼트의 `Fieldstack Project\v2_FINANCIAL-LEDGER\ui\03-control-backlog.md`(원래 계획, 제자리에서 고쳐 쓰는 중)에 있음.

- **아이콘**: `<Icon name="..." />`만 쓸 것. 이름 → 그림 표는 `packages/controls/src/icons.ts` 한 곳(지금 그림은 Lucide, ISC 전문은 `apps/web/public/licenses/`) — 새 아이콘도, 나중에 직접 만든 그림으로 바꾸는 것도 이 파일에서만. 크기(`sm` 14·`md` 16·`lg` 18·`xl` 28)와 선 굵기는 `global.css`의 `--icon-*`. 아이콘만으로 뜻을 전하면 `label`(또는 단추의 `aria-label`)을 줄 것. 화면 코드·문구에 이모지나 ✓ ✕ → 같은 기호를 아이콘처럼 쓰거나 `lucide-react`를 직접 부르면 `apps/web/test/icons.test.ts`가 막음.
- **도움말 (i)**: 설정 항목의 자세한 설명은 이름 옆 `InfoTip`(마우스·키보드·누르기 모두 됨)에 — `FormField`·`Card`의 `info`, 웹의 `SettingsRow`·`SwitchRow`의 `info`로 넣음. 항목 아래에는 짧은 한 줄만, 꼭 알아야 하는 경고는 (i)에 숨기지 말 것. `<label>`이나 제목 태그 안에 넣지 말 것. 켜고 끄는 줄은 `apps/web/src/components/SwitchRow.tsx`.
- **떠 있는 것**: Menu·Tooltip은 브라우저의 맨 위 층(Popover)에 띄우고 자리는 `floating.ts`. Esc 차례는 Modal·Drawer·Menu가 `modal-stack.ts`를 함께 씀. 창의 초점(열면 안으로, Tab은 안에서만, 닫으면 연 자리로)은 Modal·Drawer가 함께 쓰는 `use-dialog.ts` 한 곳. 사용자가 닫을 수 없는 창은 `onClose`를 비우지 말고 `dismissible={false}`(닫기 단추가 없어짐). `ToastProvider`는 `main.tsx` 맨 바깥에 하나. 단추의 `+`·`←`도 문구(JSON)가 아니라 아이콘으로.

### 스타일

- 디자인 값은 `apps/web/src/styles/global.css` 한 곳(색·글꼴·글자 크기·간격·모서리·그림자). 색은 Radix Colors 3.0.0(강조 Iris, 회색 Slate, 상태 Green·Amber·Red·Blue), 이름은 쓰임새로 지음. CSS에 색을 직접 적지 말 것.
- **테마 × 모드**: `<html>`의 `data-theme`(`fieldstack`·`high-contrast`)과 `data-mode`(`light`·`dark`). "시스템 따르기"는 `apps/web/src/lib/theme.ts`가 light·dark로 풀어 줌. 같은 규칙의 `apps/web/public/theme-init.js`가 첫 화면 전에 먼저 붙임 — 둘을 함께 고칠 것. 서버 값은 `users.theme`(모드)·`users.theme_name`(테마, 마이그레이션 021), API는 `theme`·`themeName`. 새 색 이름은 네 묶음 모두에 넣을 것.
- **글자 대비**: 글자색은 어느 바탕에서든 4.5(고대비 7) 이상 — `apps/web/test/tokens.test.ts`가 값·없는 이름·직접 적은 색을 확인.
- **글꼴**: Pretendard(92조각)와 JetBrains Mono를 `apps/web/src/styles/fonts/`에 함께 담음(OFL 전문은 `apps/web/public/licenses/`, CDN 금지). 숫자·영문도 Pretendard, `--font-mono`는 경로·로그·코드에만. 그냥 `monospace`는 윈도우에서 `\`를 `₩`로 보여 주므로 쓰지 말 것. 글꼴은 서비스 워커가 미리 받지 않음(`pwa/sw-build.ts`).
- `<html lang>`은 `i18n/index.ts`가 지금 언어로 바꿈.
- Tailwind는 쓰지 않음 — 화면(View)별 CSS 파일 + `global.css` CSS 변수(볼트 결정 #25, 지금은 넣지 않기로 정함).

**CSS 변수명 — 반드시 `global.css` 기준을 사용할 것. `--fs-*` 접두사는 존재하지 않음.**

| 용도 | 변수명 |
|------|--------|
| 배경 (화면 바탕) | `--bg` |
| 배경 (카드/서피스) | `--bg-surface` |
| 배경 (보조/elevated) | `--bg-elevated` |
| 배경 (호버) | `--bg-hover` |
| 배경 (창·메뉴·알림) / 창 뒤 막 | `--bg-overlay` / `--backdrop` |
| 도움말 말풍선 (바탕 / 글자 / 테두리) | `--bg-tooltip` / `--on-tooltip` / `--tooltip-border` |
| 테두리 / 줄 사이 | `--border` / `--border-subtle` |
| 테두리 (입력 칸·체크 상자) | `--border-strong` |
| 텍스트 (기본 / 보조) | `--text` / `--text-muted` (더 흐린 글자색은 없음) |
| 강조색 (글자·아이콘·테두리) | `--accent` |
| 강조색 (채운 단추, 위 글자) | `--accent-solid` `--accent-solid-hover` / `--on-accent` |
| 강조색 (옅은 바탕, 그 테두리) | `--accent-subtle` / `--accent-border` |
| 상태 글자 | `--ok` `--warn` `--err` `--info` |
| 상태 바탕 / 테두리 | `--ok-subtle` / `--ok-border` (warn·err·info도 같음) |
| 위험 (채운 단추, 위 글자) | `--err-solid` / `--on-err` |
| 초점 표시 | `--focus-ring` |
| 글꼴 / 글자 크기 | `--font-sans` `--font-mono` / `--font-size-caption`(12) `-small`(13) `-body`(14) `-heading`(16) `-title`(20) `-display`(28) |
| 간격 (숫자 × 4px) | `--space-1` … `--space-12` |
| 모서리 | `--radius-sm`(6) `--radius-control`(8) `--radius-card`(12) `--radius-sheet`(16) |
| 누르는 것의 높이 | `--control-height-sm` `--control-height` `--control-height-lg` `--field-height` |
| 그림자 (떠 있는 것만) | `--shadow-sm` `--shadow-md` `--shadow-lg` |

> `--primary`·`--accent-hover`·`--text-faint`는 저장소 밖 모듈용으로만 남긴 예전 이름 — 저장소 안에서는 쓰지 말 것(시험이 막음).

> ⚠️ `--fs-border`, `--fs-text-primary`, `--fs-bg-secondary` 등 `--fs-` 접두사 변수는 정의되어 있지 않아 항상 빈 값으로 처리됨. 절대 사용 금지.

---

## Code Conventions

- **TypeScript strict** — `any`, `@ts-ignore`, `@ts-expect-error` 사용 금지.
- **Import 순서**: 외부 라이브러리 → `@fieldstack/*` 내부 패키지 → 상대 경로. `import type` 사용.
- **Prettier**: `printWidth: 100`, `singleQuote: true`, `trailingComma: all`.
- **명명**: 컴포넌트 PascalCase, 훅 `use` + camelCase, 서비스 camelCase, 상수 UPPER_SNAKE_CASE, API 라우트 kebab-case.
- **화면 문구**: 쉬운 한국어로 짧게, 안내는 "~하세요". 한 가지는 한 가지 말로만 부름 — 쓰지 않는 말과 대신 쓸 말은 `apps/web/test/wording.test.ts`의 표(ko·en 번역 파일을 확인, 예외도 거기에 까닭과 함께).
- **검증**: Zod 우선.
- **모듈 간 의존성 금지**: 모듈끼리 직접 import 불가, Event Bus 경유.

---

## Key Docs

기존 `docs/` 폴더는 저장소에서 빠졌고 문서는 옵시디언 볼트(`D:\5. Development\A. Project\Fieldstack-Project\Fieldstack Project\`)로 옮겨졌습니다.

- `README.md` (볼트 맨 위) — 볼트 안내: 읽는 순서와 규칙
- `Current_Plan.md` — **유일한 기준 문서**: 목표·원칙·현재 상태·리팩토링 단계와 완료 기준·열린 질문·문서 운영 규칙(7장)
- `Fieldstack_Refactoring_Claude.md` — 리팩토링 요청서 (읽기만, 수정 금지). 참고 자료이며 절대 기준이 아님 — 요청서와 오너 결정이 다르면 오너 결정을 따름
- `v2_FINANCIAL-LEDGER/` — 원래 계획이자 설계 문서, 지금 코드에 맞게 제자리에서 고쳐 쓰는 중 (예: `architecture/01-decisions.md` 결정 목록, `technical/00-tech-stack.md` 기술 스택)
- `history/` — 끝난 기록만(끝난 리팩토링 단계 기록, `legacy_archive/`, 예전 `TODO.md`). 고치지 않음
- `AGENTS.md` (이 저장소) — 추가 코드 스타일 및 아키텍처 가이드라인
