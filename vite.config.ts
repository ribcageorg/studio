import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

function fixturesStaticPlugin(): Plugin {
  const fixturesDir = path.resolve(__dirname, 'fixtures');
  return {
    name: 'ribcage-fixtures-static',
    configureServer(server) {
      server.middlewares.use('/fixtures', (req, res, next) => {
        const reqPath = (req.url ?? '').split('?')[0] ?? '';
        const clean = path.posix.normalize(reqPath).replace(/^\/+/, '');
        if (!clean || clean.includes('..')) {
          next();
          return;
        }
        const fullPath = path.join(fixturesDir, clean);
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
      if (!fs.existsSync(fixturesDir)) return;
      const outFixtures = path.resolve(__dirname, 'dist', 'fixtures');
      fs.mkdirSync(outFixtures, { recursive: true });
      fs.cpSync(fixturesDir, outFixtures, { recursive: true });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [fixturesStaticPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        widgets: path.resolve(__dirname, 'widgets.html'),
      },
    },
  },
});
