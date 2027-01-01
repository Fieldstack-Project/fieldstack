import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Icon } from "@fieldstack/controls";

import { moveItem } from "../lib/moduleOrder";

// 모듈 순서 바꾸기 (개인 설정 → 모듈): 마우스로 끌어서 놓기 + ▲▼ (휴대폰·키보드).
// 바꾼 순서를 onChange 로 알리기만 하고, 저장은 설정 창의 저장 단추가 한다.

interface ModuleOrderListProps {
  items: { name: string; label: string }[];
  onChange: (names: string[]) => void;
}

type Direction = "up" | "down";

export function ModuleOrderList({ items, onChange }: ModuleOrderListProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLUListElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [status, setStatus] = useState("");
  /** ▲▼로 옮긴 뒤 초점을 돌려줄 단추 (줄이 옮겨지면 초점을 잃을 수 있다) */
  const refocus = useRef<{ name: string; dir: Direction } | null>(null);

  const move = (from: number, to: number) => {
    const item = items[from];
    if (!item || from === to || to < 0 || to >= items.length) return;
    onChange(moveItem(items, from, to).map((x) => x.name));
    setStatus(t("settings.moduleOrder.moved", { name: item.label, position: to + 1, total: items.length }));
  };

  useEffect(() => {
    const target = refocus.current;
    if (!target) return;
    refocus.current = null;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []).filter(
      (b) => b.dataset["module"] === target.name && !b.disabled,
    );
    // 맨 위·맨 아래에 닿아 그 단추가 꺼졌으면 반대쪽 단추로
    (buttons.find((b) => b.dataset["dir"] === target.dir) ?? buttons[0])?.focus();
  }, [items]);

  const endDrag = () => {
    setDragging(null);
    setOver(null);
  };

  return (
    <>
      {/* 놓기는 목록 전체가 받는다 — 줄 사이 틈에 놓아도 표시된 자리로 */}
      <ul
        className="settings-module-list"
        ref={listRef}
        onDragOver={(e) => {
          if (dragging !== null) e.preventDefault();
        }}
        onDrop={(e) => {
          if (dragging === null) return;
          e.preventDefault();
          if (over !== null) move(dragging, over);
          endDrag();
        }}
      >
        {items.map((item, i) => (
          <li
            key={item.name}
            className="settings-order-item"
            draggable
            data-dragging={dragging === i ? "" : undefined}
            data-over={over === i && dragging !== null && dragging !== i ? "" : undefined}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", item.label);
              setDragging(i);
            }}
            onDragOver={() => {
              if (dragging !== null) setOver(i);
            }}
            onDragEnd={endDrag}
          >
            <span className="settings-order-grip" aria-hidden="true" />
            <span className="settings-order-name">{item.label}</span>
            <span className="settings-order-buttons">
              {(["up", "down"] as const).map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className="settings-order-btn"
                  data-module={item.name}
                  data-dir={dir}
                  aria-label={t(`settings.moduleOrder.${dir}`, { name: item.label })}
                  disabled={dir === "up" ? i === 0 : i === items.length - 1}
                  onClick={() => {
                    refocus.current = { name: item.name, dir };
                    move(i, dir === "up" ? i - 1 : i + 1);
                  }}
                >
                  <Icon name={dir === "up" ? "chevron-up" : "chevron-down"} />
                </button>
              ))}
            </span>
          </li>
        ))}
      </ul>
      <span className="settings-order-status" role="status">{status}</span>
    </>
  );
}
