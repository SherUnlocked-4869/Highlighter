'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { getParagraphNativeSession } = require('../main/services/paragraph-native-session')

test('paragraph native session stores state and routes actions', async () => {
  const session = getParagraphNativeSession()
  const reviewId = 'review-test-' + Date.now()
  const calls = []
  session.setState(reviewId, { active: 'p1', paragraphs: [] })
  session.register(reviewId, {
    action: async (action, id, value) => {
      calls.push([action, id, value])
      return { ok: true }
    }
  })
  assert.deepEqual(session.getState(reviewId), { active: 'p1', paragraphs: [] })
  assert.deepEqual(await session.act(reviewId, 'edit', 'p1', 'hello'), { ok: true })
  assert.deepEqual(calls, [['edit', 'p1', 'hello']])
  assert.equal(session.unregister(reviewId), true)
  assert.equal(session.getState(reviewId), null)
  assert.equal(await session.act(reviewId, 'close'), null)
})
