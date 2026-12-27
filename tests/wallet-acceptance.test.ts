import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { walletAcceptance } from '../scripts/wallet-acceptance'

// Synthetic schema tests only. No published address, wallet or logged evidence.
const target = { origin: 'https://test.invalid', workerSha256: 'f'.repeat(64), readOnly: false }
const check = { evidence: 'case-1', passed: 1, failed: 0, skipped: 0 }
const device = (evidence: string) => ({
  evidence,
  osVersion: '1',
  browserVersion: '2',
  walletVersion: '3',
  walletLocale: 'zh-CN',
  pageLocale: 'en',
  officialInstall: true,
  protectionEnabled: true,
  isolatedEmptyWallet: true,
  cleanHome: true,
  cleanForecast: true,
  refreshAndResume: true,
  logoutAndReopen: true,
  correctSiwe: true,
  warnings: 0,
  unexpectedRequests: 0,
  approvals: 0,
  transactions: 0,
})
const complete = {
  origin: target.origin,
  workerSha256: target.workerSha256,
  checkedAt: '2026-01-01T00:00:00Z',
  incidentClearance: 'test-ref',
  release: 'test-build',
  tester: 'test-a',
  reviewer: 'test-b',
  privacyChecked: true,
  checks: {
    identity: check,
    desktop: check,
    mobile: check,
    iPhone: check,
    iPad: check,
    firefox: check,
    workerGuard: check,
    workerBrowser: check,
    worker: check,
    d1: check,
    publicApi: check,
    publicBrowser: check,
  },
  devices: {
    chromeExtension: device('test-one'),
    iosMobile: device('test-two'),
    androidMobile: device('test-three'),
  },
}

test('a structurally complete record cannot override a safety stop or a missing build', () => {
  assert.deepEqual(walletAcceptance(complete, target), [])
  assert.deepEqual(walletAcceptance(complete, { ...target, readOnly: true }), ['AUTH-01_READ_ONLY'])
  assert.ok(walletAcceptance(complete, { ...target, workerSha256: null }).length)
})

test('physical wallet evidence cannot reuse a simulated browser record', () => {
  const chromeExtension = device(complete.checks.desktop.evidence.toUpperCase())
  assert.deepEqual(
    walletAcceptance({ ...complete, devices: { ...complete.devices, chromeExtension } }, target),
    ['SEPARATE_DEVICE_EVIDENCE_REQUIRED'],
  )
})

test('missing, stale, self-approved and incomplete evidence cannot pass', () => {
  const blank = JSON.parse(readFileSync('docs/wallet-acceptance.template.json', 'utf8'))
  for (const invalid of [
    null,
    {},
    blank,
    { ...complete, origin: 'https://other.invalid' },
    { ...complete, workerSha256: '1'.repeat(64) },
    { ...complete, reviewer: 'Test-A' },
    { ...complete, checkedAt: '2999-01-01T00:00:00Z' },
    { ...complete, checkedAt: '2026-02-31T00:00:00Z' },
    { ...complete, incidentClearance: null },
    { ...complete, privacyChecked: false },
    { ...complete, devices: { ...complete.devices, iosMobile: complete.devices.androidMobile } },
  ])
    assert.ok(walletAcceptance(invalid, target).length)
})

test('each independent layer must run successfully without skips', () => {
  for (const name of Object.keys(complete.checks)) {
    for (const issue of [
      null,
      { ...check, passed: 0 },
      { ...check, failed: 1 },
      { ...check, skipped: 1 },
    ]) {
      assert.ok(
        walletAcceptance({ ...complete, checks: { ...complete.checks, [name]: issue } }, target).length,
      )
    }
  }
})

test('a device warning, missing entry point, unexpected RPC or extra field fails without echoing evidence', () => {
  for (const [name, row] of Object.entries(complete.devices)) {
    for (const issue of [
      null,
      { ...row, protectionEnabled: false },
      { ...row, warnings: 1 },
      { ...row, unexpectedRequests: 1 },
      { ...row, approvals: 1 },
      { ...row, transactions: 1 },
      { ...row, cleanForecast: false },
      { ...row, cleanHome: false },
      { ...row, message: 'PRIVATE_PROVIDER_TEXT' },
    ]) {
      const result = walletAcceptance(
        { ...complete, devices: { ...complete.devices, [name]: issue } },
        target,
      )
      assert.deepEqual(result, ['EVIDENCE_MISSING_INCOMPLETE_OR_FAILED'])
    }
  }
})
