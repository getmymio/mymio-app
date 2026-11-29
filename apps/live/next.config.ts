import type { NextConfig } from 'next';
const config: NextConfig = { output: 'export', basePath: '/live', trailingSlash: true,
  images: { unoptimized: true }, devIndicators: false,
  env: { NEXT_PUBLIC_MYMIO_APP: 'live' },
  turbopack: { root: process.cwd() + '/../..' },
};
export default config;
