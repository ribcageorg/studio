import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

function staticDirPlugin(name: string, mountPrefix: string, srcRelDir: string, distRelDir: string): Plugin {
  const sourceDir = path.resolve(__dirname, srcRelDir);
  return {
    name,
    configureServer(server) {
      server.middlewares.use(mountPrefix, (req, res, next) => {
        const reqPath = (req.url ?? '').split('?')[0] ?? '';
        const clean = path.posix.normalize(reqPath).replace(/^\/+/, '');
        if (!clean || clean.includes('..')) {
          next();
          return;
        }
        const fullPath = path.join(sourceDir, clean);
        if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          if (fullPath.endsWith('.json')) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
          }
          fs.createReadStream(fullPath).pipe(res);
          return;
        }
        next();
      });
    },
    closeBundle() {
      if (!fs.existsSync(sourceDir)) return;
      const outDir = path.resolve(__dirname, 'dist', distRelDir);
      fs.mkdirSync(outDir, { recursive: true });
      fs.cpSync(sourceDir, outDir, { recursive: true });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [
    staticDirPlugin('ribcage-fixtures-static', '/fixtures', 'fixtures', 'fixtures'),
    staticDirPlugin('ribcage-graphs-static', '/graphs', 'src/studio/graphs', 'graphs'),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
      },
    },
  },
});
