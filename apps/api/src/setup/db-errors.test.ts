import { describe, expect, it } from 'vitest';

import { classifyDbError, isMissingTableError, sanitizeErrorMessage } from './db-errors';

function pgError(code: string, message = 'x') {
  return Object.assign(new Error(message), { code });
}

describe('DB 오류 구분', () => {
  it.each([
    ['ECONNREFUSED', 'DB_UNREACHABLE', true],
    ['57P03', 'DB_UNREACHABLE', true],
    ['28P01', 'DB_AUTH', false],
    ['3D000', 'DB_NOT_FOUND', false],
    ['42501', 'DB_PERMISSION', false],
    ['SQLITE_CANTOPEN', 'DB_PERMISSION', false],
    ['SQLITE_NOTADB', 'DB_CORRUPT', false],
  ])('%s → %s', (code, expected, retryable) => {
    const info = classifyDbError(pgError(code));
    expect(info.code).toBe(expected);
    expect(info.retryable).toBe(retryable);
    expect(info.hint.length).toBeGreaterThan(0);
  });

  it('원래 오류가 cause 안에 있어도 code를 찾는다', () => {
    const wrapped = new Error('Could not connect', { cause: pgError('28P01') });
    expect(classifyDbError(wrapped).code).toBe('DB_AUTH');
    expect(classifyDbError(new Error('Could not connect to PostgreSQL after max retries')).code).toBe('DB_UNREACHABLE');
  });

  it('메시지 안 연결 문자열의 비밀번호를 가린다', () => {
    const msg = sanitizeErrorMessage('failed: postgres://fs:fake-secret@db:5432/fs and more');
    expect(msg).not.toContain('fake-secret');
    expect(msg).toContain('***');
    expect(classifyDbError(new Error('bad postgres://u:fake-secret@h/db')).detail).not.toContain('fake-secret');
  });

  it('테이블 없음 오류 구분', () => {
    expect(isMissingTableError(pgError('42P01'))).toBe(true);
    expect(isMissingTableError(new Error('no such table: users'))).toBe(true);
    expect(isMissingTableError(pgError('42501'))).toBe(false);
  });
});
