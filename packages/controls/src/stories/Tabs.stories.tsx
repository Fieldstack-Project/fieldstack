import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';

import { Tabs, type TabItem } from '../components/Tabs.js';

const meta: Meta = { title: 'Controls/Tabs', parameters: { layout: 'padded' } };
export default meta;

type Id = 'all' | 'watching' | 'done' | 'later';
const ITEMS: TabItem<Id>[] = [
  { id: 'all', label: '전체', icon: 'clapperboard', badge: 42 },
  { id: 'watching', label: '보는 중', badge: 5 },
  { id: 'later', label: '나중에', disabled: true },
  { id: 'done', label: '다 봄' },
];

function Demo({ width }: { width?: number }) {
  const [value, setValue] = useState<Id>('all');
  return (
    <div style={{ width }}>
      <Tabs label="보기" items={ITEMS} value={value} onChange={setValue}>
        <p style={{ margin: 0, color: 'var(--text)' }}>{ITEMS.find((i) => i.id === value)?.label} 탭의 내용</p>
      </Tabs>
    </div>
  );
}

export const Default: StoryObj = { render: () => <Demo /> };
export const Narrow: StoryObj = { render: () => <Demo width={220} /> };
