import { useEffect, useState, type FormEvent } from "react";

import { Button, Modal, PinInput } from "@fieldstack/controls";
import {
  ADMIN_PIN_HINT,
  ADMIN_PIN_POLICY,
  EASY_ADMIN_PIN_MESSAGE,
  checkNewAdminPin,
} from "@fieldstack/core/browser";

import { apiFetch } from "../lib/apiFetch";

// 중요한 작업(복구 토큰·권한 변경·사용자 삭제·백업 복원/내려받기·초기화·보안 설정 저장 등) 전에
// 서버가 "PIN 필요"(403)로 답하면 이 창이 뜹니다. 맞는 PIN이면 서버가 5분짜리 확인 토큰을 주고
// (apiFetch가 메모리에 기억), 원래 요청을 다시 보냅니다.
// 시도 횟수 제한은 서버가 한다 (연속 5번 틀리면 잠김, 잠금 시간은 점점 늘어남).
// 잠기면 서버가 429와 남은 시간(retryAfterSeconds)을 알려 주고, 화면은 그 시간을 센다.
// mode "setup": 서버 셸의 관리자 재설정 명령으로 PIN을 지운 뒤 새 PIN을 정할 때.

interface AdminPinModalProps {
  mode?: "verify" | "setup";
  onVerified: () => void;
  onClose: () => void;
}

export function AdminPinModal({ mode = "verify", onVerified, onClose }: AdminPinModalProps) {
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [isVerifying, setIsVerifying] = useState(false);
  const isSetup = mode === "setup";

  // 잠금 카운트다운
  useEffect(() => {
    if (lockedUntil === null) return;
    const tick = () => {
      const left = Math.ceil((lockedUntil - Date.now()) / 1000);
      if (left <= 0) {
        setLockedUntil(null);
        setError("");
        setRemaining(0);
      } else {
        setRemaining(left);
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [lockedUntil]);

  const isLocked = lockedUntil !== null;
  const canSubmit = isSetup
    ? pin.length >= ADMIN_PIN_POLICY.minLength && confirm.length >= ADMIN_PIN_POLICY.minLength
    : pin.length >= ADMIN_PIN_POLICY.minLength;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isLocked || !canSubmit || isVerifying) return;

    if (isSetup) {
      const problem = checkNewAdminPin(pin);
      if (problem) {
        setError(problem === "easy" ? EASY_ADMIN_PIN_MESSAGE : `PIN은 ${ADMIN_PIN_HINT}로 정하세요.`);
        return;
      }
      if (pin !== confirm) {
        setError("두 PIN이 같지 않습니다.");
        return;
      }
    }

    setIsVerifying(true);
    try {
      const res = await apiFetch(isSetup ? "/admin/pin/setup" : "/admin/pin/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isSetup ? { newPin: pin } : { pin }),
      });

      if (res.ok) {
        onVerified();
        return;
      }

      setPin("");
      setConfirm("");
      const json = (await res.json().catch(() => ({}))) as {
        error?: unknown;
        retryAfterSeconds?: number;
      };
      const message = typeof json.error === "string" ? json.error : "";
      if (res.status === 429 && json.retryAfterSeconds) {
        setLockedUntil(Date.now() + json.retryAfterSeconds * 1000);
        setError("PIN을 너무 많이 틀려 잠시 잠겼습니다");
      } else if (!isSetup && (res.status === 401 || res.status === 403)) {
        setError("PIN이 올바르지 않습니다.");
      } else {
        setError(message || "PIN을 확인하지 못했습니다.");
      }
    } catch {
      setError("서버 연결 오류. 다시 시도해주세요.");
      setPin("");
      setConfirm("");
    } finally {
      setIsVerifying(false);
    }
  };

  const errorText = error
    ? isLocked
      ? `${error} — ${formatRemaining(remaining)} 뒤에 다시 할 수 있습니다`
      : error
    : undefined;

  return (
    <Modal
      open
      onClose={onClose}
      title={isSetup ? "관리자 PIN 정하기" : "관리자 PIN 확인"}
      size="sm"
      footer={
        <>
          <Button type="button" onClick={onClose} disabled={isVerifying}>취소</Button>
          <Button
            variant="primary"
            type="submit"
            form="pin-form"
            disabled={!canSubmit || isLocked || isVerifying}
            loading={isVerifying}
          >
            {isSetup ? "PIN 정하기" : "확인"}
          </Button>
        </>
      }
    >
      <div className="pin-modal-header">
        <span className="pin-modal-icon" aria-hidden="true">🔐</span>
        <p className="pin-modal-desc">
          {isSetup
            ? `관리자 PIN이 없습니다. 중요한 작업에 쓸 새 PIN을 정하세요 (${ADMIN_PIN_HINT}).`
            : "중요한 작업이라 관리자 PIN이 필요합니다. 맞게 넣으면 5분 동안은 다시 묻지 않습니다."}
        </p>
      </div>

      <form id="pin-form" onSubmit={handleSubmit} noValidate>
        <PinInput
          length={isSetup ? ADMIN_PIN_POLICY.maxLength : ADMIN_PIN_POLICY.legacyMaxLength}
          value={pin}
          onChange={(val: string) => {
            setPin(val);
            if (!isLocked) setError("");
          }}
          disabled={isLocked || isVerifying}
          error={isSetup ? undefined : errorText}
        />
        {isSetup && (
          <>
            <p className="pin-modal-desc">한 번 더 넣어 주세요.</p>
            <PinInput
              length={ADMIN_PIN_POLICY.maxLength}
              value={confirm}
              onChange={(val: string) => {
                setConfirm(val);
                setError("");
              }}
              disabled={isVerifying}
              error={errorText}
            />
          </>
        )}
      </form>
    </Modal>
  );
}

function formatRemaining(seconds: number): string {
  if (seconds < 60) return `${seconds}초`;
  const m = Math.floor(seconds / 60);
  const sec = seconds % 60;
  return sec > 0 ? `${m}분 ${sec}초` : `${m}분`;
}
