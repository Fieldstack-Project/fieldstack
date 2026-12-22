import type { HistoryEntry } from '../backup/service';

import type { NotificationService } from './service';

// ── Core 가 등록하는 알림 이벤트 ──────────────────────────────────
//
// backup.failed  (관리자) — 즉시·예약 백업 또는 복원이 실패하면. backup-history.json 기록(단계 12)과 같은 내용.
// import.result  (개인)   — 가계부·구독 가져오기가 끝나면 (모듈이 이 이벤트로 알림).
// 구독 결제 예정(subscription.payment_due)은 구독 모듈이 스스로 등록한다.

export const BACKUP_FAILED = 'backup.failed';
export const IMPORT_RESULT = 'import.result';

export function registerCoreEvents(n: NotificationService): void {
  n.registerEvent({
    id: BACKUP_FAILED,
    audience: 'admin',
    source: 'core',
    label: { ko: '백업 실패', en: 'Backup failed' },
    description: {
      ko: '즉시·예약 백업이나 복원이 실패하면 관리자에게 알립니다.',
      en: 'Tell admins when a manual or scheduled backup, or a restore, fails.',
    },
    defaultEnabled: true,
  });
  n.registerEvent({
    id: IMPORT_RESULT,
    audience: 'user',
    source: 'core',
    label: { ko: '가져오기 결과', en: 'Import results' },
    description: {
      ko: '가계부·구독 파일 가져오기가 끝나면 몇 건이 들어갔는지 알립니다.',
      en: 'Tell you how many rows were added when a ledger or subscription import finishes.',
    },
    defaultEnabled: true,
  });
}

const TRIGGER_KO: Record<string, string> = {
  manual: '즉시 백업',
  scheduled: '예약 백업',
  'pre-restore': '복원 전 백업',
  cli: 'CLI 백업',
  'cli-restore': 'CLI 복원',
  'admin-restore': '복원',
};

/** 백업 기록 한 줄 → 관리자 알림 (실패만). 같은 기록은 한 번만 (dedupe = 기록 ID) */
export async function notifyBackupHistory(n: NotificationService, entry: HistoryEntry): Promise<number> {
  if (entry.status !== 'failed') return 0;
  const what = TRIGGER_KO[entry.trigger] ?? (entry.type === 'restore' ? '복원' : '백업');
  const code = entry.error?.code ?? 'UNKNOWN';
  const message = entry.error?.message ?? '알 수 없는 오류';
  const hint = entry.error?.hint ? `\n할 일: ${entry.error.hint}` : '';
  // 문장은 관리자 백업 화면의 기록과 같다 (백업 폴더 경로가 들어갈 수 있음 — 관리자에게만 감, 비밀값은 기록 때 이미 가림)
  const keep = /정상 백업은 그대로/.test(hint) || entry.type === 'restore' ? '' : '\n직전 정상 백업은 그대로 남아 있습니다.';
  return n.notifyAdmins({
    event: BACKUP_FAILED,
    level: 'error',
    title: `${what} 실패 [${code}]`,
    body: `${message}${hint}${keep}`,
    link: '#admin/backup',
    dedupeKey: `backup:${entry.id}`,
  });
}

/**
 * 앱이 시작할 때: 최근 실패 기록 중 아직 알리지 않은 것을 알림함에 넣는다
 * (서버가 꺼져 있던 동안·이 기능 전에 생긴 실패, 또는 알림을 넣다 실패한 경우). 기간은 기본 7일.
 */
export async function syncBackupFailures(n: NotificationService, history: HistoryEntry[], now = new Date(), days = 7): Promise<number> {
  const since = now.getTime() - days * 24 * 60 * 60 * 1000;
  let made = 0;
  // 오래된 것부터 넣어 알림함 순서가 기록 순서와 같게
  for (const entry of [...history].reverse()) {
    if (entry.status !== 'failed') continue;
    const at = Date.parse(entry.finishedAt || entry.startedAt);
    if (!Number.isFinite(at) || at < since) continue;
    made += await notifyBackupHistory(n, entry);
  }
  return made;
}
