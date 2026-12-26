// 로그인 방법(패스키·싱글 사인온 연결)을 바꾸기 전에 받는 본인 확인 증표 (5분, 서버가 정함).
// 메모리에만 둔다. 패스키 칸과 싱글 사인온 칸이 함께 쓰므로 한 번 확인하면 5분 안에는 다시 묻지 않는다.

export interface IdentityGrant {
  token: string;
  expiresAt: number;
}

let grant: IdentityGrant | null = null;

export function setIdentityGrant(next: IdentityGrant | null): void {
  grant = next;
}

/** 아직 쓸 수 있는 증표 (없거나 지났으면 null) */
export function identityToken(): string | null {
  return grant && grant.expiresAt > Date.now() ? grant.token : null;
}
