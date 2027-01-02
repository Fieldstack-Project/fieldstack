import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Icon, toIconName } from "@fieldstack/controls";

import { dropGap, gapToIndex, ReorderGesture } from "../lib/dragReorder";
import { moveItem } from "../lib/moduleOrder";
import type { ModuleSubRoute } from "../moduleRegistry";
import { NavTip } from "./NavItem";

// 사이드바 "모듈" 목록: 누르면 이동, 끌어 놓으면 순서 바꾸기 (마우스는 몇 px 움직이면, 터치는 꾹 누르면).
// 키보드는 Alt+↑/↓. 바꾼 순서를 onReorder 로 알리고, 저장·되돌리기는 AppShell 이 한다.

export interface SidebarModule {
  name: string;
  displayName: string;
  basePath: string;
  enabled: boolean;
  /** module.json 의 아이콘 이름. 모르는 이름이면 기본 아이콘 */
  icon?: string;
}

interface SidebarModuleListProps {
  modules: SidebarModule[];
  route: string;
  subRoute: string;
  moduleSubNav: Record<string, ModuleSubRoute[]>;
  onOpen: (hash: string) => void;
  onReorder: (names: string[]) => void;
  /** 사이드바를 접었는지 (이름은 도움말로) */
  collapsed?: boolean;
}

/** 목록에서 이보다 멀리 놓으면 바꾸지 않는다 (손가락이 옆으로 조금 벗어나는 것은 괜찮게) */
const DROP_MARGIN_PX = 60;

export function SidebarModuleList({ modules, route, subRoute, moduleSubNav, onOpen, onReorder, collapsed = false }: SidebarModuleListProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLUListElement>(null);
  /** 끄는 모듈과 놓일 틈 (null = 놓아도 그대로) */
  const [drag, setDrag] = useState<{ name: string; gap: number | null } | null>(null);
  const [status, setStatus] = useState("");
  const pressed = useRef<string | null>(null);
  const swallowClick = useRef(false);
  const refocus = useRef<string | null>(null);

  const labelOf = (mod: SidebarModule) => t(mod.displayName, { defaultValue: mod.name });

  const move = (name: string, to: number) => {
    const from = modules.findIndex((m) => m.name === name);
    const mod = modules[from];
    if (!mod || from === to || to < 0 || to >= modules.length) return;
    onReorder(moveItem(modules, from, to).map((m) => m.name));
    setStatus(t("settings.moduleOrder.moved", { name: labelOf(mod), position: to + 1, total: modules.length }));
  };

  /** 이 자리에 놓으면 들어갈 틈. 제자리이거나 목록에서 멀면 null */
  const gapAt = (name: string, x: number, y: number): number | null => {
    const list = listRef.current;
    const from = modules.findIndex((m) => m.name === name);
    if (!list || from === -1) return null;
    const box = list.getBoundingClientRect();
    const near =
      x >= box.left - DROP_MARGIN_PX && x <= box.right + DROP_MARGIN_PX &&
      y >= box.top - DROP_MARGIN_PX && y <= box.bottom + DROP_MARGIN_PX;
    if (!near) return null;
    const gap = dropGap(Array.from(list.children, (row) => row.getBoundingClientRect()), y);
    return gapToIndex(from, gap) === from ? null : gap;
  };

  // 끄는 동안 다시 그려져도 손짓은 하나를 이어 쓰고, 하는 일만 지금 목록 것으로 바꾼다
  const handlers = {
    onStart: () => {
      if (pressed.current) setDrag({ name: pressed.current, gap: null });
    },
    onMove: (x: number, y: number) => {
      const name = pressed.current;
      if (name) setDrag({ name, gap: gapAt(name, x, y) });
    },
    onDrop: (x: number, y: number) => {
      const name = pressed.current;
      const gap = name ? gapAt(name, x, y) : null;
      setDrag(null);
      if (name && gap !== null) move(name, gapToIndex(modules.findIndex((m) => m.name === name), gap));
    },
    onCancel: () => setDrag(null),
  };
  const latest = useRef(handlers);
  latest.current = handlers;
  const gestureRef = useRef<ReorderGesture | null>(null);
  gestureRef.current ??= new ReorderGesture({
    onStart: () => latest.current.onStart(),
    onMove: (x, y) => latest.current.onMove(x, y),
    onDrop: (x, y) => latest.current.onDrop(x, y),
    onCancel: () => latest.current.onCancel(),
  });
  const gesture = gestureRef.current;

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const onMove = (e: PointerEvent) => gesture.move(e);
    const onUp = (e: PointerEvent) => {
      if (!gesture.release(e)) return;
      // 끌고 나서 오는 click 은 이동이 아니다. click 이 안 오는 경우(다른 곳에서 뗌)도 있어 잠깐만 막는다
      swallowClick.current = true;
      window.setTimeout(() => { swallowClick.current = false; }, 300);
    };
    const onCancel = () => gesture.cancel();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !gesture.dragging) return;
      e.preventDefault();
      gesture.abort();
    };
    // 끄는 중에만 스크롤을 막는다. iOS 는 누르기 전부터 달려 있어야 막을 수 있어 늘 달아 둔다
    const onTouchMove = (e: TouchEvent) => {
      if (gesture.dragging && e.cancelable) e.preventDefault();
    };
    // 꾹 누르면 뜨는 브라우저 메뉴가 끌기를 끊지 않게 (마우스 오른쪽 단추는 그대로)
    const onContextMenu = (e: Event) => {
      if (gesture.active) e.preventDefault();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    window.addEventListener("keydown", onKey, true);
    list.addEventListener("touchmove", onTouchMove, { passive: false });
    list.addEventListener("contextmenu", onContextMenu);
    return () => {
      gesture.cancel();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKey, true);
      list.removeEventListener("touchmove", onTouchMove);
      list.removeEventListener("contextmenu", onContextMenu);
    };
  }, [gesture]);

  // 키보드로 옮긴 줄에 초점을 되돌린다 (줄이 옮겨지면 초점을 잃을 수 있다)
  useEffect(() => {
    const name = refocus.current;
    if (!name) return;
    refocus.current = null;
    const row = Array.from(listRef.current?.children ?? []).find((el) => el instanceof HTMLElement && el.dataset["module"] === name);
    row?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [modules]);

  const canReorder = modules.length > 1;

  return (
    <>
      <ul
        ref={listRef}
        className="shell-nav-list shell-module-list"
        aria-label={t("sidebar.moduleMenu")}
        data-reordering={drag ? "" : undefined}
        onClickCapture={(e) => {
          if (!swallowClick.current) return;
          swallowClick.current = false;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {modules.length === 0 && <li className="shell-nav-empty">{t("nav.noModules")}</li>}
        {modules.map((mod, i) => {
          const isActive = route === mod.name;
          const subItems = moduleSubNav[mod.name];
          const label = labelOf(mod);
          return (
            <li
              key={mod.name}
              data-module={mod.name}
              data-dragging={drag?.name === mod.name ? "" : undefined}
              data-drop={drag?.gap === i ? "before" : drag?.gap === modules.length && i === modules.length - 1 ? "after" : undefined}
            >
              {/* 모듈 루트 버튼 — 끌기는 이 단추를 잡았을 때만 */}
              <NavTip text={label} show={collapsed}>
                <button
                  type="button"
                  className="shell-nav-item"
                  aria-current={isActive && !subRoute ? "page" : undefined}
                  aria-keyshortcuts={canReorder ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
                  onPointerDown={(e) => {
                    if (!canReorder || e.button !== 0) return;
                    if (gesture.press(e.nativeEvent)) pressed.current = mod.name;
                  }}
                  onKeyDown={(e) => {
                    if (!canReorder || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                    e.preventDefault();
                    e.stopPropagation();
                    refocus.current = mod.name;
                    move(mod.name, e.key === "ArrowUp" ? i - 1 : i + 1);
                  }}
                  onClick={() => onOpen(mod.name)}
                >
                  <Icon name={toIconName(mod.icon)} size="lg" />
                  <span className="shell-nav-text">{label}</span>
                </button>
              </NavTip>

              {/* 서브 네비게이션 — 해당 모듈이 활성화됐을 때만 표시 */}
              {!collapsed && isActive && subItems && subItems.length > 0 && (
                <ul className="shell-subnav-list" aria-label={t("sidebar.subMenu", { name: label })}>
                  {subItems.map((sub) => (
                    <li key={sub.key}>
                      <button
                        type="button"
                        className="shell-subnav-item"
                        aria-current={subRoute === sub.key ? "page" : undefined}
                        onClick={() => onOpen(sub.key ? `${mod.name}/${sub.key}` : mod.name)}
                      >
                        {sub.icon && <Icon name={sub.icon} size="sm" />}
                        <span className="shell-subnav-text">{sub.label}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      <span className="shell-module-status" role="status">{status}</span>
    </>
  );
}
