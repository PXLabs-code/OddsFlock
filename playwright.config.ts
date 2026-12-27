import { defineConfig, devices } from '@playwright/test'
import { existsSync } from 'node:fs'
// Login dialogs can contain a complete address. Do not save an automatic
// accessibility snapshot or trace of sign-in credentials on a test failure.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
const path = process.env.CHROMIUM_PATH || '/usr/bin/chromium'
const launchOptions = existsSync(path) ? { executablePath: path } : undefined
const extras =
  process.env.PX_ALL_BROWSERS === '1'
    ? [
        {
          name: 'iPhone',
          use: { ...devices['iPhone 13'], browserName: 'webkit' as const, deviceScaleFactor: 1 },
        },
        {
          name: 'iPad',
          use: { ...devices['iPad Pro 11'], browserName: 'webkit' as const, deviceScaleFactor: 1 },
        },
        {
          name: 'Firefox',
          use: { browserName: 'firefox' as const, viewport: { width: 1366, height: 900 } },
        },
      ]
    : []
export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  timeout: 70000,
  expect: { timeout: 10000 },
  workers: 2,
  fullyParallel: false,
  preserveOutput: 'never',
  reporter: 'list',
  use: {
    baseURL: process.env.PX_URL || 'http://localhost:3100/',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    { name: 'desktop', use: { launchOptions, viewport: { width: 1440, height: 960 } } },
    {
      name: 'mobile',
      use: {
        launchOptions,
        isMobile: true,
        hasTouch: true,
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 1,
      },
    },
    ...extras,
  ],
})
