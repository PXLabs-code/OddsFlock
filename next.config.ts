import type { NextConfig } from 'next'
const exporting = process.env.PX_EXPORT === '1'
const config: NextConfig = {
  // Compose publishes on IPv4 loopback. Next defaults to localhost for HMR.
  // This only affects the dev server's own assets, never API origins.
  allowedDevOrigins: ['127.0.0.1'],
  output: exporting ? 'export' : undefined,
  ...(exporting &&
    process.env.ODDSFLOCK_BUILD_ID && {
      generateBuildId: async () => process.env.ODDSFLOCK_BUILD_ID!,
    }),
  // The static build is served by worker/index.ts. It must not prerender a live API response.
  pageExtensions: exporting ? ['tsx', 'jsx', 'js'] : ['tsx', 'ts', 'jsx', 'js'],
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || '',
  trailingSlash: true,
  skipTrailingSlashRedirect: !exporting,
  devIndicators: false,
  images: { unoptimized: true },
  poweredByHeader: false,
  ...(!exporting && {
    async redirects() {
      return [
        { source: '/v4', destination: '/', permanent: false },
        { source: '/v4/', destination: '/', permanent: false },
      ]
    },
    async headers() {
      return [
        {
          source: '/:path*',
          headers: [
            { key: 'X-Content-Type-Options', value: 'nosniff' },
            { key: 'X-Frame-Options', value: 'DENY' },
            { key: 'Referrer-Policy', value: 'no-referrer' },
            {
              key: 'Permissions-Policy',
              value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
            },
            {
              key: 'Content-Security-Policy',
              value: "base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'",
            },
          ],
        },
      ]
    },
  }),
}
export default config
