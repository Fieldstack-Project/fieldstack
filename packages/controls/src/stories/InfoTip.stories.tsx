import type { Meta, StoryObj } from '@storybook/react';

import { FormField } from '../components/FormField.js';
import { InfoTip } from '../components/InfoTip.js';
import { Input } from '../components/Input.js';

const meta: Meta = { title: 'Controls/InfoTip', parameters: { layout: 'centered' } };
export default meta;

export const Default: StoryObj = {
  render: () => (
    <span style={{ display: 'inline-flex', alignItems: 'center' }}>
      시간대
      <InfoTip about="시간대" text="만든 시각, 백업 시각, 알림 시각에 적용됩니다. 거래일이나 결제일 같은 날짜는 바뀌지 않습니다." />
    </span>
  ),
};

export const InFormField: StoryObj = {
  render: () => (
    <FormField
      label="주소"
      htmlFor="infotip-address"
      helpText="비워 두면 지금 연 주소를 씁니다."
      info="이 주소로 연 화면에서만 패스키로 로그인할 수 있습니다."
    >
      <Input id="infotip-address" />
    </FormField>
  ),
};
