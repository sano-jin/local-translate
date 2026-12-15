import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { isTableText, sameCellValues } from '../src/lib/translation.ts'

// ブラウザ用の Worker URL だけを Node.js 用に解決し、本番と同じ抽出処理を通す。
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'pdfjs-dist') return next('pdfjs-dist/legacy/build/pdf.mjs', context)
    if (name === 'pdfjs-dist/build/pdf.worker.min.mjs?url') {
      const worker = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')
      return { shortCircuit: true, url: 'data:text/javascript,export default ' + JSON.stringify(worker) }
    }
    if (name === './sentences') return next('./sentences.ts', context)
    return next(name, context)
  },
})
const { extractPdfPages } = await import('../src/lib/pdf.ts')
hooks.deregister()

// 実際の論文を保存せず、テストごとに表を組み立てる。
async function makeTable(ruled) {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([400, 250])
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const rows = [
    ['Category', 'Description', 'Value'],
    ['First sample', 'Keep dry', '12.5%'],
    ['Second sample', 'Check after 3 days', '42.0'],
    ['Third sample', 'No change', '0.05'],
    ['Final sample', 'Ready for use', '13.2%'],
  ]
  for (const [i, row] of rows.entries()) {
    const y = 210 - 30 * i
    row.forEach((text, j) => page.drawText(text, { font, x: 24 + 120 * j, y, size: 10 }))
  }
  if (ruled) {
    for (let y = 75; y <= 225; y += 30) {
      page.drawLine({ start: { x: 20, y }, end: { x: 380, y } })
    }
  }
  const file = new File([await pdf.save()], 'table.pdf')
  const [result] = await extractPdfPages(file)
  return { rows, cells: result.paragraphs.filter(p => p.isTableCell) }
}

for (const ruled of [true, false]) {
  test('isolate cells and preserve numeric columns, ruled=' + ruled, async () => {
    const { rows, cells } = await makeTable(ruled)
    assert.deepEqual(cells.map(cell => cell.text), rows.flat())
    assert.deepEqual(cells.filter(cell => isTableText(cell.text)).map(cell => cell.text),
      rows.flatMap((row, i) => i ? row.slice(0, 2) : row))
  })
}

test('leave identifiers, formulas and units alone', () => {
  for (const text of ['12.5%', '50 kg', 'ID', 'Q42', '3 × 4', 'x = 2', 'µm']) {
    assert.equal(isTableText(text), false, text)
  }
})

test('a translated cell must keep measurements and percentages in order', () => {
  assert.equal(sameCellValues('Increase by 8%', '8%増加'), true)
  assert.equal(sameCellValues('Increase by 8%', '8増加'), false)
  assert.equal(sameCellValues('From 1 to 4', '4から1へ'), false)
})
