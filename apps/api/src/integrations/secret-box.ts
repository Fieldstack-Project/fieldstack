import crypto from 'node:crypto';
import fs from 'node:fs';

import { PRIVATE_FILE_MODE, writeFileAtomic } from '../config/data-paths';
import { ENCRYPTION_KEY_ENV, renamedEnvValue } from '../config/env-names';

// ── 외부 API 키 암호화 ─────────────────────────────────────────
//
// 키는 DB에 AES-256-GCM 암호문으로만 넣는다 (DB 덤프·백업에서 키가 그대로 보이지 않게).
// 암호화 키: 환경변수 ENCRYPTION_KEY(예전 이름 FIELDSTACK_SECRET_KEY, 아무 문자열 — SHA-256으로 32바이트로 만듦)
//            > <데이터 루트>/secret.key (처음 키를 저장할 때 무작위로 만들고 0600으로 저장).
// 이 암호화 키를 잃으면 저장한 API 키를 못 읽는다 — 그때는 화면에서 키를 다시 넣으면 된다.

const FORMAT = 'v1';

export type SecretKeySource = 'env' | 'file' | 'none';

export class SecretBox {
  public constructor(private readonly opts: { env: NodeJS.ProcessEnv; keyFile: string }) {}

  public get source(): SecretKeySource {
    if (this.envKey()) return 'env';
    return fs.existsSync(this.opts.keyFile) ? 'file' : 'none';
  }

  private envKey(): Buffer | null {
    const raw = renamedEnvValue(this.opts.env, ENCRYPTION_KEY_ENV).value?.trim();
    return raw ? crypto.createHash('sha256').update(raw, 'utf8').digest() : null;
  }

  private key(create: boolean): Buffer | null {
    const fromEnv = this.envKey();
    if (fromEnv) return fromEnv;
    try {
      const hex = fs.readFileSync(this.opts.keyFile, 'utf-8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
      return null;
    } catch {
      if (!create) return null;
      const fresh = crypto.randomBytes(32);
      writeFileAtomic(this.opts.keyFile, `${fresh.toString('hex')}\n`, { mode: PRIVATE_FILE_MODE });
      return fresh;
    }
  }

  public encrypt(plain: string): string {
    const key = this.key(true);
    if (!key) throw new Error(`암호화 키 파일을 읽지 못했습니다 (${this.opts.keyFile}).`);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [FORMAT, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
  }

  /**
   * 키가 같은지 비교하는 지문 (키 자체가 아님 — HMAC 앞 16글자). 키가 없거나 못 읽으면 null.
   * 백업 목록에 적어 두었다가, 복원할 환경의 키가 같은지(저장한 S3·API 키를 풀 수 있는지) 미리 알려 준다.
   */
  public fingerprint(): string | null {
    const key = this.key(false);
    if (!key) return null;
    return crypto.createHmac('sha256', key).update('fieldstack-secret-key-check-v1').digest('hex').slice(0, 16);
  }

  /** 암호화 키 파일 위치 */
  public get keyFile(): string {
    return this.opts.keyFile;
  }

  /** 못 풀면(암호화 키가 바뀜·손상) null */
  public decrypt(text: string): string | null {
    const [format, ivB64, tagB64, ctB64] = text.split(':');
    if (format !== FORMAT || !ivB64 || !tagB64 || ctB64 === undefined) return null;
    const key = this.key(false);
    if (!key) return null;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}

/** 화면에 보일 키 모양: 끝 4자리만 (짧은 키는 끝 2자리) */
export function keyHint(key: string): string {
  const visible = key.length >= 12 ? 4 : key.length >= 6 ? 2 : 0;
  return `••••${visible > 0 ? key.slice(-visible) : ''}`;
}
