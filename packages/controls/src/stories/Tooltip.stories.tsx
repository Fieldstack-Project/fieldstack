import type { Meta, StoryObj } from '@storybook/react';

import { Button } from '../components/Button.js';
import { Icon } from '../components/Icon.js';
import { Tooltip } from '../components/Tooltip.js';

const meta: Meta = { title: 'Controls/Tooltip', parameters: { layout: 'centered' } };
export default meta;

export const Default: StoryObj = {
  render: () => (
    <div style={{ display: 'flex', gap: 'var(--space-3)' }}>
      <Tooltip text="마지막 백업부터 지금까지 바뀐 것만 담습니다">
        <Button>바뀐 것만 백업</Button>
      </Tooltip>
      <Tooltip text="설정" side="bottom">
        <Button variant="ghost" aria-label="설정">
          <Icon name="settings" />
        </Button>
      </Tooltip>
    </div>
  ),
};
