import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { Icon, type IconName } from "@fieldstack/controls";

import { moveItem } from "../lib/moduleOrder";

// 모듈 순서 바꾸기 (설정 → 모듈): 마우스로 끌어서 놓기 + 위·아래 단추 (휴대폰·키보드).
// 바꾼 순서를 onChange 로 알리기만 하고, 저장·되돌리기는 부르는 쪽이 한다.

export interface ModuleOrderItem {
  name: string;
  label: string;
  icon?: IconName;
  description?: string;
  /** 꺼 둔 모듈 — 순서가 없어 옮길 수 없다. 늘 목록의 맨 아래에 둘 것 */
  fixed?: boolean;
}

interface ModuleOrderListProps {
  items: ModuleOrderItem[];
  /** 옮긴 뒤의 순서 (fixed 는 빼고) */
  onChange: (names: string[]) => void;
  /** 줄 끝에 붙일 것 (켜기 스위치) */
  renderEnd?: (item: ModuleOrderItem) => ReactNode;
}

type Direction = "up" | "down";

export function ModuleOrderList({ items, onChange, renderEnd }: ModuleOrderListProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLUListElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [status, setStatus] = useState("");
  /** ▲▼로 옮긴 뒤 초점을 돌려줄 단추 (줄이 옮겨지면 초점을 잃을 수 있다) */
  const refocus = useRef<{ name: string; dir: Direction } | null>(null);

  const movable = items.filter((x) => !x.fixed);

  const move = (from: number, to: number) => {
    const item = movable[from];
    if (!item || from === to || to < 0 || to >= movable.length) return;
    onChange(moveItem(movable, from, to).map((x) => x.name));
    setStatus(t("settings.moduleOrder.moved", { name: item.label, position: to + 1, total: movable.length }));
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
        className="settings-card"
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
            className="settings-row settings-order-item"
            draggable={!item.fixed}
            data-fixed={item.fixed ? "" : undefined}
            data-dragging={dragging === i ? "" : undefined}
            data-over={over === i && dragging !== null && dragging !== i ? "" : undefined}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", item.label);
              setDragging(i);
            }}
            onDragOver={() => {
              if (dragging !== null && !item.fixed) setOver(i);
            }}
            onDragEnd={endDrag}
          >
            <span className="settings-order-grip" aria-hidden="true" />
            {item.icon && <Icon name={item.icon} size="lg" className="settings-row-icon" />}
            <div className="settings-row-text">
              <span className="settings-row-label">{item.label}</span>
              {item.description && <p>{item.description}</p>}
            </div>
            {!item.fixed && <span className="settings-order-buttons">
              {(["up", "down"] as const).map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className="settings-order-btn"
                  data-module={item.name}
                  data-dir={dir}
                  aria-label={t(`settings.moduleOrder.${dir}`, { name: item.label })}
                  disabled={dir === "up" ? i === 0 : i === movable.length - 1}
                  onClick={() => {
                    refocus.current = { name: item.name, dir };
                    move(i, dir === "up" ? i - 1 : i + 1);
                  }}
                >
                  <Icon name={dir === "up" ? "chevron-up" : "chevron-down"} />
                </button>
              ))}
            </span>}
            {renderEnd?.(item)}
          </li>
        ))}
      </ul>
      <span className="settings-order-status" role="status">{status}</span>
    </>
  );
}
