import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getReplayAgent } from '../src/v31/replay'
import {
  pageSize,
  readReplayView,
  replayBack,
  replaySelection,
  replaySuffix,
} from '../src/components/v31/replay-view'

const agent = getReplayAgent('s01')!

test('the return link restores a known simulation, selected metric and expanded page', () => {
  for (const [query, match] of [
    [' Axis 01 ', 'name'],
    ['AXIS', 'family'],
    ['s01', 'id'],
  ]) {
    const view = replaySelection(agent, query, 'returns', 24)
    const detail = new URLSearchParams('scope=internal&id=s01' + replaySuffix(view))
    const back = new URLSearchParams(replayBack(agent.id, detail))
    assert.deepEqual(readReplayView(back), {
      sort: 'returns',
      limit: 24,
      match,
      at: 's01',
      preview: false,
    })
    assert.equal(back.get('scope'), 'internal')
    assert.equal(back.has('id'), false)
  }
})

test('only known fields can travel between pages. Wallet searches and free text stay local', () => {
  for (const query of [
    agent.address,
    agent.address.slice(0, 8),
    'contact@example.com',
    '',
    's01&preview=1',
  ]) {
    assert.equal(replaySuffix(replaySelection(agent, query, 'rank', pageSize)), '')
  }
  for (const args of [
    'sort=address&match=0x1234&shown=999999&returnTo=https://example.org',
    'sort=wins&sort=samples&match=name&match=family&shown=24&shown=48',
    'preview=1&preview=0&match=__proto__&sort=constructor&shown=24junk',
  ]) {
    assert.equal(replayBack('s01', new URLSearchParams(args)), '?scope=internal&at=s01')
  }
})

test('a preview returns to public forecasts with the simulation highlighted and no inherited filters', () => {
  const back = replayBack('s01', new URLSearchParams('preview=1&match=name&sort=returns&shown=48'))
  assert.equal(back, '?preview=1&at=s01')
  assert.equal(readReplayView(new URLSearchParams('at=../../positions/')).at, '')
  assert.equal(readReplayView(new URLSearchParams('at=s01&at=s02')).at, '')
})
