import path from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  build: {
    outDir: 'dist/embed',
    emptyOutDir: true,
    cssCodeSplit: false,
    sourcemap: false,
    minify: 'esbuild',
    lib: {
      entry: path.resolve(__dirname, 'src/embed/index.ts'),
      name: 'RibcageWidgets',
      formats: ['iife'],
      fileName: () => 'ribcage-widgets.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
        assetFileNames: (assetInfo) => {
          const names = assetInfo.names ?? [];
          if (names.some((n) => n.endsWith('.css'))) {
            return 'ribcage-widgets.css';
          }
          return '[name][extname]';
        },
      },
    },
  },
});
