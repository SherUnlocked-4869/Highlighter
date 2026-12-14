'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { createActionNativeSession } = require('../main/services/action-native-session')

test('native action events are polled by cursor and closed explicitly', () => {
  const session = createActionNativeSession()
  const id = session.newStreamId()
  assert.match(id, /^native-action-/)
  assert.equal(session.push(id, 'action:start', { text: 'hi' }), true)
  session.push(id, 'stream:data', { content: 'a' })
  session.push(id, 'stream:data', { content: 'b' })

  const first = session.poll(id, 0)
  assert.equal(first.events.length, 3)
  assert.equal(first.cursor, 3)
  assert.equal(first.events[1].payload.content, 'a')

  const next = session.poll(id, first.cursor)
  assert.deepEqual(next.events, [])
  assert.equal(next.cursor, 3)

  assert.equal(session.close(id), true)
  const closed = session.poll(id, 0)
  assert.equal(closed.closed, true)
  assert.deepEqual(closed.events, [])
})

test('native action session rejects empty stream ids', () => {
  const session = createActionNativeSession()
  assert.equal(session.push('', 'stream:data', {}), false)
  assert.equal(session.close(''), false)
})
