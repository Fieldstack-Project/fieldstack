import fs from 'fs';

import { PRIVATE_FILE_MODE, pickReadable, writeFileAtomic } from '../config/data-paths';
import { getSettings } from '../config/settings';
import { log } from '../middleware/logger';

// ── 타입 ──────────────────────────────────────────────────────────

export type TunnelMode = 'quick' | 'named';

export interface TunnelConfig {
  mode: TunnelMode;
  token: string;
}

/** 관리 화면에 돌려주는 터널 설정 — 저장된 토큰 값은 보내지 않고 있는지만 알린다. */
export interface PublicTunnelConfig {
  mode: TunnelMode;
  /** 화면 호환용 빈 문자열 (저장된 토큰은 돌려주지 않음) */
  token: '';
  hasToken: boolean;
}

export interface TunnelStatus {
  running: boolean;
  url: string | null;
  mode: TunnelMode | null;
}

// ── 설정 파일 경로 ────────────────────────────────────────────────

// 데이터 루트의 tunnel.config.json. 없으면 예전 위치(실행 폴더)의 파일을 읽기만 하고,
// 저장은 항상 데이터 루트에 한다 (예전 파일은 지우거나 덮어쓰지 않음).

function loadConfig(): TunnelConfig {
  const { paths } = getSettings();
  const picked = pickReadable(paths.tunnelConfigFile, paths.legacy.tunnelConfigFile, paths.legacyRetired);
  if (!picked) return { mode: 'quick', token: '' };
  try {
    const raw = fs.readFileSync(picked.path, 'utf-8');
    return JSON.parse(raw) as TunnelConfig;
  } catch {
    return { mode: 'quick', token: '' };
  }
}

function saveConfig(cfg: TunnelConfig): void {
  writeFileAtomic(getSettings().paths.tunnelConfigFile, JSON.stringify(cfg, null, 2), {
    mode: PRIVATE_FILE_MODE,
  });
}

// ── 터널 매니저 (싱글턴) ──────────────────────────────────────────

class CloudflareTunnelManager {
  private _running = false;
  private _url: string | null = null;
  private _mode: TunnelMode | null = null;
  private _tunnelInstance: { stop: () => boolean } | null = null;

  get status(): TunnelStatus {
    return { running: this._running, url: this._url, mode: this._mode };
  }

  getConfig(): TunnelConfig {
    return loadConfig();
  }

  /** 관리 화면용: 토큰 값을 가린 설정 */
  getPublicConfig(): PublicTunnelConfig {
    const cfg = loadConfig();
    return { mode: cfg.mode === 'named' ? 'named' : 'quick', token: '', hasToken: Boolean(cfg.token) };
  }

  /**
   * 설정 저장. token을 주지 않거나 빈 문자열이면 저장된 토큰을 그대로 둔다
   * (화면은 저장된 토큰을 모르므로, 모드만 바꿔 저장해도 토큰이 지워지지 않게).
   */
  setConfig(cfg: { mode: TunnelMode; token?: string }): void {
    const token = cfg.token?.trim() ? cfg.token.trim() : loadConfig().token;
    saveConfig({ mode: cfg.mode, token });
  }

  /** 종료할 때 정리: 실행 중이면 끈다 (cloudflared 하위 프로세스가 남지 않게). */
  stopIfRunning(): void {
    if (this._running && this._tunnelInstance) this.stop();
  }

  async start(): Promise<{ url: string }> {
    if (this._running) {
      if (this._url) return { url: this._url };
      throw new Error('터널이 이미 시작 중입니다.');
    }

    const cfg = loadConfig();

    // cloudflared 패키지 동적 import
    let TunnelClass: typeof import('cloudflared').Tunnel;
    try {
      const mod = await import('cloudflared');
      TunnelClass = mod.Tunnel;
    } catch {
      throw new Error('cloudflared 패키지가 설치되어 있지 않습니다. pnpm install을 실행해주세요.');
    }

    this._running = true;
    this._mode = cfg.mode;

    try {
      // 개발 모드에서는 Vite dev server(5173)로, 프로덕션에서는 API 서버로 연결
      // localhost 대신 127.0.0.1 사용 — WSL2에서 localhost가 ::1(IPv6)로 해석되어
      // Vite가 응답하지 못하는 Error 1033 방지
      const isDev = process.env['NODE_ENV'] !== 'production';
      const localUrl = isDev
        ? `http://127.0.0.1:${process.env['VITE_PORT'] ?? 5173}`
        : `http://127.0.0.1:${process.env['PORT'] ?? 3000}`;

      log.info('tunnel', `starting ${cfg.mode} tunnel → ${localUrl}`);

      const tunnelInstance =
        cfg.mode === 'named'
          ? (() => {
              if (!cfg.token) throw new Error('Named Tunnel 토큰이 설정되어 있지 않습니다.');
              return TunnelClass.withToken(cfg.token);
            })()
          : TunnelClass.quick(localUrl);

      this._tunnelInstance = tunnelInstance;

      // cloudflared stdout/stderr를 서버 로그로 중계
      tunnelInstance.on('stdout', (data: string) => {
        for (const line of data.trim().split('\n')) {
          if (line.trim()) log.info('cloudflared', line.trim());
        }
      });
      tunnelInstance.on('stderr', (data: string) => {
        for (const line of data.trim().split('\n')) {
          if (line.trim()) log.info('cloudflared', line.trim());
        }
      });

      const url = await new Promise<string>((resolve, reject) => {
        // Named Tunnel은 url 이벤트를 발생시키지 않으므로 즉시 반환
        if (cfg.mode === 'named') {
          tunnelInstance.once('error', (err: Error) => {
            log.error('tunnel', `tunnel error: ${err.message}`);
            reject(err);
          });
          tunnelInstance.once('exit', (code: number | null) => {
            reject(new Error(`cloudflared 프로세스가 예상치 못하게 종료되었습니다 (code: ${code}).`));
          });
          // 잠시 대기 후 프로세스가 살아있으면 성공으로 간주
          setTimeout(() => {
            log.success('tunnel', 'named tunnel active (URL is configured in Cloudflare dashboard)');
            resolve('named');
          }, 2_000);
          return;
        }

        const timeout = setTimeout(() => {
          reject(new Error('터널 URL을 가져오는 데 시간이 초과되었습니다 (60초).'));
        }, 60_000);

        tunnelInstance.once('url', (tunnelUrl: string) => {
          clearTimeout(timeout);
          log.success('tunnel', `tunnel active → ${tunnelUrl}`);
          resolve(tunnelUrl);
        });

        tunnelInstance.once('error', (err: Error) => {
          clearTimeout(timeout);
          log.error('tunnel', `tunnel error: ${err.message}`);
          reject(err);
        });

        tunnelInstance.once('exit', (code: number | null) => {
          clearTimeout(timeout);
          reject(new Error(`cloudflared 프로세스가 예상치 못하게 종료되었습니다 (code: ${code}).`));
        });
      });

      this._url = url;

      // 프로세스 종료 시 상태 초기화 및 로그
      tunnelInstance.once('exit', (code: number | null) => {
        log.warn('tunnel', `cloudflared exited (code: ${code ?? 'null'})`);
        this._running = false;
        this._url = null;
        this._mode = null;
        this._tunnelInstance = null;
      });

      return { url };
    } catch (err) {
      this._running = false;
      this._mode = null;
      this._tunnelInstance = null;
      throw err;
    }
  }

  stop(): void {
    if (!this._running || !this._tunnelInstance) throw new Error('실행 중인 터널이 없습니다.');
    log.info('tunnel', 'stopping tunnel…');
    this._tunnelInstance.stop();
    this._running = false;
    this._url = null;
    this._mode = null;
    this._tunnelInstance = null;
  }
}

export const tunnelManager = new CloudflareTunnelManager();
