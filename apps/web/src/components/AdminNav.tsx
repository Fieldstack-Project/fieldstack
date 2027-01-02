import { useTranslation } from "react-i18next";

import { ADMIN_GROUPS, ADMIN_STATUS, type AdminSection } from "../lib/adminSections";
import { NavItem } from "./NavItem";

interface AdminNavProps {
  section: AdminSection;
  collapsed: boolean;
  onOpen: (section: AdminSection) => void;
  onLeave: () => void;
}

/** 관리자 화면에 있을 때 사이드바에 보이는 메뉴 (앱 메뉴 대신) */
export function AdminNav({ section, collapsed, onOpen, onLeave }: AdminNavProps) {
  const { t } = useTranslation();
  const item = ({ id, icon }: (typeof ADMIN_GROUPS)[number]["items"][number]) => (
    <li key={id}>
      <NavItem icon={icon} label={t(`admin.sections.${id}`)} current={section === id} collapsed={collapsed} onClick={() => onOpen(id)} />
    </li>
  );

  return (
    <>
      <ul className="shell-nav-list">
        <li>
          <NavItem icon="chevron-left" label={t("admin.backToApp")} collapsed={collapsed} onClick={onLeave} />
        </li>
      </ul>
      <p className="shell-nav-label" id="admin-nav-top">{t("nav.admin")}</p>
      <ul className="shell-nav-list" aria-labelledby="admin-nav-top">{item(ADMIN_STATUS)}</ul>
      {ADMIN_GROUPS.map((group) => (
        <div key={group.id}>
          <p className="shell-nav-label" id={`admin-nav-${group.id}`}>{t(`admin.groups.${group.id}`)}</p>
          <ul className="shell-nav-list" aria-labelledby={`admin-nav-${group.id}`}>{group.items.map(item)}</ul>
        </div>
      ))}
    </>
  );
}
