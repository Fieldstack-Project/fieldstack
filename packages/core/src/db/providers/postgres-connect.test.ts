import { beforeEach, describe, expect, it, vi } from "vitest";

// pg Pool을 가짜로 바꿔, 연결 실패 종류에 따라 다시 시도하는지 본다 (실제 DB 없이).
const state = vi.hoisted(() => ({ attempts: 0, error: null as (Error & { code?: string }) | null }));

vi.mock("pg", () => {
  class Pool {
    public on(): this {
      return this;
    }
    public async connect() {
      state.attempts += 1;
      if (state.error) throw state.error;
      return { release: () => undefined };
    }
    public async end() {
      return undefined;
    }
  }
  return { default: { Pool } };
});

const { DbConnectionError, PostgresProvider } = await import("./postgres");

beforeEach(() => {
  state.attempts = 0;
  state.error = null;
});

describe("PostgresProvider.connect", () => {
  it("비밀번호 오류(28P01)는 다시 시도하지 않고 code를 담아 바로 실패한다", async () => {
    state.error = Object.assign(new Error('password authentication failed for user "fs"'), { code: "28P01" });
    const db = new PostgresProvider({ connectionString: "postgres://fs:fake@127.0.0.1:5432/fs" });
    const err = await db.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbConnectionError);
    expect((err as InstanceType<typeof DbConnectionError>).code).toBe("28P01");
    expect(state.attempts).toBe(1);
    await expect(db.query("SELECT 1")).rejects.toThrow("not connected");
  });

  it("연결 성공", async () => {
    const db = new PostgresProvider({ connectionString: "postgres://fs:fake@127.0.0.1:5432/fs" });
    await db.connect();
    expect(state.attempts).toBe(1);
  });
});
