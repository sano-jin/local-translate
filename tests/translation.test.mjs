// Node.js 22.18+ で node --test tests/translation.test.mjs を実行する。
// ブラウザの代わりに固定の応答を返し、翻訳モデルが変わっても判定を検証できるようにする。
import test from 'node:test'
import { translateParagraph } from '../src/lib/paragraphTranslator.ts'
import assert from 'node:assert/strict'
import { translateProse, isNotation, translateMultiplier } from '../src/lib/translation.ts'
import { splitIntoParagraphs } from '../src/lib/sentences.ts'

test('line breaks distinguish compounds from divided words', () => {
  assert.deepEqual(splitIntoParagraphs('A 34-\nlayer model for English-\nto-German transla-\ntion.\n\nA pre-\ndiction uses several solu-\ntions.'),
    ['A 34-layer model for English-to-German translation.', 'A prediction uses several solutions.'])
})

test('URLs can move around math without changing formula IDs', async () => {
  const output = await translateProse('See https://example.org/ for QZX1XZQ.', async input => {
    assert.equal(input, 'See ZXT1TXZ for QZX1XZQ.')
    return 'QZX1XZQ は ZXT1TXZ を参照。'
  })
  assert.equal(output, 'QZX1XZQ は https://example.org/ を参照。')
})

test('duplicated, missing and unknown markers cannot corrupt a link', async () => {
  for (const bad of ['ZXT1TXZ ZXT1TXZ', 'なし', 'ZXT7TXZ']) {
    await assert.rejects(translateProse('See https://example.org/', async () => bad))
  }
})

test('preserve addresses in prose, skip standalone addresses', async () => {
  const url = 'https://example.org/a?b=2'
  assert.equal(isNotation(url), true)
  assert.equal(isNotation('test@example.org'), true)
  assert.equal(isNotation('The data are at ' + url), false)
  assert.equal(await translateProse('See ' + url + '.', async () => 'ZXT1TXZ を参照。'), url + ' を参照。')
  await assert.rejects(translateProse('See ' + url, async () => '不明'))
})

test('a dropped measurement retries by sentence, retaining repeated numbers', async () => {
  const s = 'It fell by 12.5%. It rose by 12.5%.'
  const translate = async input => input === s ? '12.5%減少。' : input.startsWith('It fell') ? '12.5%減少。' : '12.5%増加。'
  assert.equal(await translateProse(s, translate), '12.5%減少。 12.5%増加。')
})

test('keep the paragraph if a retry drops another number', async () => {
  const s = 'Use 12 samples. Use 3 trials.'
  const output = await translateProse(s, async input => input === s ? '試行は3回。' : '不明')
  assert.equal(output, '試行は3回。')
})

test('equivalent large numbers and reordered formula IDs need no retries', async () => {
  let calls = 0
  const s = 'QZX1XZQ is bigger than QZX2XZQ. It requires 3.6 billion operations.'
  await translateProse(s, async () => {
    calls++
    return 'QZX2XZQ より QZX1XZQ が大きい。36億回の演算が必要。'
  })
  assert.equal(calls, 1)
})

test('retry when the model drops a citation', async () => {
  const output = await translateProse('See the paper [32].', async input =>
    input.includes('ZXT') ? '論文 ZXT1TXZ を参照。' : '論文を参照。')
  assert.equal(output, '論文 [32] を参照。')
})

test('a unique multiplier maps back to its vector, unlike ambiguous counts or dimensions', async () => {
  const marker = 'QZX1XZQ'
  const s = 'It is 8 QZX1XZQ faster.'
  assert.equal(await translateMultiplier(s, marker, async input => {
    assert.equal(input, 'It is 8× faster.')
    return '8 倍高速です。'
  }), '8QZX1XZQ高速です。')
  assert.equal(await translateMultiplier(s, marker, async () => '8倍または8倍'), undefined)
  assert.equal(await translateMultiplier('8 QZX1XZQ 8', marker, async () => '8倍'), undefined)
})

test('accept reordered equation IDs but reject duplicate IDs', async () => {
  const input = 'Compare QZX1XZQ with QZX2XZQ.'
  const boxes = [{}, {}]
  const ordered = { translate: async () => 'QZX2XZQ と QZX1XZQ を比較。' }
  assert.equal(await translateParagraph(ordered, input, boxes), 'QZX2XZQ と QZX1XZQ を比較。')
  const broken = { translate: async () => 'QZX1XZQ と QZX1XZQ を比較。' }
  await assert.rejects(translateParagraph(broken, input, boxes), /数式/)
})

test('the first translation receives the entire paragraph without a terminology dictionary', async () => {
  const text = 'The two samples differ. Compare their temperatures.'
  const calls = []
  const model = { translate: async input => { calls.push(input); return '温度を 比較する。' } }
  assert.equal(await translateParagraph(model, text), '温度を比較する。')
  assert.deepEqual(calls, [text])
})

test('input limits split sentences only when necessary', async () => {
  const calls = []
  const model = {
    inputQuota: 20,
    measureInputUsage: async input => input.length,
    translate: async input => { calls.push(input); return input },
  }
  await translateParagraph(model, 'It is cold. It is dark. It is late.')
  assert.deepEqual(calls, ['It is cold.', 'It is dark.', 'It is late.'])
})
