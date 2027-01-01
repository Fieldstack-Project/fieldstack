import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';

import { Icon } from '../components/Icon.js';
import { Menu, type MenuItem } from '../components/Menu.js';

const meta: Meta = { title: 'Controls/Menu', parameters: { layout: 'padded' } };
export default meta;

function Demo({ withText = false, align }: { withText?: boolean; align?: 'start' | 'end' }) {
  const [last, setLast] = useState('없음');
  const pick = (label: string) => () => setLast(label);
  const items: MenuItem[] = [
    { id: 'edit', label: '고치기', icon: 'pencil', onSelect: pick('고치기') },
    { id: 'link', label: '링크 복사', icon: 'link', onSelect: pick('링크 복사') },
    { id: 'move', label: '옮기기', icon: 'arrow-right', disabled: true, onSelect: pick('옮기기') },
    { id: 'delete', label: '지우기', icon: 'x', danger: true, separated: true, onSelect: pick('지우기') },
  ];
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-4)', paddingInline: 160, color: 'var(--text)' }}>
      <Menu
        label={withText ? undefined : '항목 메뉴'}
        align={align}
        items={items}
        variant={withText ? 'secondary' : 'ghost'}
        trigger={withText ? <>동작 <Icon name="chevron-down" /></> : undefined}
      />
      <span>마지막으로 고른 것: {last}</span>
    </div>
  );
}

export const Default: StoryObj = { render: () => <Demo /> };
export const WithText: StoryObj = { render: () => <Demo withText align="start" /> };
