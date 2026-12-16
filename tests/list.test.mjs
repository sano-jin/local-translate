import test from 'node:test'
import assert from 'node:assert/strict'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { extractPdfPages } from './pdfFixture.mjs'
import { translateParagraph } from '../src/lib/paragraphTranslator.ts'

test('keep separate symbol bullets, wrapped lines and surrounding prose distinct', async () => {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([400, 250])
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const symbol = await pdf.embedFont(StandardFonts.Symbol)
  const draw = (text, x, y, face = font) => page.drawText(text, { x, y, size: 10, font: face })
  draw('We ask these questions:', 24, 210)
  draw('•', 34, 198, symbol)
  draw('How does the first method', 46, 198)
  draw('compare with the second?', 46, 186)
  draw('•', 34, 174, symbol)
  draw('Does it save energy?', 46, 174)
  draw('We now present the results.', 24, 162)
  draw('1) select the first', 34, 150)
  draw('available method;', 46, 138)
  draw('2) check the results.', 34, 126)
  const [result] = await extractPdfPages(new File([await pdf.save()], 'list.pdf'))
  assert.deepEqual(result.paragraphs.map(p => [p.listMarker, p.text]), [
    [undefined, 'We ask these questions:'],
    ['•', '• How does the first method compare with the second?'],
    ['•', '• Does it save energy?'],
    [undefined, 'We now present the results.'],
    ['1)', '1) select the first available method;'],
    ['2)', '2) check the results.'],
  ])
  assert.ok(result.paragraphs.every(p => !p.isFormula && !p.inline && !p.isTable))
})

test('translate only the item body and preserve its inline formula', async () => {
  const translator = { async translate(input) {
    assert.equal(input, 'Evaluate QZX1XZQ first.')
    return 'まず QZX1XZQ を評価します。'
  } }
  for (const marker of ['•', '2)', '(a)', '1.', '-']) {
    const result = await translateParagraph(translator, marker + ' Evaluate QZX1XZQ first.', [{}], marker)
    assert.equal(result, marker + ' まず QZX1XZQ を評価します。')
  }
})
