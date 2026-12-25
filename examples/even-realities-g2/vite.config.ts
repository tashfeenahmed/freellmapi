import { defineConfig } from 'vite';
import tsconfigPaths from 'vite-tsconfig-paths';

export default defineConfig({
  root: __dirname,
  publicDir: './public',
  plugins: [tsconfigPaths()],
  resolve: {
    alias: {
      '@evenrealities/even_hub_sdk': '@evenrealities/even_hub_sdk',
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Format for browser usage
        format: 'iife',
        // Global variable name for the IIFE
        name: 'EvenG2Example',
      },
    },
    outDir: './dist',
  },
});