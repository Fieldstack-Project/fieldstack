import { iconDrawing, toIconName, type IconName } from '../icons.js';

export type IconSize = 'sm' | 'md' | 'lg' | 'xl';

export interface IconProps {
  name: IconName;
  /** sm 14 · md 16 · lg 18 · xl 28 (global.css 의 --icon-size-*) */
  size?: IconSize;
  /** 아이콘만으로 뜻을 전할 때 읽어 줄 이름. 없으면 꾸밈으로 보고 화면 읽기 프로그램에 숨긴다 */
  label?: string;
  className?: string;
}

/** 아이콘. 그림은 icons.ts 의 표에서 고르고, 색은 둘레 글자색을 따른다 */
export function Icon({ name, size = 'md', label, className = '' }: IconProps) {
  const Drawing = iconDrawing(toIconName(name));
  const classes = `fs-icon fs-icon-${size} ${className}`.trim();
  return label ? (
    <Drawing className={classes} role="img" aria-label={label} />
  ) : (
    <Drawing className={classes} aria-hidden />
  );
}
