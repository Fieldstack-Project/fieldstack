import zlib from 'node:zlib';

// ── 가짜 노션 내보내기 (미디어 가져오기 시험용) ─────────────────────────
//
// 실제 "Markdown & CSV" 내보내기의 구조만 본떴다 — 제목·후기·링크·ID 는 모두 지어낸 것이다.

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 파일 이름 → 내용 으로 ZIP 하나 (UTF-8 이름, deflate) */
export function makeZip(files: Record<string, string | Buffer>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBuf.length, 22);
    const head = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, nameBuf]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, tail, nameBuf]));
    local.push(head, packed);
    offset += head.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dir, end]);
}

export const PAGE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DB_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
export const BOOK_ID = 'cccccccccccccccccccccccccccccccc';
export const ROW_IDS = ['1', '2', '3', '4'].map((c) => c.repeat(32));

export interface FakeOptions {
  /** 첫 기록(별빛 우체국)의 후기 */
  review?: string;
  /** 첫 기록의 시청 여부 */
  status?: string;
  /** 첫 기록의 나무위키 주소 */
  wiki?: string;
  /** 고양이 탐정단의 도서 보유 상태 */
  books?: string;
  /** 데이터베이스 첫 행의 본문 */
  rowBody?: string;
}

const table = (rows: [string, string][]): string => {
  const [head, ...rest] = rows.map(([k, v]) => `    | **${k}** | ${v} |`);
  return ['', head, '    | --- | --- |', ...rest, ''].join('\n');
};

function mainPage(o: FakeOptions): string {
  return `# 가짜 시청 기록

기록을 적어 두는 페이지입니다.

# 목차

[애니메이션 부분](#a)

[1. 별빛 우체국 (星あかり郵便局 / Starlight Post)](#a1) **[ TOP Pick ] [ 1기 END ] [ 2기 END ] [ 3기 WAIT ] [ Episode ✅ ] [ Book(e-book) 🏷️ ]**

[2. 고양이 탐정단](#a2) **[ Middle Pick ] [ 1기 END ]**

[3. 구름 위 정원](#a3) **[ 1기 END ]**

[4. 모래시계 기사](#a4) **[ 1기 END ] [ 2기 END ] [ Book(e-book) 🏷️ ]**

[애니메이션 영화 부분](#b)

[1. 별빛 우체국 극장판](#b1)

# 애니메이션 부분

1. **별빛 우체국**
    - :: 발행 상황 ::
        - [별빛 우체국 도서 DB](fake/%EB%B3%84%20${BOOK_ID}.csv)
${table([
  ['후기 / 의견', o.review ?? '편지를 배달하는 장면이 오래 남았다.<br>마지막 화가 특히 좋았다.'],
  ['시청 여부', o.status ?? '2기까지 완주, 3기 대기'],
  ['에피소드 보유 상태', '✅│1기 전체 구매'],
  ['도서 보유 상태', '✅│(도서) 소설 1~3권 보유'],
  ['위키', `[나무위키](${o.wiki ?? 'https://wiki.example.test/starlight'})`],
  ['스트리밍', '가짜티비 │ [자막](https://ott.example.test/1) / [더빙](https://ott.example.test/2)'],
])}
2. **고양이 탐정단**
${table([
  ['후기 / 의견', '가볍게 보기 좋다. 쿨마다 범인이 뻔한 것은 아쉽다.'],
  ['시청 여부', '1기 완주 (N회차 다시 봄)'],
  ['도서 보유 상태<br>(ebook 포함)', o.books ?? '✅│(도서) 총 8권 중 2권 보유 / 소설 앤솔로지 2권(JP) 중 0권<br>　 │(ebook) 총 8권 중 1권 보유'],
])}
3. **구름 위 정원**
${table([
  ['후기 / 의견', '-'],
  ['시청 여부', '잘 모르겠음'],
  ['도서 보유 상태', '❌│(도서) 총 -권 중 0권 보유<br>　 │(ebook) 총 -권 중 0권 보유'],
])}
4. **모래시계 기사**
${table([
  ['후기 / 의견', '검술 장면은 좋은데 이야기가 느리다.'],
  ['시청 여부', '1기 :: 2회차 시청 / 2기 :: 일부만 시청'],
])}
# 애니메이션 영화 부분

1. **별빛 우체국 극장판**
${table([
  ['후기 / 의견', '극장에서 봐서 다행이다. 소리가 좋았다.'],
  ['시청 여부', '03. 02 시사회'],
])}
# 시청 예정

- 고양이 탐정단 시리즈
    - **[ 2기 END ]**
- 달 아래 온실
    - **[ 1기 END ]**

# 작성 제외 목록

- 가짜 제외 작품

# 도서 목록

- 가짜 만화책
    - 만화책 1~2권 보유중
    - 가짜코믹스임
- 달 아래 온실
    - 라노벨 / 발매 시작
`;
}

const CSV = `이름,상태,시작일,완료일,회차,본 화,전체 화수,후기
파도 소리 2기,완료,2025년 1월 3일,2025년 2월 1일,2,12,12,짧은 감상
파도 소리 3기,시청 중,2025년 13월 40일,,N회차,5,,
이름만 있는 작품,,,,,,,
모래시계 기사,완료,,03. 02,,,,
`;

const BOOK_CSV = `이름,e북 여부,도서 분류,비고,일본 발매일,한국 발매일
본편 - 1권,Yes,코믹스,,2023년 1월 5일,2024년 5월 1일
본편 - 2권,Yes,코믹스,,2023년 6월 5일,2024년 9월 1일
본편 - 3권,No,코믹스,국내 미정,2024년 1월 5일,
앤솔로지 - 1권,No,코믹스,국내 미정,2024년 2월 5일,
겨울 편지,No,소설,국내 미정,2024년 3월 5일,
,No,,,,
`;

function files(o: FakeOptions): Record<string, string | Buffer> {
  const rows: [string, string][] = [
    ['파도 소리 2기', `상태: 완료\n완료일: 2025년 2월 1일\n\n${o.rowBody ?? '하위 페이지에 길게 적은 후기.\n\n둘째 문단.'}`],
    ['파도 소리 3기', '상태: 시청 중\n'],
    ['이름만 있는 작품', ''],
    ['모래시계 기사', '상태: 완료\n'],
  ];
  return {
    [`가짜 시청 기록 ${PAGE_ID}.md`]: mainPage(o),
    [`가짜 시청 기록/애니 기록 ${DB_ID}.csv`]: CSV,
    [`가짜 시청 기록/애니 기록 ${DB_ID}_all.csv`]: `\uFEFF${CSV}`,
    ...Object.fromEntries(rows.map(([t, body], i) => [`가짜 시청 기록/애니 기록/${t} ${ROW_IDS[i]}.md`, `# ${t}\n\n${body}`])),
    [`가짜 시청 기록/별빛 우체국 도서 DB ${BOOK_ID}_all.csv`]: BOOK_CSV,
    [`가짜 시청 기록/잡담 ${'d'.repeat(32)}.md`]: '# 잡담\n\n시청 기록이 아닌 글.\n',
    '가짜 시청 기록/그림.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  };
}

/** 바깥 ZIP 안에 조각 ZIP 이 든 실제 모양 그대로 */
export function fakeNotionExport(o: FakeOptions = {}): Buffer {
  return makeZip({ 'ExportBlock-00000000-0000-0000-0000-000000000000-Part-1.zip': makeZip(files(o)) });
}
