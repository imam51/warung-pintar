import { defineConfig } from 'vite';

export default defineConfig({
  // Base relatif supaya hasil build bisa dibuka dari hosting statis mana pun.
  base: './',
  server: {
    port: 5173,
  },
});
