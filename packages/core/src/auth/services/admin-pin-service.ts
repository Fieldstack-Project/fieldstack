import bcrypt from 'bcryptjs';

import type { DbProvider } from '../../db/index.js';
import { isValidAdminPin } from '../../utils/validation.js';
import type { AdminPinService } from '../index.js';

const SALT_ROUNDS = 12;

export class AdminPinServiceImpl implements AdminPinService {
  public constructor(private readonly db: DbProvider) {}

  /** 새 PIN 저장 (bcrypt 해시). 숫자 4~6자리만 받는다. */
  public async setPin(rawPin: string): Promise<void> {
    if (!isValidAdminPin(rawPin)) throw new Error('PIN must be 4-6 digits');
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

  public async rotatePin(currentPin: string, nextPin: string): Promise<void> {
    const valid = await this.verifyPin(currentPin);
    if (!valid) throw new Error('Current PIN is incorrect');
    await this.setPin(nextPin);
  }
}
