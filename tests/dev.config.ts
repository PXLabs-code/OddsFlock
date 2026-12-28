import { defineConfig } from '@playwright/test'
import base from '../playwright.config'

export default defineConfig({
  ...base,
  projects: base.projects?.filter((project) => project.name === 'chromium'),
  grep: /first visit|saved favorites/,
  webServer: {
    ...base.webServer,
    command:
      'node --import ./tests/e2e/e2e-source.mjs node_modules/next/dist/bin/next dev --webpack -p 3177',
    url: 'http://127.0.0.1:3177/',
    cwd: process.cwd(),
  },
})
