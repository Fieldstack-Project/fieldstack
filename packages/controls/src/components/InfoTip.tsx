import { controlLabels } from '../labels.js';
import { Icon } from './Icon.js';
import { Tooltip } from './Tooltip.js';

export interface InfoTipProps {
  /** 무엇의 설명인지 — 화면 읽기 프로그램이 "시간대 설명"처럼 읽는다 */
  about: string;
  /** 설명 (한두 문장) */
  text: string;
}

/**
 * 이름 옆의 작은 (i). 마우스를 대거나 키보드로 들어오거나 누르면(터치) 설명이 보인다.
 * 꼭 알아야 하는 말은 항목 아래 한 줄로 쓰고, 자세한 것만 여기에 둔다.
 * <label> 안에 넣지 말 것 — 눌렀을 때 옆 칸까지 함께 눌린다.
 */
export function InfoTip({ about, text }: InfoTipProps) {
  return (
    <Tooltip text={text} press>
      <button type="button" className="fs-infotip" aria-label={controlLabels().info(about)}>
        <Icon name="info" size="sm" />
      </button>
    </Tooltip>
  );
}
