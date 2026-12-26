import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

test('Keyboard controls and core WCAG checks', async ({ page }, testInfo) => {
  for (const path of ['./', './market/?id=bitcoin', './rankings/', './portfolio/', './admin/']) {
    await page.goto(path)
    await expect(page.locator('h1')).toBeVisible()
    const audit = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()
    const issues = audit.violations.map((v) => ({
      id: v.id,
      nodes: v.nodes.slice(0, 6).map((n) => [n.target, n.failureSummary]),
    }))
    if (issues.length) console.log(path, testInfo.project.name, JSON.stringify(issues))
    expect.soft(issues).toEqual([])
  }
  await page.keyboard.press('/')
  await expect(page.locator('.search-input input').first()).toBeFocused()
  await page.keyboard.press('Escape')
})
