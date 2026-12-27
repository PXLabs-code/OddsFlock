// Run in the network-isolated Compose QA service. Production-mode tests do
// not exercise the development WebSocket or the default Next dev bind host.
import { defineConfig } from '@playwright/test'
import common from '../playwright.config'

const baseURL = 'http://127.0.0.1:3000/'
export default defineConfig({
  ...common,
  testDir: '../tests',
  testMatch: 'signin.spec.ts',
  projects: common.projects?.filter(({ name }) => name === 'desktop'),
  use: { ...common.use, baseURL },
  workers: 1,
  retries: 0,
  reporter: '../scripts/wallet-reporter.mjs',
  outputDir: '../.px-lab/docker-dev',
  webServer: {
    cwd: process.cwd(),
    command: 'npm run dev',
    env: { PORT: '3000' },
    url: baseURL,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'ignore',
  },
})
