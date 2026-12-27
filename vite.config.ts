import { readdirSync, readFileSync } from 'node:fs';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { showcaseFiles } from './scripts/showcase.mjs';
import { localCatalogFiles } from './scripts/local-catalog.mjs';

const backendHost = process.env.BACKEND_HOST || '127.0.0.1';
const backendPort = process.env.BACKEND_PORT || '8000';
const frontendPort = Number(process.env.FRONTEND_PORT || '5177');
const backendProxyTarget = `http://${backendHost}:${backendPort}`;
const basePath = process.env.VITE_BASE_PATH || '/';

export default defineConfig(({ mode }) => {
  const demo = loadEnv(mode, 'frontend', 'VITE_DEMO_MODE').VITE_DEMO_MODE === 'true';
  const catalog = demo && mode === 'catalog';
  const collection = demo && mode === 'demo' && process.env.IPL_PAGES_COLLECTION;
  const demoFiles = () => collection ? localCatalogFiles(collection) : catalog ? localCatalogFiles() : showcaseFiles();
  return {
    root: 'frontend',
    define: { 'import.meta.env.VITE_COMMUNITY_GALLERY': JSON.stringify(Boolean(collection || catalog)) },
    base: basePath,
    plugins: [
      react(),
      {
        name: 'isolated-preview',
        apply: 'serve',
        configureServer(server) {
          const files = demo ? demoFiles() : new Map();
          // Historic checkouts can still have the old catalog under public/.
          server.middlewares.use(server.config.base + 'demo-data', (req, res) => {
            const name = 'demo-data' + (req.url || '').split('?')[0];
            const file = files.get(name);
            if (!file) {
              res.writeHead(404).end();
              return;
            }
            const mime = name.endsWith('.webp') ? 'image/webp'
              : name.endsWith('.json') ? 'application/json' : 'text/plain; charset=utf-8';
            res.writeHead(200, { 'Content-Type': mime }).end(file);
          });
        },
      },
      {
        name: 'library-notices-and-fonts',
        apply: 'build',
        generateBundle() {
          const text = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');
          const dependencies = ['react', 'react-dom', 'scheduler', 'lucide-react'];
          const notices = dependencies.map(name => {
            const dir = './node_modules/' + name + '/';
            return name + ' ' + JSON.parse(text(dir + 'package.json')).version + '\n' + text(dir + 'LICENSE');
          });
          this.emitFile({ type: 'asset', fileName: 'LICENSE.txt', source: text('./LICENSE') });
          this.emitFile({ type: 'asset', fileName: 'NOTICE.txt', source: [text('./NOTICE'), ...notices].join('\n') });
          if (demo) {
            for (const [fileName, source] of demoFiles()) {
              this.emitFile({ type: 'asset', fileName, source });
            }
          }
          const directory = new URL('./frontend/public/fonts/', import.meta.url);
          for (const name of readdirSync(directory)) {
            if (!name.endsWith('.woff2') && name !== 'OFL.txt') continue;
            this.emitFile({ type: 'asset', fileName: `fonts/${name}`, source: readFileSync(new URL(name, directory)) });
          }
        },
      },
    ],
    server: {
      port: frontendPort,
      proxy: demo ? {} : {
        '/api': backendProxyTarget,
        '/media': backendProxyTarget,
      },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      copyPublicDir: false,
      rolldownOptions: {
        output: {
          codeSplitting: {
            // Keep the framework cacheable across UI-only updates. A first
            // visit still preloads it, including when opening the generator.
            groups: [{ name: 'react', test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ }],
          },
        },
      },
    },
  };
});
