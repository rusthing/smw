import { fileURLToPath, URL } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { federation } from '@module-federation/vite';
import { scopeUtilities } from './vite-plugin-scope-utilities.mjs';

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
        dts: false,
        // 不生成 @mf-types 类型包：同一 workspace 内各端直接引用源码类型，运行时不消费该 zip；
        // 构建容器里没有 zip 命令，插件只会留下 0 字节 @mf-types.zip 并让 mf-manifest 指向它。
      }),
      react(),
      tailwindcss(),
      // Tailwind 工具类收在 .smw-federated 内，独立站与联邦窗口共用同一套令牌
      scopeUtilities('.smw-federated'),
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
