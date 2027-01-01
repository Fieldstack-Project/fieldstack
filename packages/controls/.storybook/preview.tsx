import type { Preview, Decorator } from '@storybook/react';

// 색·크기 값은 웹 앱의 global.css 한 곳에 있다
import '../../../apps/web/src/styles/global.css';
import '../src/styles/index.css';

const withLook: Decorator = (Story, context) => {
  const root = document.documentElement;
  root.setAttribute('data-theme', (context.globals.theme as string) ?? 'fieldstack');
  root.setAttribute('data-mode', (context.globals.mode as string) ?? 'light');
  return <Story />;
};

const preview: Preview = {
  globalTypes: {
    theme: {
      description: 'Theme',
      defaultValue: 'fieldstack',
      toolbar: {
        title: 'Theme',
        icon: 'paintbrush',
        items: [
          { value: 'fieldstack', title: 'Fieldstack' },
          { value: 'high-contrast', title: 'High contrast' },
        ],
        dynamicTitle: true,
      },
    },
    mode: {
      description: 'Mode',
      defaultValue: 'light',
      toolbar: {
        title: 'Mode',
        icon: 'circlehollow',
        items: [
          { value: 'light', icon: 'sun', title: 'Light' },
          { value: 'dark', icon: 'moon', title: 'Dark' },
        ],
        dynamicTitle: true,
      },
    },
  },
  decorators: [withLook],
  parameters: {
    layout: 'centered',
    backgrounds: { disable: true },
  },
};

export default preview;
