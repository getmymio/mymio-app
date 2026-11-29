import type { NextConfig } from 'next';
const config: NextConfig = { output: 'export', basePath: '/studio', trailingSlash: true,
  images: { unoptimized: true }, devIndicators: false,
  env: { NEXT_PUBLIC_MYMIO_APP: 'studio' },
  turbopack: { root: process.cwd() + '/../..' },
};
export default config;
