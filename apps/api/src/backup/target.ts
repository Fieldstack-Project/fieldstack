import fs from 'node:fs';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { Settings } from '../config/settings';
import type { MigrationDirs } from './db-dump';
import type { RestoreTarget } from './restore';

/** 지금 설정(데이터 폴더·DB)으로 복원 대상을 만든다 — CLI와 관리 화면이 함께 씀 */
export function restoreTargetFromSettings(
  settings: Settings,
  env: NodeJS.ProcessEnv,
  dirs: MigrationDirs,
  connect?: (provider: 'sqlite' | 'postgres', sqlitePath: string) => Promise<DbProvider>,
): RestoreTarget {
  const url = settings.databaseUrl.value;
  return {
    paths: settings.paths,
    provider: settings.dbProvider.value,
    providerSource: settings.dbProvider.source,
    sqlitePath: settings.sqlitePath.value,
    databaseUrlSet: Boolean(url),
    env,
    dirs,
    installed: fs.existsSync(settings.paths.lockFile),
    connect:
      connect ??
      (async (provider, sqlitePath) => {
        const core = await import('@fieldstack/core');
        if (provider === 'postgres') {
          if (!url) throw new Error('DATABASE_URL이 없습니다');
          const db = new core.PostgresProvider({ connectionString: url });
          await db.connect();
          return db;
        }
        const db = new core.SqliteProvider({ connectionString: sqlitePath });
        await db.connect();
        return db;
      }),
  };
}
