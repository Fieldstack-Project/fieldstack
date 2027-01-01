import type { Meta, StoryObj } from '@storybook/react';

import { Icon } from '../components/Icon.js';
import { ICON_NAMES } from '../icons.js';

const meta: Meta<typeof Icon> = { title: 'Controls/Icon', component: Icon, parameters: { layout: 'padded' } };
export default meta;

/** 쓸 수 있는 이름 전부 (표는 src/icons.ts) */
export const All: StoryObj = {
  render: () => (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: 'var(--space-3)' }}>
      {ICON_NAMES.map((name) => (
        <div key={name} style={{ display: 'grid', justifyItems: 'center', gap: 'var(--space-2)', fontSize: 'var(--font-size-caption)', color: 'var(--text-muted)' }}>
          <Icon name={name} size="lg" />
          {name}
        </div>
      ))}
    </div>
  ),
};

export const Sizes: StoryObj = {
  render: () => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-4)', color: 'var(--text)' }}>
      {(['sm', 'md', 'lg', 'xl'] as const).map((size) => (
        <Icon key={size} name="wallet" size={size} />
      ))}
    </div>
  ),
};

/** 글자 없이 뜻을 전하는 아이콘에는 label 을 준다 */
export const WithLabel: StoryObj<typeof Icon> = { args: { name: 'triangle-alert', label: '확인 필요' } };
