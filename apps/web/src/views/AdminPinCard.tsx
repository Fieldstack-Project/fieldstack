import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Button, Card, FormField, Icon, PinInput } from "@fieldstack/controls";
import { ADMIN_PIN_POLICY, checkNewAdminPin, isEasyAdminPin } from "@fieldstack/core/browser";

import { apiFetch } from "../lib/apiFetch";

// 로그인과 보안 화면의 "관리자 PIN 변경" 카드. 위의 저장 단추와 상관없이 따로 저장한다.

export function AdminPinCard() {
  const { t } = useTranslation();
  const [currentPin, setCurrentPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const digits = { min: ADMIN_PIN_POLICY.minLength, max: ADMIN_PIN_POLICY.maxLength };
  const short = [currentPin, newPin, confirmPin].some((pin) => pin.length < ADMIN_PIN_POLICY.minLength);

  const again = () => {
    setCurrentPin("");
    setNewPin("");
    setConfirmPin("");
    setError("");
    setDone(false);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const problem = checkNewAdminPin(newPin);
    if (problem === "format") { setError(t("adminPin.format", digits)); return; }
    if (problem === "easy") { setError(t("adminPin.easy")); return; }
    if (newPin !== confirmPin) { setError(t("admin.pin.mismatch")); setConfirmPin(""); return; }
    setBusy(true);
    setError("");
    try {
      const res = await apiFetch("/admin/change-pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPin, newPin }),
      });
      const json = (await res.json()) as { success: boolean; error?: string };
      if (!res.ok || !json.success) {
        setError(typeof json.error === "string" ? json.error : t("admin.pin.changeFailed"));
        setCurrentPin("");
        return;
      }
      setDone(true);
    } catch {
      setError(t("admin.err.server"));
    } finally {
      setBusy(false);
    }
  };

  const field = (id: string, label: string, length: number, value: string, set: (pin: string) => void) => (
    <FormField label={label} htmlFor={id}>
      <PinInput id={id} length={length} value={value} onChange={(pin) => { set(pin); setError(""); }} />
    </FormField>
  );

  return (
    <Card icon="lock-keyhole" title={t("admin.pin.title")} description={t("admin.pin.desc")}>
      {done ? (
        <div className="admin-pin-success">
          <Icon name="circle-check" size="xl" className="admin-pin-success-icon" />
          <p className="admin-pin-success-title">{t("admin.pin.changed")}</p>
          <p className="admin-pin-success-desc">{t("admin.pin.changedDesc")}</p>
          <Button size="sm" type="button" onClick={again}>{t("admin.pin.again")}</Button>
        </div>
      ) : (
        <form className="admin-pin-form" onSubmit={(e) => void submit(e)} noValidate>
          {field("pin-current", t("admin.pin.current"), ADMIN_PIN_POLICY.legacyMaxLength, currentPin, setCurrentPin)}
          {field("pin-new", t("admin.pin.new"), ADMIN_PIN_POLICY.maxLength, newPin, setNewPin)}
          {newPin.length >= ADMIN_PIN_POLICY.minLength && isEasyAdminPin(newPin) ? (
            <p className="admin-pin-error" role="alert">{t("adminPin.easy")}</p>
          ) : (
            <p className="admin-help-text">{t("adminPin.hint", digits)} {t("admin.pin.lockNote")}</p>
          )}
          {field("pin-confirm", t("admin.pin.confirm"), ADMIN_PIN_POLICY.maxLength, confirmPin, setConfirmPin)}
          {error && <p className="admin-pin-error" role="alert">{error}</p>}
          <div>
            <Button type="submit" disabled={short || busy} loading={busy}>{t("admin.pin.submit")}</Button>
          </div>
        </form>
      )}
    </Card>
  );
}
