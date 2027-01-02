// 컨트롤 안에 들어 있는 짧은 문구(닫기·검색·페이지 등).
// controls 패키지는 i18n 라이브러리를 모르므로, 앱이 언어를 바꿀 때 setControlLabels()로 넘겨 준다.
// 기본값은 한국어 (Storybook·앱이 아직 넘기기 전).

export interface ControlLabels {
  close: string;
  closeNotification: string;
  clearSearch: string;
  loading: string;
  /** 점 세 개 메뉴 단추 */
  more: string;
  /** 이름 옆 (i) 단추 */
  info: (about: string) => string;
  pinInput: string;
  otpDigit: (position: number) => string;
  showPassword: string;
  hidePassword: string;
  strength: { weak: string; fair: string; strong: string };
  table: {
    searchPlaceholder: string;
    searchLabel: string;
    region: string;
    empty: string;
    noMatch: (query: string) => string;
    count: (count: string) => string;
    rows: string;
    pageSize: string;
    first: string;
    prev: string;
    next: string;
    last: string;
  };
  steps: {
    position: (current: number, total: number) => string;
    done: string;
    current: string;
  };
}

const DEFAULT_LABELS: ControlLabels = {
  close: '닫기',
  closeNotification: '알림 닫기',
  clearSearch: '검색어 지우기',
  loading: '불러오는 중',
  more: '더 보기',
  info: (about) => `${about} 설명`,
  pinInput: 'PIN 입력',
  otpDigit: (n) => `OTP ${n}번째 자리`,
  showPassword: '비밀번호 표시',
  hidePassword: '비밀번호 숨기기',
  strength: { weak: '약함', fair: '보통', strong: '강함' },
  table: {
    searchPlaceholder: '검색',
    searchLabel: '표 검색',
    region: '데이터 표',
    empty: '데이터가 없습니다.',
    noMatch: (q) => `"${q}"에 해당하는 결과가 없습니다.`,
    count: (n) => `${n}개`,
    rows: '개씩 보기',
    pageSize: '한 쪽에 볼 개수',
    first: '첫 페이지',
    prev: '이전 페이지',
    next: '다음 페이지',
    last: '마지막 페이지',
  },
  steps: {
    position: (c, t) => `${c}/${t} 단계`,
    done: '(완료)',
    current: '(현재)',
  },
};

let current: ControlLabels = DEFAULT_LABELS;

/** 앱이 언어를 정하거나 바꿀 때 부른다. 주지 않은 항목은 기본값(한국어)을 쓴다. */
export function setControlLabels(next: Partial<ControlLabels>): void {
  current = {
    ...DEFAULT_LABELS,
    ...next,
    strength: { ...DEFAULT_LABELS.strength, ...next.strength },
    table: { ...DEFAULT_LABELS.table, ...next.table },
    steps: { ...DEFAULT_LABELS.steps, ...next.steps },
  };
}

export function controlLabels(): ControlLabels {
  return current;
}
