import { devvit } from '@devvit/start/vite';
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  plugins: mode === 'test' ? [] : [devvit()],
}));
