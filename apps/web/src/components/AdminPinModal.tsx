import { useEffect, useState, type FormEvent } from "react";

import { Button, Modal, PinInput } from "@fieldstack/controls";
import { ADMIN_PIN_POLICY } from "@fieldstack/core/browser";

import { apiFetch } from "../lib/apiFetch";

// 시도 횟수 제한은 서버가 한다 (연속 5번 틀리면 잠김, 잠금 시간은 점점 늘어남).
// 잠기면 서버가 429와 남은 시간(retryAfterSeconds)을 알려 주고, 화면은 그 시간을 센다.

interface AdminPinModalProps {
  onVerified: () => void;
  onClose: () => void;
}

export function AdminPinModal({ onVerified, onClose }: AdminPinModalProps) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [isVerifying, setIsVerifying] = useState(false);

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

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isLocked || pin.length < ADMIN_PIN_POLICY.minLength || isVerifying) return;

    setIsVerifying(true);
    try {
      const res = await apiFetch("/admin/verify-pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
      });

      if (res.ok) {
        onVerified();
        return;
      }

      setPin("");
      const json = await res.json().catch(() => ({})) as { error?: string; retryAfterSeconds?: number };
      if (res.status === 429 && json.retryAfterSeconds) {
        setLockedUntil(Date.now() + json.retryAfterSeconds * 1000);
        setError("PIN을 너무 많이 틀려 잠시 잠겼습니다");
      } else if (res.status === 403) {
        setError("PIN이 올바르지 않습니다.");
      } else {
        setError(json.error ?? "PIN을 확인하지 못했습니다.");
      }
    } catch {
      setError("서버 연결 오류. 다시 시도해주세요.");
      setPin("");
    } finally {
      setIsVerifying(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="관리자 인증"
      size="sm"
      footer={
        <>
          <Button type="button" onClick={onClose} disabled={isVerifying}>취소</Button>
          <Button
            variant="primary"
            type="submit"
            form="pin-form"
            disabled={pin.length < ADMIN_PIN_POLICY.minLength || isLocked || isVerifying}
            loading={isVerifying}
          >
            확인
          </Button>
        </>
      }
    >
      <div className="pin-modal-header">
        <span className="pin-modal-icon" aria-hidden="true">🔐</span>
        <p className="pin-modal-desc">관리자 PIN을 입력하세요. 인증은 30분간 유효합니다.</p>
      </div>

      <form id="pin-form" onSubmit={handleSubmit} noValidate>
        <PinInput
          length={ADMIN_PIN_POLICY.legacyMaxLength}
          value={pin}
          onChange={(val: string) => {
            setPin(val);
            if (!isLocked) setError("");
          }}
          disabled={isLocked || isVerifying}
          error={error ? (isLocked ? `${error} — ${formatRemaining(remaining)} 뒤에 다시 할 수 있습니다` : error) : undefined}
        />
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
