import type { Meta, StoryObj } from '@storybook/react';

import { Badge } from '../components/Badge.js';

const meta: Meta<typeof Badge> = { title: 'Controls/Badge', component: Badge, parameters: { layout: 'padded' } };
export default meta;

export const Tones: StoryObj = {
  render: () => (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
      <Badge>보통</Badge>
      <Badge tone="accent">보는 중</Badge>
      <Badge tone="ok" icon="check">정상</Badge>
      <Badge tone="warn" icon="triangle-alert">확인 필요</Badge>
      <Badge tone="err" icon="x">실패</Badge>
      <Badge tone="info" icon="info">안내</Badge>
    </div>
  ),
};
