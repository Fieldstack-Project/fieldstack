import crypto from 'node:crypto';
import fs from 'node:fs';

import { log } from '../middleware/logger';
import { PRIVATE_FILE_MODE, writeFileAtomic } from './data-paths';
import type { Settings } from './settings';

// ── 로그인 토큰 서명 키 ─────────────────────────────────────────
//
// 환경변수 JWT_SECRET·JWT_REFRESH_SECRET이 있으면 그 값, 없으면 <데이터 루트>/jwt.key.
// jwt.key는 앱을 처음 시작할 때 무작위로 만들고 소유자만 읽게(0600) 저장한다. 다시 켜도 같은 값을 써서 로그인이 풀리지 않는다.
// 파일을 잃으면 새로 만들고, 그때는 모두 다시 로그인하면 된다 (데이터·비밀번호와는 상관없음).

export interface JwtSecrets {
  access: string;
  refresh: string;
}

const HEX_64 = /^[0-9a-f]{64}$/i;

/** 파일 내용 → 두 키. 모양이 다르면 null */
export function parseJwtKeyFile(text: string): JwtSecrets | null {
  const values = new Map(
    text
      .split(/\r?\n/)
      .map((line) => line.split('=', 2).map((x) => x.trim()) as [string, string?])
      .filter((x): x is [string, string] => x[1] !== undefined),
  );
  const access = values.get('JWT_SECRET') ?? '';
  const refresh = values.get('JWT_REFRESH_SECRET') ?? '';
  return HEX_64.test(access) && HEX_64.test(refresh) ? { access, refresh } : null;
}

/** 지금 파일의 키 (없거나 모양이 다르면 null). 읽을 권한이 없으면 던진다 — 새로 만들어 덮어쓰지 않게 */
export function readJwtKeyFile(file: string): JwtSecrets | null {
  try {
    return parseJwtKeyFile(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function resolveJwtSecrets(settings: Pick<Settings, 'jwtSecret' | 'jwtRefreshSecret' | 'paths'>): JwtSecrets {
  const access = settings.jwtSecret.value;
  const refresh = settings.jwtRefreshSecret.value;
  if (access !== undefined && refresh !== undefined) return { access, refresh };
  const file = settings.paths.jwtKeyFile;
  let stored = readJwtKeyFile(file);
  if (!stored) {
    const replaced = fs.existsSync(file);
    stored = { access: crypto.randomBytes(32).toString('hex'), refresh: crypto.randomBytes(32).toString('hex') };
    writeFileAtomic(
      file,
      `# Fieldstack 로그인 토큰 서명 키 - 다른 사람에게 보이지 마세요\nJWT_SECRET=${stored.access}\nJWT_REFRESH_SECRET=${stored.refresh}\n`,
      { mode: PRIVATE_FILE_MODE },
    );
    if (replaced) log.warn('config', `로그인 키 파일을 읽을 수 없는 모양이라 새로 만들었습니다: ${file} (모두 다시 로그인해야 합니다)`);
    else log.info('config', `로그인 키를 새로 만들었습니다: ${file}`);
  }
  return { access: access ?? stored.access, refresh: refresh ?? stored.refresh };
}
