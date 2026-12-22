import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── 시험 전후: 실제 홈의 .fieldstack 확인 ────────────────────────
//
// 시험은 임시 데이터 폴더만 쓴다 (vitest-setup.ts가 홈도 임시 폴더로 바꿈). 시험 전에 없던
// 실제 홈의 .fieldstack이 시험 뒤에 생겼으면 어느 시험이 실제 홈에 쓴 것이므로 전체를 실패로 알린다.
// (이 확인은 시험 프로세스 밖에서 돌므로 os.homedir()가 실제 홈이다)

export default function setup(): () => void {
  const real = path.join(os.homedir(), '.fieldstack');
  const existedBefore = fs.existsSync(real);
  return () => {
    if (!existedBefore && fs.existsSync(real)) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(real);
      } catch {
        names = [];
      }
      throw new Error(
        `시험이 실제 홈 폴더에 데이터를 썼습니다: ${real} (${names.join(', ') || '빈 폴더'}). ` +
          '원인이 된 시험을 찾아 고친 뒤 이 폴더를 지우세요 (시험은 임시 데이터 폴더만 써야 합니다).',
      );
    }
  };
}
