import bcrypt from 'bcryptjs';

import type { DbProvider } from '../../db/index.js';
import { checkNewAdminPin } from '../../utils/validation.js';
import type { AdminPinService } from '../index.js';

const SALT_ROUNDS = 12;

export class AdminPinServiceImpl implements AdminPinService {
  public constructor(private readonly db: DbProvider) {}

  /** 새 PIN 저장 (bcrypt 해시). 숫자 4~6자리만, 1111·1234 같은 쉬운 PIN은 거절한다. */
  public async setPin(rawPin: string): Promise<void> {
    const problem = checkNewAdminPin(rawPin);
    if (problem === 'format') throw new Error('PIN must be 4-6 digits');
    if (problem === 'easy') throw new Error('PIN is too easy to guess (repeated or sequential digits)');
    const pinHash = await bcrypt.hash(rawPin, SALT_ROUNDS);
    await this.db.query(
      `INSERT INTO admin_pin (id, pin_hash)
       VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET pin_hash = $1, updated_at = NOW()`,
      [pinHash],
    );
  }

  /**
   * PIN 확인. 저장된 해시와 비교만 하므로 예전에 정한 PIN(4자리 등)도 그대로 통한다.
   * 시도 횟수 제한은 API 쪽(AttemptLimiter)에서 건다.
   */
  public async verifyPin(rawPin: string): Promise<boolean> {
    type Row = { pin_hash: string };
    const [row] = await this.db.query<Row>('SELECT pin_hash FROM admin_pin WHERE id = 1');
    if (!row) return false;
    return bcrypt.compare(rawPin, row.pin_hash);
  }

  /** PIN을 정해 두었는지 (Mode 1 재설정으로 지웠으면 false — 다음에 관리자가 새로 정한다) */
  public async hasPin(): Promise<boolean> {
    const rows = await this.db.query<{ id: number }>('SELECT id FROM admin_pin WHERE id = 1');
    return rows.length > 0;
  }

  /** PIN 지우기 — 서버 셸의 관리자 재설정 명령(Mode 1)만 쓴다. 지운 뒤에는 관리자가 화면에서 새로 정한다. */
  public async clearPin(): Promise<void> {
    await this.db.query('DELETE FROM admin_pin WHERE id = 1');
  }

  public async rotatePin(currentPin: string, nextPin: string): Promise<void> {
    const valid = await this.verifyPin(currentPin);
    if (!valid) throw new Error('Current PIN is incorrect');
    await this.setPin(nextPin);
  }
}
