import { defineConfig } from '@playwright/test'
import { localOrigin } from '../tests/wallet-failure-fixture'

// Deliberately excluded from regular regression runs. This target expects the
// defects of 707e215 and must fail against a repaired build.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
const baseURL = localOrigin(process.env.PX_URL || 'http://127.0.0.1:3100/')
export default defineConfig({
  testDir: '.',
  testMatch: 'wallet-baseline.ts',
  workers: 1,
  retries: 0,
  timeout: 45000,
  outputDir: '../.px-lab/wallet-baseline-results',
  preserveOutput: 'never',
  reporter: '../scripts/wallet-reporter.mjs',
  use: {
    baseURL,
    browserName: 'chromium',
    headless: true,
    locale: 'zh-CN',
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined },
    serviceWorkers: 'block',
    acceptDownloads: false,
    screenshot: 'off',
    trace: 'off',
    video: 'off',
  },
})
