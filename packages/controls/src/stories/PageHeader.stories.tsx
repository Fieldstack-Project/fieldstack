import type { Meta, StoryObj } from '@storybook/react';

import { Button } from '../components/Button.js';
import { Icon } from '../components/Icon.js';
import { Menu } from '../components/Menu.js';
import { PageHeader } from '../components/PageHeader.js';

const meta: Meta<typeof PageHeader> = {
  title: 'Controls/PageHeader',
  component: PageHeader,
  parameters: { layout: 'padded' },
};
export default meta;

type Story = StoryObj<typeof PageHeader>;

export const Default: Story = {
  args: {
    title: '미디어',
    description: '본 작품과 가지고 있는 도서',
    actions: (
      <>
        <Button variant="primary">
          <Icon name="plus" /> 작품 추가
        </Button>
        <Menu items={[{ id: 'import', label: '노션 가져오기', onSelect: () => undefined }]} />
      </>
    ),
  },
};

export const WithBack: Story = { args: { title: '별빛 우체국', back: { label: '목록', href: '#' } } };
