// 백업 복원을 시작한 뒤 끝났는지 보기. 서버는 "복원 전 자동 백업 → 앱을 멈추고 복원 → 다시 시작" 순서로 하는데,
// 자동 백업을 하는 동안은 앱이 평소처럼 돌아서 "앱이 준비됨"만 보면 시작도 하기 전에 끝난 것으로 안다.

export type RestoreStep = { state: "waiting" | "done" } | { state: "failed"; error: string };

interface BackupState {
  running?: unknown;
  history?: { type: string; status: string; error: { message: string; hint: string } | null }[];
}

/** GET /admin/backups 의 답으로 정한다 */
export function restoreStep(status: number, data: BackupState | undefined): RestoreStep {
  // 로그인이 풀렸으면 DB가 백업 때 것으로 바뀐 것
  if (status === 401 || status === 403) return { state: "done" };
  // 503: 앱을 멈추고 복원하는 중
  if (status !== 200 || !data || data.running) return { state: "waiting" };
  const last = data.history?.find((h) => h.type === "restore");
  if (last?.status !== "failed") return { state: "done" };
  return { state: "failed", error: last.error ? `${last.error.message} ${last.error.hint}`.trim() : "" };
}
