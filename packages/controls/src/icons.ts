// ── 아이콘 표: 이름 → 그림 ─────────────────────────────────────────────
// 앱의 모든 아이콘은 이 파일 하나에서 정한다. 화면·모듈은 그림을 모르고 이름만 쓴다: <Icon name="wallet" />
//
// 직접 만든 아이콘으로 바꾸려면 오른쪽 그림만 바꾸면 된다 (화면 코드는 그대로):
//
//   const MyWallet: IconDrawing = (props) => (
//     <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...props}>
//       <path d="..." />
//     </svg>
//   );
//   ...
//   wallet: MyWallet,
//
// (JSX 를 쓰려면 이 파일 이름을 icons.tsx 로 바꾼다. 크기와 선 굵기는 styles/icon.css 가 정하므로 그림에 적지 않는다.)
//
// 지금 그림은 Lucide (ISC — 전문은 apps/web/public/licenses/Lucide-ISC.txt).
// lucide-react 를 부르는 곳은 이 파일뿐이어야 한다 — apps/web/test/icons.test.ts 가 확인한다.

import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bell,
  Blocks,
  BookOpen,
  CalendarSync,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ChevronsUpDown,
  ChevronUp,
  Circle,
  CircleCheck,
  CircleX,
  Clapperboard,
  DatabaseBackup,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  Film,
  Fingerprint,
  HardDrive,
  House,
  Info,
  KeyRound,
  Link,
  Lock,
  LockKeyhole,
  LogIn,
  LogOut,
  Mail,
  Menu,
  Monitor,
  Moon,
  PanelLeft,
  Pencil,
  Plug,
  Plus,
  RotateCcw,
  ScrollText,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Sun,
  Ticket,
  TriangleAlert,
  Tv,
  User,
  Users,
  Wallet,
  Waypoints,
  X,
} from 'lucide-react';
import type { ComponentType } from 'react';

/** 그림이 받는 값 — 받은 그대로 <svg> 에 넘기면 된다 */
export interface IconDrawingProps {
  className?: string;
  role?: 'img';
  'aria-hidden'?: boolean;
  'aria-label'?: string;
}

export type IconDrawing = ComponentType<IconDrawingProps>;

const ICONS = {
  // 메뉴
  home: House,
  bell: Bell,
  blocks: Blocks, // 모듈·마켓, 그리고 모르는 이름일 때의 기본 아이콘
  settings: Settings,
  shield: Shield,
  'log-out': LogOut,
  menu: Menu,
  'panel-left': PanelLeft,
  ellipsis: Ellipsis,

  // 모듈 (module.json 의 icon)
  wallet: Wallet,
  'calendar-sync': CalendarSync,
  clapperboard: Clapperboard,

  // 관리자
  activity: Activity,
  'hard-drive': HardDrive,
  'database-backup': DatabaseBackup,
  user: User,
  users: Users,
  waypoints: Waypoints,
  'rotate-ccw': RotateCcw,
  'lock-keyhole': LockKeyhole,
  'scroll-text': ScrollText,
  plug: Plug, // 외부 API

  // 화면 모드
  sun: Sun,
  moon: Moon,
  monitor: Monitor,

  // 로그인·보안
  lock: Lock,
  'shield-check': ShieldCheck,
  'key-round': KeyRound,
  fingerprint: Fingerprint, // 패스키
  'log-in': LogIn,
  mail: Mail,
  ticket: Ticket,
  eye: Eye,
  'eye-off': EyeOff,

  // 상태
  check: Check,
  'circle-check': CircleCheck,
  'circle-x': CircleX,
  'triangle-alert': TriangleAlert,
  info: Info,
  circle: Circle,

  // 동작
  plus: Plus,
  x: X,
  search: Search,
  pencil: Pencil,
  link: Link,
  'external-link': ExternalLink,

  // 방향
  'arrow-up': ArrowUp,
  'arrow-down': ArrowDown,
  'arrow-left': ArrowLeft,
  'arrow-right': ArrowRight,
  'chevron-up': ChevronUp,
  'chevron-down': ChevronDown,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevrons-left': ChevronsLeft,
  'chevrons-right': ChevronsRight,
  'chevrons-up-down': ChevronsUpDown,

  // 미디어
  film: Film,
  tv: Tv,
  'book-open': BookOpen,
} satisfies Record<string, IconDrawing>;

export type IconName = keyof typeof ICONS;

/** 모르는 이름이 왔을 때 그리는 아이콘 */
export const DEFAULT_ICON: IconName = 'blocks';

export const ICON_NAMES = Object.keys(ICONS) as IconName[];

export function isIconName(value: unknown): value is IconName {
  return typeof value === 'string' && Object.hasOwn(ICONS, value);
}

/** module.json 처럼 밖에서 온 값을 아이콘 이름으로. 모르는 이름·예전 이모지·빈 값은 기본 아이콘 */
export function toIconName(value: unknown): IconName {
  return isIconName(value) ? value : DEFAULT_ICON;
}

export function iconDrawing(name: IconName): IconDrawing {
  return ICONS[name];
}
