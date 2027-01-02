import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// 화면 문구의 용어집 — 한 가지를 두 가지 말로 부르지 않게, 쓰지 않기로 한 말이 번역 파일에 다시 들어오면 알린다.
// 왼쪽은 쓰지 않는 말, 오른쪽은 대신 쓸 말. 예외는 ALLOWED 에 까닭과 함께 적는다.

const root = fileURLToPath(new URL("../../../", import.meta.url));
const FILES = ["apps/web/src/i18n", "modules/ledger/frontend", "modules/subscription/frontend", "modules/media/frontend"];

const KO: [RegExp, string][] = [
  [/메인 허브|메인 화면|워크스페이스/, "홈"],
  [/개인 설정/, "설정"],
  [/관리 화면|관리 상태|콘솔/, "관리자"],
  [/마켓(?!플레이스)/, "마켓플레이스"],
  [/모듈 레지스트리|설치된 모듈/, "모듈"],
  [/정기 구독/, "구독"],
  [/미디어 기록/, "미디어"],
  [/외부 API 연동|외부 연결/, "외부 API · 연동"],
  [/묶음|되살리|되살립/, "백업 · 복원"],
  [/터널/, "리버스 프록시"],
  [/로그인과 보안/, "보안 설정"],
  [/싱글 사인온/, "외부 계정 로그인"],
  [/초대 토큰/, "초대 링크 · 비밀번호 설정 토큰"],
  [/시크릿|비밀값/, "비밀 키"],
  [/지우|지웁|지웠|지운|제거/, "삭제 · 빼기"],
  [/고치|고쳤|고친|고칩|편집/, "수정"],
  [/바꾸기/, "변경"],
  [/더하기|더하세|더했|더합/, "추가"],
  [/넣|적어|적으|적은|적기|적었/, "입력 · 추가"],
  [/고르|골라|골랐|고른|고름/, "선택"],
  [/연결 끊|연결을 끊|연결 풀|연결을 풀/, "연결 해제"],
  [/연결 시험|연결 테스트/, "연결 확인"],
  [/활성화|비활성|꺼진 계정/, "켜기 · 끄기 · 사용 중지"],
  [/멈춤|막힘|막혔/, "일시 중지 · 잠김"],
  [/저절로/, "자동으로"],
  [/새로 고침|다시 불러오기|새로 읽기/, "새로고침"],
  [/잠시 후/, "잠시 뒤"],
  [/모름/, "미상"],
  [/결제수단|수취 수단/, "결제 수단"],
  [/(^|[^미])분류|카테고리 없음/, "카테고리 · 미분류"],
  [/히스토리/, "변경 기록"],
  [/컬럼|[0-9}]행/, "열 · 줄"],
  [/회차/, "화 · 번째 시청"],
  // 글쓰기 규칙
  [/해주세요|해 주세요|어 주세요|시겠습니까|시겠어요|어요\.|아요\./, "~하세요 · ~할까요?"],
  [/을\(를\)|를\(을\)|이\(가\)|은\(는\)|\(으\)로/, "조사를 붙이지 않는 문장"],
  [/\.\.\./, "…"],
];

const EN: [RegExp, string][] = [
  [/\bworkspaces?\b|main hub/i, "Home"],
  [/admin console|module registry|installed modules/i, "Admin · Modules"],
  [/recurring subscriptions?/i, "Subscriptions"],
  [/media log/i, "Media"],
  [/sign-in and security/i, "Security"],
  [/\btunnels?\b/i, "reverse proxy"],
  [/invite tokens?/i, "invite link · password setup token"],
  [/\bactivate|\bdeactivate/i, "turn on · turn off"],
  [/\bplease\b|successfully/i, "짧은 문장"],
  [/\.\.\./, "…"],
];

/** 그 자리에서는 맞는 말 */
const ALLOWED: { key: RegExp; word: RegExp; why: string }[] = [
  { key: /^setup\.welcome\.code/, word: /콘솔/, why: "서버를 실행한 터미널을 가리킴" },
  { key: /^controls\.clearSearch$/, word: /지우/, why: "적던 검색어를 비우는 단추 — 데이터를 삭제하지 않음" },
  { key: /^adminSecurity\./, word: /싱글 사인온/, why: "관리자 설정은 공급자 문서와 같은 이름을 씀" },
  { key: /^adminSecurity\.lastLoginMethod$/, word: /활성/, why: "오너가 정한 문구" },
  { key: /^adminAudit\.(category|allCategories)$/, word: /분류/, why: "감사 로그의 동작 종류 — 모듈의 카테고리가 아님, 원래 말" },
  { key: /^adminStatus\.ext\.tunnel$/, word: /tunnel/i, why: "상품 이름 Cloudflare Tunnel" },
];

function flat(node: unknown, path = ""): [string, string][] {
  if (typeof node === "string") return [[path, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) => flat(v, path ? `${path}.${k}` : k));
}

const read = (dir: string, lang: string) =>
  flat(JSON.parse(readFileSync(`${root}${dir}/locales/${lang}.json`, "utf8")) as unknown);

const allowed = (key: string, found: string) => ALLOWED.some((a) => a.key.test(key) && a.word.test(found));

function offenders(dir: string, lang: string, banned: [RegExp, string][]): string[] {
  return read(dir, lang).flatMap(([key, text]) =>
    banned.flatMap(([word, instead]) => {
      const found = word.exec(text)?.[0];
      return found && !allowed(key, found) ? [`${dir} ${lang} ${key}: "${found}" → ${instead}`] : [];
    }),
  );
}

describe("화면 문구의 용어집", () => {
  it.each(FILES)("%s 한국어에 쓰지 않기로 한 말이 없다", (dir) => {
    expect(offenders(dir, "ko", KO)).toEqual([]);
  });

  it.each(FILES)("%s 영어에 쓰지 않기로 한 말이 없다", (dir) => {
    expect(offenders(dir, "en", EN)).toEqual([]);
  });

  it.each(FILES)("%s 한국어와 영어에 같은 열쇠와 변수가 있다", (dir) => {
    const vars = (text: string) => [...new Set(text.match(/\{\{\s*\w+/g) ?? [])].map((v) => v.replace(/\W/g, "")).sort();
    const ko = new Map(read(dir, "ko"));
    const en = new Map(read(dir, "en"));
    expect([...ko.keys()].filter((k) => !en.has(k))).toEqual([]);
    expect([...en.keys()].filter((k) => !ko.has(k))).toEqual([]);
    // _one 은 "1개"를 낱말로 쓸 수 있어 변수를 빼도 됨
    const differ = [...ko].filter(([k, text]) => !k.endsWith("_one") && String(vars(text)) !== String(vars(en.get(k) ?? "")));
    expect(differ.map(([k]) => k)).toEqual([]);
  });
});
