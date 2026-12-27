import { defineConfig } from '@playwright/test'
import { existsSync } from 'node:fs'

process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
const executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium'
const browserName = process.env.ODDSFLOCK_TEST_BROWSER ?? 'chromium'
if (browserName !== 'chromium' && browserName !== 'webkit' && browserName !== 'firefox')
  throw new Error('Unknown ODDSFLOCK_TEST_BROWSER')
const port = '3177'
const baseURL = 'http://127.0.0.1:' + port

export default defineConfig({
  testDir: '../tests/v4',
  testMatch: '**/*.e2e.ts',
  retries: 0,
  workers: 1,
  timeout: 60000,
  expect: { timeout: 10000 },
  preserveOutput: 'never',
  outputDir: '../.px-lab/v4-browser',
  reporter: 'list',
  use: {
    baseURL,
    browserName,
    launchOptions: browserName === 'chromium' && existsSync(executablePath) ? { executablePath } : {},
    locale: 'zh-CN',
    timezoneId: 'UTC',
    viewport: { width: 1440, height: 960 },
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    serviceWorkers: 'block',
    acceptDownloads: false,
  },
  webServer: {
    cwd: process.cwd(),
    command: 'node scripts/v4-lab.mjs test ' + port,
    url: baseURL + '/v4/',
    timeout: 60000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10000 },
  },
})
