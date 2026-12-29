import { defineConfig } from '@playwright/test'
import { existsSync } from 'node:fs'
import { browserLaunch } from './tests/browser-launch.mjs'

process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
const executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium'
const port = '3177'
const baseURL = 'http://127.0.0.1:' + port

export default defineConfig({
  testDir: process.cwd() + '/tests/e2e',
  testMatch: '**/*.e2e.ts',
  retries: 0,
  workers: 1,
  timeout: 60000,
  expect: { timeout: 10000 },
  preserveOutput: 'never',
  outputDir: process.cwd() + '/.px-lab/browser',
  reporter: 'list',
  projects: (['chromium', 'firefox', 'webkit'] as const).map((browserName) => ({
    name: browserName,
    use: {
      browserName,
      launchOptions:
        browserName === 'chromium' && existsSync(executablePath)
          ? { executablePath }
          : browserLaunch(browserName),
    },
  })),
  use: {
    baseURL,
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
    command:
      'node --import ./tests/e2e/e2e-source.mjs node_modules/next/dist/bin/next start -H 127.0.0.1 -p ' +
      port,
    url: baseURL + '/',
    timeout: 60000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10000 },
  },
})
