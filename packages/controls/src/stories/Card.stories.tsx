import type { Meta, StoryObj } from '@storybook/react';

import { Badge } from '../components/Badge.js';
import { Button } from '../components/Button.js';
import { Card } from '../components/Card.js';

const meta: Meta<typeof Card> = { title: 'Controls/Card', component: Card, parameters: { layout: 'padded' } };
export default meta;

type Story = StoryObj<typeof Card>;

export const Default: Story = {
  args: {
    title: '이번 달 지출',
    description: '12월 1일부터 오늘까지',
    icon: 'wallet',
    actions: <Button size="sm">자세히</Button>,
    children: <p style={{ margin: 0, fontSize: 'var(--font-size-title)' }}>428,000원</p>,
    footer: <Badge tone="ok" icon="check">지난달보다 적음</Badge>,
  },
};

export const BodyOnly: Story = { args: { children: '제목 없는 카드' } };
