import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

function createBuildVersionTag() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `v${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

export default defineConfig({
  define: {
    __APP_BUILD_VERSION__: JSON.stringify(createBuildVersionTag()),
  },
  plugins: [
    VitePWA({
      registerType: 'prompt',
      includeAssets: [
        'icons/icon-192-v2.png',
        'icons/icon-512-v2.png',
        'icons/apple-touch-icon-v2.png',
      ],
      manifest: {
        name: '打卡记工时',
        short_name: '记工时',
        description: '个人本地离线打卡记工时工具',
        lang: 'zh-CN',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#f4f5f7',
        theme_color: '#1a5ce0',
        start_url: './',
        scope: './',
        icons: [
          {
            src: 'icons/icon-192-v2.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any maskable',
          },
          {
            src: 'icons/icon-512-v2.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webp}'],
        globIgnores: ['**/node_modules/**/*', 'icons/**', 'tesseract/**'],
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            urlPattern: /\/tesseract\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'ocr-assets-v1',
              expiration: {
                maxEntries: 32,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
    }),
  ],
  server: {
    host: '0.0.0.0',
    port: 4173,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
  },
});
