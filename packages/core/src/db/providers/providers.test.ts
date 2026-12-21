import { describe, expect, it } from "vitest";

import { MongoDbProvider } from "./mongodb";
import { PostgresProvider } from "./postgres";
import { SqliteProvider } from "./sqlite";
import { SupabaseProvider } from "./supabase";

// 실제 PostgreSQL이 필요한 검사는 TEST_POSTGRES_URL이 있을 때만 돈다 (CI는 postgres 서비스로 설정).
// 예: TEST_POSTGRES_URL=postgres://fieldstack:fieldstack-test@127.0.0.1:5432/fieldstack_test
const TEST_POSTGRES_URL = process.env["TEST_POSTGRES_URL"];

describe("db providers", () => {
  it("initializes and executes connect/disconnect", async () => {
    const providers = [
      // 파일을 만들지 않도록 메모리 DB 사용
      new SqliteProvider({ connectionString: ":memory:" }),
      new SupabaseProvider({ connectionString: "https://supabase.local" }),
      new MongoDbProvider({ connectionString: "mongodb://localhost" }),
    ];

    for (const provider of providers) {
      await provider.connect();
      await provider.disconnect();
      expect(provider.name.length).toBeGreaterThan(0);
    }
  });

  it("sqlite runs a query", async () => {
    const provider = new SqliteProvider({ connectionString: ":memory:" });
    await provider.connect();
    const rows = await provider.query<{ one: number }>("SELECT 1 AS one");
    expect(rows).toEqual([{ one: 1 }]);
    await provider.disconnect();
  });

  it.skipIf(!TEST_POSTGRES_URL)("postgres connects and runs a query", async () => {
    const provider = new PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? "" });
    await provider.connect();
    const rows = await provider.query<{ one: number }>("SELECT 1 AS one");
    expect(rows).toEqual([{ one: 1 }]);
    await provider.disconnect();
    expect(provider.name.length).toBeGreaterThan(0);
  });
});
