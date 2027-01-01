import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';

import { Button } from '../components/Button.js';
import { Drawer, type DrawerSide } from '../components/Drawer.js';
import { FormField } from '../components/FormField.js';
import { Input } from '../components/Input.js';
import { Menu } from '../components/Menu.js';

const meta: Meta = { title: 'Controls/Drawer', parameters: { layout: 'padded' } };
export default meta;

function Demo({ side }: { side: DrawerSide }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>열기</Button>
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        title="거래 고치기"
        side={side}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>취소</Button>
            <Button variant="primary" onClick={() => setOpen(false)}>저장</Button>
          </>
        }
      >
        <FormField label="내용" htmlFor="drawer-memo">
          <Input id="drawer-memo" defaultValue="점심" />
        </FormField>
        <Menu label="거래 메뉴" items={[{ id: 'copy', label: '복사', onSelect: () => undefined }]} />
      </Drawer>
    </>
  );
}

export const Right: StoryObj = { render: () => <Demo side="right" /> };
export const Left: StoryObj = { render: () => <Demo side="left" /> };
export const Bottom: StoryObj = { render: () => <Demo side="bottom" /> };
