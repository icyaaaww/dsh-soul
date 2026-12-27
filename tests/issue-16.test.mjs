import test from 'node:test'
import assert from 'node:assert/strict'
import { isCorrection } from '../src/observe.js'
import { recordCorrection } from '../src/memory.js'
import { Store } from '../src/store.js'

test('issue 16: long messages keep corrections that differ only at the end', () => {
  const store = new Store(':memory:')
  try {
    const prefix = '这段是普通的项目进度说明。'.repeat(6)
    const corrections = ['不对，导出格式应为 CSV。', '不对，会议日期应为周五。']
    const ids = corrections.map(tail => {
      const text = prefix + tail
      assert.equal(isCorrection(text), true)
      const id = recordCorrection(store, 'p', { text, intent: '核对事项', turn: 1 })
      assert.ok(id)
      return id
    })
    assert.notEqual(ids[0], ids[1])
    const first = store.nodeRow(ids[0])
    const second = store.nodeRow(ids[1])
    assert.match(first.claim, /CSV/)
    assert.match(second.claim, /周五/)
    assert.ok(Buffer.byteLength(first.claim) <= 240)
    assert.ok(Buffer.byteLength(second.claim) <= 240)
  } finally { store.close() }
})
