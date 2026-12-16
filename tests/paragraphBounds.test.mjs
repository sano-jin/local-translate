import test from 'node:test'
import assert from 'node:assert/strict'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { extractPdfPages } from './pdfFixture.mjs'
import { separateParagraphs, overlayPadding } from '../src/lib/paragraphBounds.ts'

const above = { centerX: 90, centerY: 40, width: 120, height: 40, fontSize: 10 }
const below = { ...above, centerY: 79 }

test('trim only the facing edges of adjacent paragraphs at a blank scanline', () => {
  const [b, a] = separateParagraphs([below, above], 3, (x, y, width, height) => {
    assert.deepEqual([x, y, width, height], [90, 177, 360, 3])
    return new Uint8ClampedArray(width * height * 4).fill(255, width * 4, width * 8)
  })
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8)
  near(a.centerY - a.height / 2, 20)
  near(b.centerY + b.height / 2, 99)
  near(a.centerY + a.height / 2 + overlayPadding(a), 59.5)
  near(b.centerY - b.height / 2 - overlayPadding(b), 59.5)
  assert.equal(above.height, 40)
})

test('protect ink, large overlaps, other columns, tables and formulas', () => {
  const ink = (_x, _y, w, h) => new Uint8ClampedArray(w * h * 4)
  assert.deepEqual(separateParagraphs([above, below], 2, ink), [above, below])
  for (const override of [{ centerY: 74 }, { centerX: 215 }, { isTable: true }, { isFormula: true }, { rotation: 90 }]) {
    const input = [above, { ...below, ...override }]
    assert.deepEqual(separateParagraphs(input, 2, () => assert.fail('unexpected read')), input)
  }
})

test('join a drop cap to the first word when the text wraps around it', async () => {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([400, 250])
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  page.drawText('W', { font, x: 30, y: 185, size: 28 })
  page.drawText('hen designing a system', { font, x: 58, y: 199, size: 10 })
  page.drawText('the first step is to', { font, x: 58, y: 187, size: 10 })
  page.drawText('understand the problem.', { font, x: 30, y: 175, size: 10 })
  const [result] = await extractPdfPages(new File([await pdf.save()], 'initial.pdf'))
  assert.deepEqual(result.paragraphs.map(p => p.text), ['When designing a system the first step is to understand the problem.'])
  assert.equal(result.paragraphs[0].fontSize, 10)
})
