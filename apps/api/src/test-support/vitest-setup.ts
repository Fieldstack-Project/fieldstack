import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── 시험 전체: 실제 홈 폴더에 쓰지 않게 ─────────────────────────
//
// 데이터 폴더를 정하지 않은 코드(예: 시험 정리 뒤 설정을 비운 상태에서 늦게 끝난 설치가 getSettings()를 부름)는
// 기본값인 "사용자 홈/.fieldstack"을 쓴다. 시험 프로세스마다 홈(HOME·USERPROFILE)을 임시 폴더로 바꿔 두어
// 그런 경우에도 실제 홈(C:\Users\<사용자>\.fieldstack, ~/.fieldstack)에는 절대 쓰지 않게 한다.
// (실제 홈에 생겼는지는 global-setup.ts가 시험 전후로 확인해 실패로 알린다.)

const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-test-home-'));
process.env['HOME'] = fakeHome;
process.env['USERPROFILE'] = fakeHome;
process.env['FIELDSTACK_TEST_FAKE_HOME'] = fakeHome;
