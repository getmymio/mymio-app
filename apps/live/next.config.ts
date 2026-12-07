import type { NextConfig } from 'next';
const config: NextConfig = { output: 'export', basePath: '/live', trailingSlash: true,
  images: { unoptimized: true }, devIndicators: false,
  ...(process.env.MYMIO_DESKTOP_BUILD_CHECK === '1' ? {distDir: '.runtime/desktop-export'} : {}),
  env: { NEXT_PUBLIC_MYMIO_APP: 'live' },
  turbopack: { root: process.cwd() + '/../..' },
};
export default config;
