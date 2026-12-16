import { fileURLToPath, URL } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { federation } from '@module-federation/vite';

function normalizeBase(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '/') return '/';
  return `/${trimmed.replace(/^\/+|\/+$/g, '')}/`;
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const proxyTarget = env.VITE_PROXY_TARGET || 'http://127.0.0.1:9015';
  const base = normalizeBase(env.VITE_PUBLIC_BASE);
  const sharedReact = { singleton: true, allowNodeModulesSuffixMatch: true } as const;

  return {
    base,
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
    plugins: [
      federation({
        name: 'smw-web',
        filename: 'remoteEntry.js',
        exposes: { './smw-app': './src/federation/SmwFederatedApp.tsx' },
        shared: {
          react: sharedReact,
          'react/jsx-runtime': sharedReact,
          'react-dom': sharedReact,
          'react-dom/client': sharedReact,
        },
        bundleAllCSS: true,
        manifest: true,
      }),
      react(),
    ],
    server: {
      port: 5188,
      origin: env.VITE_DEV_ORIGIN?.trim() || 'http://localhost:5188',
      // 不能用 '/smw'：它会同时命中公开静态目录 '/smw-web/'，导致深链被代理到后端。
      proxy: { '/smw/': { target: proxyTarget, changeOrigin: true } },
    },
    preview: { port: 4188 },
    test: {
      environment: 'node',
      setupFiles: ['./src/test/setup.ts'],
    },
    build: { outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 1400 },
  };
});
