import fs from 'node:fs';
import { createRequire } from 'node:module';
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

// ── 시험에서만: 비밀번호·PIN 해시를 싸게 ───────────────────────────
//
// 운영은 bcrypt 비용 12다(core auth/services). 순수 JS라 한 번에 수백 ms 동안 CPU를 쓰는데, 설치부터 하는 시험이
// 많아 전체를 함께 돌리면 CPU가 모자라 상관없는 시험까지 5초 제한에 걸렸다.
// 방식(bcrypt)과 저장 모양은 그대로 두고 비용만 최소(4)로 낮춘다. 비교는 해시에 적힌 비용을 따르므로 저절로 빨라진다.

type HashArgs = [raw: string, roundsOrSalt: number | string, ...rest: unknown[]];
type Bcrypt = { hash(...args: HashArgs): unknown };
const corePackage = path.resolve(__dirname, '..', '..', '..', '..', 'packages', 'core', 'package.json');
const bcrypt = createRequire(corePackage)('bcryptjs') as Bcrypt;
const realHash = bcrypt.hash.bind(bcrypt);
// compare()도 안에서 hash(값, salt, 콜백)을 부르므로, 비용(숫자)을 준 경우만 바꾸고 나머지 인자는 그대로 넘긴다
bcrypt.hash = (raw, roundsOrSalt, ...rest) => realHash(raw, typeof roundsOrSalt === 'number' ? 4 : roundsOrSalt, ...rest);
