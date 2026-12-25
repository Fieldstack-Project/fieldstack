export interface LoginRequest {
  email: string;
  password: string;
}

export interface SessionToken {
  accessToken: string;
  refreshToken: string;
}

export interface JwtSessionPayload {
  userId: string;
  sessionId: string;
}

export interface JwtSessionManager {
  issueTokens(payload: JwtSessionPayload): Promise<SessionToken>;
  verifyAccessToken(token: string): Promise<JwtSessionPayload>;
  rotateRefreshToken(refreshToken: string): Promise<SessionToken>;
  revokeSession(sessionId: string): Promise<void>;
  /** 한 사용자의 세션을 모두 끊는다 (exceptSessionId는 남김). 끊은 수를 돌려준다. */
  revokeUserSessions(userId: string, exceptSessionId?: string): Promise<number>;
}

export interface WhitelistRule {
  id: string;
  type: "email" | "domain";
  value: string;
  enabled: boolean;
}

export interface WhitelistService {
  listRules(): Promise<WhitelistRule[]>;
  addRule(rule: Omit<WhitelistRule, "id">): Promise<WhitelistRule>;
  removeRule(ruleId: string): Promise<void>;
  isAllowed(email: string): Promise<boolean>;
}

export interface AdminPinService {
  setPin(rawPin: string): Promise<void>;
  verifyPin(rawPin: string): Promise<boolean>;
  rotatePin(currentPin: string, nextPin: string): Promise<void>;
}

export interface PasswordRecoveryRequest {
  email: string;
}

export interface PasswordResetConfirm {
  token: string;
  newPassword: string;
}

export interface AdminAssistedResetRequest {
  adminPin: string;
  userId: string;
  temporaryPassword: string;
}

export interface PasswordRecoveryService {
  requestSelfServiceReset(payload: PasswordRecoveryRequest): Promise<void>;
  confirmSelfServiceReset(payload: PasswordResetConfirm): Promise<void>;
  adminAssistedReset(payload: AdminAssistedResetRequest): Promise<void>;
}

export interface TotpEnrollmentSession {
  userId: string;
  secret: string;
  qrCodeUri: string;
}

export interface TotpLoginChallenge {
  userId: string;
  challengeId: string;
}

export interface TotpService {
  startEnrollment(userId: string): Promise<TotpEnrollmentSession>;
  confirmEnrollment(userId: string, code: string): Promise<boolean>;
  createLoginChallenge(userId: string): Promise<TotpLoginChallenge>;
  verifyLoginChallenge(challengeId: string, code: string): Promise<boolean>;
}

export * from "./totp.js";
export * from "./services/index.js";

export interface AuthService {
  login(payload: LoginRequest): Promise<SessionToken>;
}
