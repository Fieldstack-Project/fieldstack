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

- 지금 코드에 있는 것: 기본 인증(이메일·비밀번호, TOTP 2단계 인증, 관리자 PIN), 설치 마법사, 모듈 시스템, **가계부(Ledger)**·**구독 관리(Subscription)** 모듈
- 다음 작업: 새로 설치해도 돌아가는 최소 기준, 데이터 위치 정리, Docker 배포, 기존 설치 이전
- 진행률 표는 더 이상 여기서 관리하지 않습니다. 현재 계획·단계·완료 기준은 저장소 밖의 기준 문서 한 곳에서 관리합니다:
  `D:\5. Development\A. Project\Fieldstack-Project\Fieldstack Project\Current_Plan.md`

---

## 기술 스택

| 레이어 | 기술 |
| ------ | ---- |
| 프론트엔드 | React 19, Vite, TypeScript (strict) |
| 백엔드 | Node.js, Express 5, tsx |
| 데이터베이스 | PostgreSQL (1순위) · SQLite (`better-sqlite3`) |
| 인증 | JWT, TOTP 2FA, Argon2id |
| 국제화 | i18next · react-i18next (ko / en) |
| 스케줄러 | node-cron (DB 로그 포함 Core Scheduler) |
| 환율 | Frankfurter API (DB 캐시) |
| 모노레포 | pnpm workspaces |
| 테스트 | Vitest |
| UI 컴포넌트 | `@fieldstack/controls` (내부 패키지), Storybook |
| 스타일링 | CSS 커스텀 프로퍼티 (디자인 토큰 시스템) |
| 터널링 | Cloudflare Tunnel (Quick / Named) |

---

## 시작하기

> **운영 배포 가이드는 배포 리팩토링(Docker·설치 정리) 후 공개됩니다.**<br>
> 그 전까지는 아래 방법으로 로컬 개발 환경에서 실행할 수 있습니다.

### 로컬 개발 환경

```bash
# Node.js 22 이상, pnpm 11 필요 (package.json에 버전 고정 — `corepack enable`로 맞출 수 있음)
git clone https://github.com/fieldstack-project/fieldstack.git
cd fieldstack
pnpm install

# PostgreSQL 실행 (Docker 필요)
docker-compose up -d

# 개발 서버 실행 (web + api 병렬)
pnpm dev              # web + api 병렬 (설치 마법사 포함)
# → Web:  http://localhost:5173
# → API:  http://localhost:3000

# Storybook (UI 컴포넌트 확인)
pnpm storybook        # http://localhost:6007

# 빌드·검사 (CI와 같은 명령)
pnpm build            # core → controls → web → api(+모듈) → 웹 빌드를 apps/api/public에 복사
pnpm typecheck        # 빌드 뒤에 실행 (패키지를 dist/에서 찾음)
pnpm test
```

미리 만들어진 개발용 계정은 없습니다. 첫 관리자 계정은 설치 마법사에서 만듭니다.

---

## 문서

📚 [공식 문서](https://docs.fieldstack.dev) (준비 중)<br>
🏪 [마켓플레이스](https://marketplace.fieldstack.dev) (준비 중)<br>
💬 [커뮤니티 디스코드](https://discord.gg/5m4aHKmWgg)

---

## 라이선스

MIT 라이선스 - 자세한 내용은 [LICENSE](LICENSE)를 확인하세요.

**Copyright © 2026 Fieldstack Project Contributors**<br>
**개발 및 유지관리: PSquare DIVISION**
