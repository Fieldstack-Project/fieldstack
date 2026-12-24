"use strict";
// ── 제목·별칭 검색용 정규화 ─────────────────────────────────────────
//
// 어느 제목(한·일·영)·별칭·항목 제목으로 찾아도 같은 작품이 나오게, 저장할 때와 찾을 때 같은 규칙으로 바꾼다.
// - 유니코드 NFKC (전각 영문·숫자 → 반각, 반각 가타카나 → 전각)
// - 대소문자 무시 (소문자로)
// - 띄어쓰기·문장 부호·기호를 모두 뺌 → '진격의 거인' = '진격의거인', 'Re:Zero' = 'rezero'
// - 가타카나 → 히라가나 ('シンゲキ' = 'しんげき')
// 저장: 정규화한 제목마다 '|'로 이은 search_key. 찾기: search_key LIKE '%<정규화한 검색어>%'.
// 검색어에는 '|'·'%'·'_'가 남지 않으므로(기호로 빠짐) 제목 경계를 넘거나 LIKE 와일드카드가 되지 않는다.
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeSearch = normalizeSearch;
exports.buildSearchKey = buildSearchKey;
function normalizeSearch(input) {
    if (!input)
        return '';
    return input
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
        .replace(/[^\p{L}\p{N}]/gu, '');
}
/** 여러 제목 → search_key ('|'로 이음, 빈 것·같은 것 뺌) */
function buildSearchKey(titles) {
    const seen = new Set();
    for (const t of titles) {
        const n = normalizeSearch(t);
        if (n)
            seen.add(n);
    }
    return seen.size > 0 ? `|${[...seen].join('|')}|` : '';
}
