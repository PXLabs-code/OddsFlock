import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalogPageMatches } from '../../src/v6/schema.mjs'
import { catalogCsv, csvCell, developersCsv, releasesCsv } from '../../src/v6/export'

const release = {
  version: 1,
  publishedAt: 101,
  category: 'sports',
  method: 'manual',
  description: '结果, "quoted"',
  changes: '',
} as const
const listing = {
  id: 'alpha',
  name: '=1+1',
  developer: 'maker-01',
  address: '0x' + 'a'.repeat(40),
  createdAt: 100,
  archivedAt: null,
  verified: false,
  pendingQuestions: 0,
  release,
} as const
const developer = {
  handle: 'maker-01',
  alias: '＋100',
  bio: ' A line, "test"',
  live: 1,
  archived: 0,
  updatedAt: 105,
} as const
const update = { ...release, agentId: 'alpha' }
const page = {
  local: true,
  schema: 'oddsflock.catalog.v1',
  asOf: 200,
  revision: 'f'.repeat(64),
  next: null,
}

test('CSV protects text at formula boundaries, preserves commas and double quotes and serialises an explicit field list', () => {
  for (const prefix of [
    '=',
    '+',
    '-',
    '@',
    '\t',
    '\r',
    '\n',
    '  =',
    '  +',
    '\u200b@',
    '＝',
    '＋',
    '－',
    '＠',
  ]) {
    assert.equal(csvCell(prefix + '1').startsWith('"\''), true, prefix)
  }
  assert.equal(csvCell(-10), '"-10"')
  assert.equal(csvCell(null), '""')
  assert.equal(csvCell('a,"b"'), '"a,""b"""')
  const privateFields = {
    viewer: 'demo-b',
    watching: true,
    amountMicro: 112233,
    subscriptionId: 'sensitive',
  }
  const hiddenListing = { ...listing, ...privateFields, release: { ...release, ...privateFields } }
  const hiddenDeveloper = { ...developer, ...privateFields }
  const hiddenUpdate = { ...update, ...privateFields }
  const csv = catalogCsv([hiddenListing])
  assert.equal(csv.includes('"\'=1+1"'), true)
  assert.equal(csv.includes('"结果, ""quoted"""'), true)
  assert.equal(developersCsv([hiddenDeveloper]).includes('"\'＋100"'), true)
  for (const output of [csv, developersCsv([hiddenDeveloper]), releasesCsv([hiddenUpdate])]) {
    assert.equal(output.startsWith('\uFEFF'), true)
    assert.equal(output.split('\r\n').length, 3)
    assert.equal(/viewer|demo-b|watching|amountMicro|112233|sensitive/.test(output), false)
  }
})

test('catalog v1 consumers reject extra personal fields, unknown identities, unsupported claims, malformed timestamps and nested leakage', () => {
  const valid = { ...page, rows: [listing], dataset: 'catalog' }
  assert.equal(catalogPageMatches(valid, 'catalog', undefined, 25), true)
  for (const row of [
    { ...listing, viewer: 'demo-a' },
    { ...listing, myIntentMicro: 1 },
    { ...listing, subscriptionId: 'x' },
    { ...listing, developer: 'demo-b' },
    { ...listing, verified: true },
    { ...listing, address: '0x' + '0'.repeat(40) },
    { ...listing, release: { ...release, owner: 'demo-a' } },
    { ...listing, archivedAt: 100 },
    { ...listing, pendingQuestions: -1 },
    { ...listing, release: { ...release, method: 'verified' } },
    { ...listing, release: { ...release, version: 0 } },
  ])
    assert.equal(catalogPageMatches({ ...valid, rows: [row] }, 'catalog', undefined, 25), false)
  for (const invalid of [
    null,
    {},
    { ...valid, local: false },
    { ...valid, viewer: 'demo-a' },
    { ...valid, schema: 'old' },
    { ...valid, asOf: 'now' },
    { ...valid, next: 'alpha' },
    { ...valid, rows: [listing, listing] },
    { ...valid, revision: '0' },
    { ...valid, dataset: 'developers' },
  ])
    assert.equal(catalogPageMatches(invalid, 'catalog', undefined, 25), false)
  const profiles = { ...page, rows: [developer], dataset: 'developers' }
  assert.equal(catalogPageMatches(profiles, 'developers', undefined, 1), true)
  for (const bad of [
    { ...developer, bio: null },
    { ...developer, alias: null },
    { ...developer, viewer: 'demo-a' },
  ])
    assert.equal(catalogPageMatches({ ...profiles, rows: [bad] }, 'developers', undefined, 1), false)
})

test('version responses require an exact agent, contiguous descending versions and correct next page marker', () => {
  const last = { ...page, rows: [update], dataset: 'releases' }
  assert.equal(catalogPageMatches(last, 'releases', 'alpha', 25), true)
  assert.equal(catalogPageMatches(last, 'releases', 'beta', 25), false)
  const prior = {
    ...page,
    rows: [
      { ...update, version: 3 },
      { ...update, version: 2 },
    ],
    next: '2',
    dataset: 'releases',
  }
  assert.equal(catalogPageMatches(prior, 'releases', 'alpha', 2), true)
  for (const bad of [
    { ...prior, next: null },
    { ...prior, next: '3' },
    { ...prior, rows: [] },
    { ...prior, rows: [{ ...update, version: 3 }, update], next: null },
    { ...prior, rows: [update, { ...update, version: 2 }] },
    { ...last, next: '1' },
    { ...last, rows: [{ ...update, secret: 1 }] },
  ])
    assert.equal(catalogPageMatches(bad, 'releases', 'alpha', 2), false)
})
