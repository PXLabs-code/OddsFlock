import type { NextConfig } from 'next'
const config: NextConfig = {
  output: process.env.PX_EXPORT === '1' ? 'export' : undefined,
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || '',
  trailingSlash: true,
  devIndicators: false,
  images: { unoptimized: true },
  poweredByHeader: false,
}
export default config
