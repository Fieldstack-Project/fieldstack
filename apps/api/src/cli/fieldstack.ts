/* eslint-disable no-console -- 명령줄 도구라 결과를 콘솔에 쓴다 */
import 'dotenv/config';

import fs from 'node:fs';
import path from 'node:path';

import type { AttachmentMode } from '../backup/restore';
import { loadSettings, SettingsError } from '../config/settings';
import {
  applyMigration,
  MigrationError,
  planMigration,
  planSummary,
  type FileItem,
  type MigrationOptions,
  type MigrationPlan,
} from '../migrate/legacy-data';
import { readAppVersion } from '../version';
import { runBackupCommand, runRestoreCommand, runVerifyCommand } from './backup-commands';
import { runResetAdminCommand } from './reset-admin-command';

// ── 관리 명령 ────────────────────────────────────────────────
//
//   pnpm fieldstack migrate-data --dry-run     미리보기 (아무것도 바꾸지 않음)
//   pnpm fieldstack migrate-data               실제로 옮기기 (백업 → 복사 → 확인 → 전환)
//   pnpm fieldstack backup [--list]            백업 하나 만들기 (서버가 돌아도 됨) / 목록
//   pnpm fieldstack verify <파일>              백업 묶음의 SHA-256 확인
//   pnpm fieldstack restore <파일> --dry-run   복원 미리보기 / --yes로 실제 복원 (서버를 멈춘 뒤)
//   pnpm fieldstack reset-admin [--clear-pin]   서버 셸에서 관리자 재설정 (비밀번호·PIN을 잊었을 때, Mode 1)
//   pnpm fieldstack --version                  프로그램 버전
//   빌드본·Docker:  node dist/cli/fieldstack.js migrate-data ...
//
// 종료 코드: 0 성공(또는 옮길 것 없음), 1 오류, 2 충돌·막힘·서버 실행 중이라 멈춤

const USAGE = `사용법: fieldstack <명령> [옵션]

명령:
  backup [--list]          백업 하나 만들기 (DB 전체 + 모든 저장소의 첨부 + 설정, 비밀값 뺌). --list는 목록만
  verify <파일>            백업 묶음을 끝까지 읽어 SHA-256이 manifest와 같은지 확인
  restore <파일> [옵션]    백업에서 복원. 먼저 --dry-run으로 미리보기, 서버를 멈춘 뒤 --yes로 실행
      --dry-run                 미리보기만 (버전·DB 종류·빠진 파일·해시·저장소 연결) — 아무것도 바꾸지 않음
      --yes                     실제로 복원
      --attachments <방식>      auto(기본: 닿지 않는 NAS·S3는 로컬로) | original | local(모두 로컬로)
      --no-pre-backup           복원 전 자동 백업을 건너뜀 (권장하지 않음)
      --force                   서버가 응답해도 진행
  reset-admin [옵션]       관리자 재설정 (비밀번호·PIN을 모두 잊었을 때 — 서버 셸에서만, Mode 1)
      --email <이메일>          재설정할 계정 (기본: 활성 관리자가 한 명이면 그 사람)
      --clear-pin               관리자 PIN도 지움 (다음에 관리자가 새로 정함)
      --clear-passkeys          그 계정의 패스키도 모두 지움 (기본: 그대로 둠)
      --from <폴더>             예전 설치의 프로그램 폴더 (installed.lock이 있던 곳). 기본: 이 프로그램 폴더
      비밀번호를 새로 정하는 일회용 토큰(30분)을 화면에 한 번 보여 주고, 그 계정의 로그인을 모두 끊습니다.
      비밀번호 로그인이 꺼져 있으면 다시 켭니다.
  migrate-data [옵션]      예전 위치의 데이터를 데이터 폴더로 옮기기 (아래)

migrate-data:

예전 버전이 프로그램 폴더 안에 둔 데이터(installed.lock, fieldstack.config.json,
tunnel.config.json, data/ledger/receipts, data/database.db)를 데이터 폴더(FIELDSTACK_DATA_DIR)로 옮깁니다.
원본은 지우거나 바꾸지 않고, 다시 실행해도 이미 옮긴 것은 건너뜁니다.

옵션:
  --dry-run              미리보기만 (무엇을 어디로, 충돌, 크기) — 아무것도 바꾸지 않음
  --from <폴더>          예전 설치의 프로그램 폴더 (installed.lock이 있던 곳). 기본: 이 프로그램 폴더
  --from-workdir <폴더>  예전 서버의 실행 폴더 (영수증 data/가 있던 곳). 기본: --from/apps/api, 없으면 지금 폴더
  --force                서버가 응답해도 진행 (서버가 이 데이터를 쓰지 않는 것이 확실할 때만)
  -h, --help             이 도움말
  -v, --version          프로그램 버전`;

interface Args {
  command: string | null;
  target?: string;
  dryRun: boolean;
  yes: boolean;
  list: boolean;
  preBackup: boolean;
  attachments: AttachmentMode;
  from?: string;
  fromWorkdir?: string;
  email?: string;
  clearPin: boolean;
  clearPasskeys: boolean;
  force: boolean;
  help: boolean;
  version: boolean;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { command: null, dryRun: false, yes: false, list: false, preBackup: true, attachments: 'auto', clearPin: false, clearPasskeys: false, force: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--force') args.force = true;
    else if (a === '--yes') args.yes = true;
    else if (a === '--list') args.list = true;
    else if (a === '--no-pre-backup') args.preBackup = false;
    else if (a === '--clear-pin') args.clearPin = true;
    else if (a === '--clear-passkeys') args.clearPasskeys = true;
    else if (a === '--email') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error('--email 뒤에 이메일을 적어 주세요');
      args.email = v;
    }
    else if (a === '--attachments') {
      const v = argv[++i];
      if (v !== 'auto' && v !== 'original' && v !== 'local') throw new Error('--attachments 뒤에 auto, original, local 중 하나를 적어 주세요');
      args.attachments = v;
    }
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a === '-v' || a === '--version') args.version = true;
    else if (a === '--from' || a === '--from-workdir') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${a} 뒤에 폴더를 적어 주세요`);
      if (a === '--from') args.from = v;
      else args.fromWorkdir = v;
    } else if (a?.startsWith('--')) throw new Error(`모르는 옵션: ${a}`);
    else if (a && !args.command) args.command = a;
    else if (a && args.target === undefined && (args.command === 'restore' || args.command === 'verify')) args.target = a;
    else if (a) throw new Error(`모르는 인자: ${a}`);
  }
  return args;
}

/**
 * 지정한 예전 폴더를 읽을 수 있는지. 읽지 못하면 "옮길 것 없음"으로 보이지 않게 이유를 돌려준다.
 * (리눅스 직접 설치에서는 이 명령이 fieldstack 사용자로 돌아서, 다른 사용자의 홈 폴더는 보통 못 읽는다)
 */
export function unreadableDirReason(dir: string): string | null {
  try {
    fs.readdirSync(dir);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return '폴더가 없습니다';
    if (code === 'ENOTDIR') return '폴더가 아닙니다';
    if (code === 'EACCES' || code === 'EPERM') {
      return '읽을 권한이 없습니다 (리눅스 직접 설치는 fieldstack 사용자로 실행합니다 — 그 사용자가 읽을 수 있는 곳에 사본을 두세요)';
    }
    return `읽지 못했습니다 (${code ?? (err as Error).message})`;
  }
}

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

const KIND_LABEL: Record<FileItem['kind'], string> = {
  lock: '설치 표시',
  config: '설정 파일',
  'tunnel-config': '터널 설정',
  sqlite: 'SQLite DB',
  'sqlite-wal': 'SQLite 기록(-wal)',
  receipt: '영수증',
};

const ACTION_LABEL: Record<FileItem['action'], string> = {
  copy: '옮김',
  same: '건너뜀 — 이미 같은 파일',
  'already-migrated': '건너뜀 — 이미 옮김',
  conflict: '충돌 — 멈춤',
  skip: '건너뜀',
};

export function formatPlan(plan: MigrationPlan): string[] {
  const s = planSummary(plan);
  const out: string[] = [];
  out.push(`데이터 폴더(새 위치): ${plan.dataRoot}`);
  out.push(`예전 프로그램 폴더:   ${plan.legacy.projectRoot}`);
  out.push(`예전 실행 폴더:       ${plan.legacy.workDir}`);
  out.push(`DB: ${plan.db.label}${plan.db.location === 'legacy-sqlite' ? ' ← 예전 위치 DB의 사본을 옮김' : ''}`);
  if (plan.previouslyMigratedAt) out.push(`이전 기록: ${plan.previouslyMigratedAt}에 옮긴 적이 있습니다.`);
  out.push('');

  const nonReceipts = plan.files.filter((f) => f.kind !== 'receipt');
  const receipts = plan.files.filter((f) => f.kind === 'receipt');
  if (nonReceipts.length === 0 && receipts.length === 0) out.push('예전 위치에서 찾은 파일: 없음');
  for (const f of nonReceipts) {
    out.push(`[${ACTION_LABEL[f.action]}] ${KIND_LABEL[f.kind]} (${size(f.size)})`);
    out.push(`    ${f.from}`);
    out.push(`  → ${f.to}`);
    if (f.note) out.push(`    ${f.note}`);
  }
  if (receipts.length > 0) {
    const by = (a: FileItem['action']) => receipts.filter((r) => r.action === a);
    const copy = by('copy');
    out.push(
      `영수증 파일 ${receipts.length}개: 옮김 ${copy.length}개(${size(copy.reduce((n, f) => n + f.size, 0))}), ` +
        `이미 같음 ${by('same').length}개, 건너뜀 ${by('skip').length}개, 충돌 ${by('conflict').length}개`,
    );
    for (const r of receipts.filter((x) => x.action === 'conflict' || x.action === 'skip' || x.note)) {
      out.push(`  [${ACTION_LABEL[r.action]}] ${path.basename(r.from)}${r.note ? ` — ${r.note}` : ''}`);
    }
  }
  out.push('');
  if (plan.db.error) {
    out.push(`DB 영수증 키: 확인 못 함 — ${plan.db.error}`);
  } else if (!plan.db.target) {
    out.push('DB 영수증 키: 확인할 DB 없음');
  } else if (!plan.db.ledgerTable) {
    out.push('DB 영수증 키: 가계부 표가 없음 (고칠 것 없음)');
  } else {
    out.push(
      `DB 영수증 키: 새 위치로 바꿀 것 ${plan.keyChanges.length}개, 이미 새 위치 ${plan.keysAlreadyNew}개, ` +
        `그대로 둘 것 ${plan.keyIssues.length}개`,
    );
    for (const k of plan.keyIssues) {
      out.push(
        `  [그대로 둠] 항목 ${k.id}: ${k.reason === 'outside' ? '예전 영수증 폴더 밖을 가리키는 키라 거부' : '예전 영수증 파일이 없음'} (${k.key})`,
      );
    }
  }
  for (const n of plan.notes) out.push(`참고: ${n}`);
  out.push('');
  out.push(
    `합계: 옮길 파일 ${s.toCopy.length}개, ${size(s.copyBytes)} / 바꿀 DB 키 ${plan.keyChanges.length}개 / 충돌 ${s.conflicts.length}개`,
  );
  return out;
}

/** 이 데이터를 쓰는 서버가 돌고 있는지 (같은 주소·포트에 응답이 오는지만 본다) */
async function serverResponds(host: string, port: number): Promise<boolean> {
  const h = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  try {
    await fetch(`http://${h}:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error((err as Error).message);
    console.error(USAGE);
    return 1;
  }
  if (args.version) {
    console.log(`Fieldstack ${readAppVersion()}`);
    return 0;
  }
  if (args.help || !args.command) {
    console.log(USAGE);
    return args.help ? 0 : 1;
  }
  if (!['migrate-data', 'backup', 'restore', 'verify', 'reset-admin'].includes(args.command)) {
    console.error(`모르는 명령: ${args.command}`);
    console.error(USAGE);
    return 1;
  }
  if ((args.command === 'restore' || args.command === 'verify') && !args.target) {
    console.error(`${args.command} 뒤에 백업 파일을 적어 주세요.`);
    return 1;
  }
  if (args.command === 'verify') return runVerifyCommand(path.resolve(cwd, args.target ?? ''));

  // reset-admin --from: 예전 설치(프로그램 폴더 안에 installed.lock·설정 파일)를 그 폴더 기준으로 읽는다 — 서버가 켜질 때와 같은 방법
  const resetFrom = args.command === 'reset-admin' && args.from ? path.resolve(cwd, args.from) : null;
  let settings: ReturnType<typeof loadSettings>;
  try {
    settings = loadSettings(
      resetFrom ? { env, cwd, projectRoot: resetFrom, legacyWorkDir: path.join(resetFrom, 'apps', 'api') } : { env, cwd },
    );
  } catch (err) {
    if (err instanceof SettingsError) {
      for (const issue of err.issues) console.error(`설정 오류: ${issue}`);
      return 1;
    }
    throw err;
  }

  if (args.command === 'backup') return runBackupCommand({ settings, env, list: args.list });
  if (args.command === 'reset-admin') {
    return runResetAdminCommand({
      settings,
      clearPin: args.clearPin,
      clearPasskeys: args.clearPasskeys,
      ...(args.email ? { email: args.email } : {}),
    });
  }
  if (args.command === 'restore') {
    return runRestoreCommand({
      settings,
      env,
      cwd,
      file: args.target ?? '',
      dryRun: args.dryRun,
      yes: args.yes,
      preBackup: args.preBackup,
      attachments: args.attachments,
      serverRunning: await serverResponds(settings.host.value, settings.port.value),
      force: args.force,
    });
  }

  for (const [flag, dir] of [['--from', args.from], ['--from-workdir', args.fromWorkdir]] as const) {
    if (!dir) continue;
    const reason = unreadableDirReason(path.resolve(cwd, dir));
    if (reason) {
      console.error(`${flag} ${dir}: ${reason}. 아무것도 바꾸지 않았습니다.`);
      return 1;
    }
  }

  const opts: MigrationOptions = {
    env,
    cwd,
    ...(args.from ? { legacyProjectRoot: args.from } : {}),
    ...(args.fromWorkdir ? { legacyWorkDir: path.resolve(cwd, args.fromWorkdir) } : {}),
  };

  console.log(args.dryRun ? 'Fieldstack 데이터 이전 — 미리보기 (아무것도 바꾸지 않습니다)' : 'Fieldstack 데이터 이전');
  if (settings.dataDir.source === 'default') {
    console.log(`데이터 폴더를 정하지 않아 기본값을 씁니다 (FIELDSTACK_DATA_DIR로 바꿈).`);
  }
  console.log('');

  const plan = await planMigration(opts);
  for (const line of formatPlan(plan)) console.log(line);
  const summary = planSummary(plan);

  const running = await serverResponds(settings.host.value, settings.port.value);
  if (running) {
    console.log('');
    console.log(
      `주의: ${settings.host.value}:${settings.port.value}에서 서버가 응답합니다. 옮기는 동안 서버가 데이터를 바꾸면 안 되므로 서버(예전 버전 포함)를 먼저 멈추세요.`,
    );
  }

  if (args.dryRun) {
    console.log('');
    if (summary.conflicts.length > 0) {
      console.log('충돌이 있어 실제로 실행해도 멈춥니다. 위 [충돌] 파일을 확인하세요 (덮어쓰지 않습니다).');
      return 2;
    }
    if (plan.db.error) {
      console.log('DB를 읽지 못해 실제로 실행해도 멈춥니다. DB를 켜고 다시 미리보기 하세요.');
      return 1;
    }
    console.log(
      summary.nothingToDo
        ? '옮길 것이 없습니다.'
        : '실제로 옮기려면 서버를 멈추고 --dry-run 없이 다시 실행하세요. (백업 → 복사 → 확인 → 전환, 원본은 그대로 남음)',
    );
    return 0;
  }

  if (running && !args.force) {
    console.error('서버가 돌고 있어 멈췄습니다. 아무것도 바꾸지 않았습니다. (서버를 멈춘 뒤 다시 실행하세요)');
    return 2;
  }

  console.log('');
  try {
    const result = await applyMigration(plan);
    if (result.status === 'nothing-to-do') {
      console.log('옮길 것이 없습니다 (이미 옮겼거나 예전 데이터가 없음). 아무것도 바꾸지 않았습니다.');
      return 0;
    }
    console.log('완료했습니다.');
    console.log(`  옮긴 파일 ${result.copied}개 (${size(result.copiedBytes)}), 이미 같아서 건너뜀 ${result.skippedSame}개`);
    console.log(`  바꾼 DB 영수증 키 ${result.keysChanged}개 (모든 사본은 원본과 해시가 같음을 확인)`);
    console.log(`  백업·기록: ${result.backupDir}`);
    console.log(`  이전 기록: ${result.markerFile} — 이제 앱은 예전 위치를 읽지 않습니다.`);
    console.log('');
    console.log('서버를 다시 시작하고 로그인·거래·영수증을 확인하세요.');
    console.log('예전 위치의 원본은 그대로 있습니다. 잘 쓰이는 것을 확인한 뒤 직접 지워도 됩니다(지우기 전에 백업 권장).');
    return 0;
  } catch (err) {
    if (err instanceof MigrationError) {
      console.error(`멈췄습니다: ${err.message}`);
      if (err.rolledBack.length > 0) {
        console.error('전환 전 상태로 되돌렸습니다:');
        for (const r of err.rolledBack) console.error(`  - ${r}`);
      } else {
        console.error('아무것도 바꾸지 않았습니다.');
      }
      console.error('원본은 그대로 있습니다. 원인을 고친 뒤 다시 실행하면 됩니다.');
      return err.code === 'CONFLICT' || err.code === 'BUSY' ? 2 : 1;
    }
    throw err;
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
      process.exit(1);
    });
}
