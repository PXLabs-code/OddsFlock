import { defineConfig } from '@playwright/test'
import { existsSync } from 'node:fs'
const path = process.env.CHROMIUM_PATH || '/usr/bin/chromium'
export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  timeout: 70000,
  expect: { timeout: 10000 },
  workers: 2,
  fullyParallel: false,
  reporter: 'list',
  use: {
    baseURL: process.env.PX_URL || 'http://localhost:3100/',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    launchOptions: existsSync(path) ? { executablePath: path } : undefined,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 960 } } },
    {
      name: 'mobile',
      use: {
        isMobile: true,
        hasTouch: true,
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 1,
      },
    },
  ],
})
