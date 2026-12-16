import {
  beginText, clip, clipEvenOdd, concatTransformationMatrix, endText, drawObject, endPath, PDFDocument, PDFName,
  type PDFFont, type PDFPage, PDFPageEmbedder, PDFStream, popGraphicsState, pushGraphicsState, rectangle,
  fill, setFillingRgbColor, setFontAndSize, setTextMatrix, showText,
} from 'pdf-lib'
import { overlayPadding, separateParagraphs } from './paragraphBounds'
import { sameCellValues } from './translation'
import fontkit from '@pdf-lib/fontkit'
import fallbackUrl from 'pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf?url'
import fontUrl from '@expo-google-fonts/noto-sans-jp/400Regular/NotoSansJP_400Regular.ttf?url'
import { openPdfDocument, type FormulaBox, type PositionedParagraph } from './pdf'

export interface TranslatedParagraph extends PositionedParagraph {
  translated: string
}

export interface TranslatedPage {
  pageNumber: number
  paragraphs: TranslatedParagraph[]
}

export interface BuiltTranslatedPdf {
  blob: Blob
  preservedParagraphs: number
}

const RENDER_SCALE = 2.25

async function embedFont(document: PDFDocument, url: string, subset = true) {
  const response = await fetch(url)
  if (!response.ok) throw new Error('翻訳用フォントを読み込めませんでした。')
  return document.embedFont(await response.arrayBuffer(), { subset })
}

// Measure in ems using the same font that will encode each character.
async function characterMetrics(document: PDFDocument, pages: TranslatedPage[]) {
  // fontkit は小さい TrueType サブセットで 2 バイト単位の短い loca を使う。
  // このフォントには奇数バイトの字形があり、位置が丸められると文字が消える。
  // 文字種の少ない PDF では元のフォントをそのまま埋め込む。
  const characters = new Set<string>()
  for (const page of pages) {
    for (const p of page.paragraphs) {
      if (p.translated !== p.text) for (const char of p.translated) characters.add(char)
    }
  }
  const primary = await embedFont(document, fontUrl, characters.size >= 512)
  const supported = new Set(primary.getCharacterSet())
  const metrics = new Map<string, { font: PDFFont; width: number }>()
  let fallback: PDFFont | undefined
  for (const page of pages) {
    for (const { text, translated, inline } of page.paragraphs) {
      if (text === translated) continue
      const bases = inline?.map(box => box.subscript?.base ?? '').join('') ?? ''
      for (const char of (translated + bases).normalize('NFC').replace(/\s+/g, ' ')) {
        if (metrics.has(char)) continue
        const code = char.codePointAt(0)!
        let font = primary
        if (!supported.has(code)) {
          fallback ??= await embedFont(document, fallbackUrl)
          if (!fallback.getCharacterSet().includes(code)) continue
          font = fallback
        }
        metrics.set(char, { font, width: font.widthOfTextAtSize(char, 1) })
      }
    }
  }
  return metrics
}

type Metrics = Awaited<ReturnType<typeof characterMetrics>>
type Run = { font?: PDFFont; value: string | FormulaBox; x: number; width: number }
type Row = { runs: Run[]; height: number }

function layout(metrics: Metrics, paragraph: TranslatedParagraph, width: number, size: number) {
  const scale = size / paragraph.fontSize
  const rows: Row[] = []
  let row: Row = { runs: [], height: size * 1.18 }
  let x = 0
  const textWidth = (value: string) => Array.from(value).reduce((sum, char) =>
    sum + (metrics.get(char)?.width ?? Infinity) * size, 0)
  const indent = paragraph.listMarker ? textWidth(paragraph.listMarker + ' ') : 0
  if (indent >= width) return null
  const newRow = () => {
    rows.push(row)
    row = { runs: [], height: size * 1.18 }
    x = indent
  }
  const text = paragraph.translated.normalize('NFC').replace(/\s+/g, ' ').trim()
  const parts = paragraph.inline ? text.split(/(QZX\d+XZQ)/g) : [text]
  for (const [index, part] of parts.entries()) {
    const box = index % 2 ? paragraph.inline?.[Number(part.slice(3, -3)) - 1] : undefined
    if (index % 2 && !box) return null
    // 英単語・数値と直後の句読点はまとめて送る。行幅を超える長い識別子だけ文字単位に戻す。
    const units = box ? [box] : part.match(/(?:[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*%?|.)[。、，）】」！？]*/gu) ?? []
    for (const unit of units) {
      const chars = typeof unit === 'string' ? Array.from(unit) : [unit]
      if (typeof unit === 'string' && unit.length > 1) {
        const span = textWidth(unit)
        if (span <= width - indent && x + span > width) newRow()
      }
      for (const value of chars) {
        const glyph = typeof value === 'string' ? metrics.get(value) : undefined
        const base = box?.subscript?.base
        const advance = typeof value === 'string' ? (glyph?.width ?? Infinity) * size
          : value.width * scale + (base ? textWidth(base) : size * 0.32)
        if (value === ' ' && (!row.runs.length || x + advance > width)) continue
        if (x + advance > width) {
          if (advance > width - indent) return null
          newRow()
        }
        if (typeof value !== 'string') row.height = Math.max(row.height, value.height * scale + size * 0.1)
        const previous = row.runs.at(-1)
        if (typeof value === 'string' && typeof previous?.value === 'string' && previous.font === glyph?.font) {
          previous.value += value
          previous.width += advance
        } else {
          row.runs.push({ font: glyph?.font, value, x, width: advance })
        }
        x += advance
      }
    }
  }
  rows.push(row)
  return rows
}

interface TextBounds {
  left: number
  top: number
  right: number
  bottom: number
}

function textBounds(paragraph: TranslatedParagraph, padding = 0): TextBounds {
  const halfWidth = paragraph.width / 2 + padding
  const halfHeight = Math.max(paragraph.height / 2 + padding, paragraph.fontSize / 2)
  const cosine = Math.abs(Math.cos(paragraph.rotation * Math.PI / 180))
  const sine = Math.abs(Math.sin(paragraph.rotation * Math.PI / 180))
  const extentX = halfWidth * cosine + halfHeight * sine
  const extentY = halfWidth * sine + halfHeight * cosine
  return {
    left: paragraph.centerX - extentX,
    top: paragraph.centerY - extentY,
    right: paragraph.centerX + extentX,
    bottom: paragraph.centerY + extentY,
  }
}

function overlaps(a: TextBounds, b: TextBounds): boolean {
  return Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.75
    && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.75
}

function overlapsNeighborText(paragraph: TranslatedParagraph, pageParagraphs: TranslatedParagraph[]): boolean {
  const overlay = textBounds(paragraph, paragraph.fontSize * 0.04)
  return pageParagraphs.some(neighbor => {
    if (neighbor === paragraph) return false
    const bounds = textBounds(neighbor)
    if (!overlaps(overlay, bounds)) return false
    if (!neighbor.isFormula || paragraph.rotation || neighbor.rotation) return true
    // Small overlaps at the edge of a line can be masked without losing text.
    return Math.min(bounds.bottom, overlay.bottom) - Math.max(bounds.top, overlay.top) > paragraph.fontSize * 0.18
  })
}

interface Placement {
  source: FormulaBox
  left: number
  top: number
  scale: number
}

// Snapshot once before adding overlays. Keep the original fonts and paths,
// but isolate the resource map so adding this Form cannot reference itself.
async function snapshotPage(page: PDFPage): Promise<PDFName> {
  const { x, y, width, height } = page.getMediaBox()
  const embedder = await PDFPageEmbedder.for(page.node, {
    left: x, bottom: y, right: x + width, top: y + height,
  }, [1, 0, 0, 1, 0, 0])
  const context = page.doc.context
  const ref = await embedder.embedIntoContext(context)
  const { Resources, XObject } = page.node.normalizedEntries()
  const resources = Resources.clone()
  resources.set(PDFName.of('XObject'), XObject.clone())
  context.lookup(ref, PDFStream).dict.set(PDFName.of('Resources'), resources)
  return page.node.newXObject('FormulaSource', ref)
}

function createTranslationOverlay(
  sourceContext: CanvasRenderingContext2D,
  paragraph: TranslatedParagraph,
  metrics: Metrics,
) {
  if (paragraph.isTable && !sameCellValues(paragraph.text, paragraph.translated)) return null
  // 表では罫線や隣の数値を隠さないよう、元の文字領域の外へ広げない。
  const padding = overlayPadding(paragraph)
  const width = paragraph.isTable ? paragraph.width : Math.max(paragraph.width + paragraph.fontSize * 0.08, paragraph.fontSize)
  const height = Math.max(paragraph.height + padding * 2, paragraph.fontSize)
  const directionX = Math.cos(paragraph.rotation * Math.PI / 180)
  const directionY = Math.sin(paragraph.rotation * Math.PI / 180)
  const normalX = -directionY
  const normalY = directionX
  const backgroundPoints: Array<[number, number]> = []
  for (const along of [-1, 0, 1]) {
    for (const across of [-1, 1]) {
      backgroundPoints.push([
        paragraph.centerX + directionX * along * (paragraph.width / 2 + padding / 2) + normalX * across * (paragraph.height / 2 + padding / 2),
        paragraph.centerY + directionY * along * (paragraph.width / 2 + padding / 2) + normalY * across * (paragraph.height / 2 + padding / 2),
      ])
    }
  }
  const colors = backgroundPoints.map(([x, y]) => {
    const safeX = Math.max(0, Math.min(sourceContext.canvas.width - 1, Math.round(x * RENDER_SCALE)))
    const safeY = Math.max(0, Math.min(sourceContext.canvas.height - 1, Math.round(y * RENDER_SCALE)))
    const [red, green, blue] = sourceContext.getImageData(safeX, safeY, 1, 1).data
    return [red, green, blue]
  })
  const colorCounts = new Map<string, number>()
  for (const color of colors) {
    const key = paragraph.isTable ? color.join(',') : color.map((channel) => Math.round(channel / 16) * 16).join(',')
    colorCounts.set(key, (colorCounts.get(key) ?? 0) + 1)
  }
  const background = [...colorCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '255,255,255'
  const [backgroundRed, backgroundGreen, backgroundBlue] = background.split(',').map(Number)
  const color = (channel: number) => Math.min(255, channel) / 255
  const fillColor = setFillingRgbColor(color(backgroundRed), color(backgroundGreen), color(backgroundBlue))

  const textWidth = Math.max(width - padding * 0.7, paragraph.fontSize * 0.7)
  let fontSize = Math.max(paragraph.fontSize * 0.9, 4)
  let rows: Row[] | null = null
  let total = 0
  for (let attempt = 0; attempt < 8; attempt += 1) {
    // 短い英語の見出しは日本語にすると幅が増えることがある。
    // 最小サイズでも収まらないセルだけ、横幅を最大 30% 縮める。
    const minScale = paragraph.isTableCell && fontSize <= paragraph.fontSize * 0.5 ? 0.7 : 1
    rows = layout(metrics, paragraph, textWidth / minScale, fontSize)
    total = rows?.reduce((sum, row) => sum + row.height, 0) ?? Infinity
    if (total <= height || fontSize <= paragraph.fontSize * 0.5) break
    fontSize = Math.max(fontSize * 0.86, paragraph.fontSize * 0.5)
  }
  if (!rows || total > height) return null
  const lines: { font: PDFFont; text: string; x: number; y: number; scaleX: number }[] = []
  const placements: Placement[] = []
  let top = (height - total) / 2
  for (const row of rows) {
    const last = row.runs.at(-1)
    const rowWidth = last ? last.x + last.width : 0
    const scaleX = paragraph.isTableCell && rowWidth > width ? width / rowWidth : 1
    const offset = paragraph.isTable ? (width - rowWidth * scaleX) / 2 : padding * 0.35
    for (const { font, value, x, width: advance } of row.runs) {
      if (typeof value === 'string') {
        // Noto Sans JP's em square extends 0.88 em above the baseline.
        lines.push({ font: font!, text: value, scaleX, x: x * scaleX + offset, y: height - top - row.height / 2 - fontSize * 0.38 })
      } else {
        const scale = fontSize / paragraph.fontSize
        const w = value.width * scale
        const h = value.height * scale
        if (value.subscript) {
          const text = value.subscript.base
          lines.push({ font: metrics.get(text[0])!.font, text, scaleX: 1, x, y: height - top - row.height / 2 - fontSize * 0.38 })
        }
        placements.push({
          source: value, scale,
          left: paragraph.centerX - width / 2 + x + (advance - w) / (value.subscript ? 1 : 2),
          top: paragraph.centerY - height / 2 + top + (value.subscript ? row.height - h : (row.height - h) / 2),
        })
      }
    }
    top += row.height
  }

  return { placements, lines, fontSize, fillColor, width, height }
}

export async function buildTranslatedPdf(
  file: File,
  title: string,
  translatedPages: TranslatedPage[],
  onProgress?: (page: number, total: number) => void,
): Promise<BuiltTranslatedPdf> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const outputDocument = await PDFDocument.load(bytes)
  outputDocument.registerFontkit(fontkit)
  const metrics = await characterMetrics(outputDocument, translatedPages)
  const sourceDocument = await openPdfDocument(bytes.slice())
  outputDocument.setTitle(`${title} — 日本語訳`)

  const translatedByPage = new Map(translatedPages.map((page) => [page.pageNumber, page]))
  const originalPages = outputDocument.getPages()
  const pageCount = Math.min(sourceDocument.numPages, originalPages.length)
  let preservedParagraphs = 0
  const sampleCanvas = document.createElement('canvas')
  const sampleContext = sampleCanvas.getContext('2d', { alpha: false })
  if (!sampleContext) {
    await sourceDocument.destroy()
    throw new Error('PDFを処理できませんでした。')
  }

  try {
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const sourcePage = await sourceDocument.getPage(pageNumber)
      const viewport = sourcePage.getViewport({ scale: 1 })
      const outputViewport = sourcePage.getViewport({ scale: RENDER_SCALE })
      sampleCanvas.width = Math.ceil(outputViewport.width)
      sampleCanvas.height = Math.ceil(outputViewport.height)
      sampleContext.fillStyle = '#fff'
      sampleContext.fillRect(0, 0, sampleCanvas.width, sampleCanvas.height)
      await sourcePage.render({ canvasContext: sampleContext, viewport: outputViewport }).promise

      const translatedPage = translatedByPage.get(pageNumber)
      if (translatedPage) {
        const paragraphs = separateParagraphs(translatedPage.paragraphs, RENDER_SCALE,
          (x, y, w, h) => sampleContext.getImageData(x, y, w, h).data)
        const formulas = paragraphs.filter(p => p.isFormula).map(p => textBounds(p))
        const outputPage = originalPages[pageNumber - 1]
        let source: PDFName | undefined
        if (translatedPage.paragraphs.some(p => p.inline && p.translated !== p.text)) {
          try {
            source = await snapshotPage(outputPage)
          } catch {
            // Keep the original paragraph for unsupported PDF stream encodings.
            source = undefined
          }
        }
        const fontKeys = new Map<PDFFont, PDFName>()
        for (const paragraph of paragraphs) {
          const needsOverlay = (!paragraph.isTable || paragraph.isTableCell)
            && !paragraph.isFormula
            && paragraph.text.trim().length > 0
            && paragraph.translated.trim().length > 0
            && paragraph.text.trim() !== paragraph.translated.trim()
          const overlay = needsOverlay && (!paragraph.inline || source) && !overlapsNeighborText(paragraph, paragraphs)
            ? createTranslationOverlay(sampleContext, paragraph, metrics)
            : null
          if (!overlay) {
            if (needsOverlay) preservedParagraphs += 1
            continue
          }
          const { width, height, fontSize, fillColor, lines } = overlay
          const [cx, cy] = viewport.convertToPdfPoint(paragraph.centerX, paragraph.centerY)
          const angle = (viewport.rotation - paragraph.rotation) * Math.PI / 180
          const cos = Math.cos(angle) / viewport.scale / viewport.userUnit
          const sin = Math.sin(angle) / viewport.scale / viewport.userUnit
          outputPage.pushOperators(
            pushGraphicsState(),
            concatTransformationMatrix(cos, sin, -sin, cos,
              cx - (width * cos - height * sin) / 2, cy - (width * sin + height * cos) / 2),
            rectangle(0, 0, width, height), clip(), endPath(),
          )
          // Exclude touching display equations from both background and text.
          if (!paragraph.rotation) {
            const left = paragraph.centerX - width / 2
            const bottom = paragraph.centerY + height / 2
            for (const box of formulas) {
              if (box.right <= left || box.left >= left + width || box.top >= bottom || box.bottom <= bottom - height) continue
              outputPage.pushOperators(
                rectangle(0, 0, width, height),
                rectangle(box.left - left, bottom - box.bottom, box.right - box.left, box.bottom - box.top),
                clipEvenOdd(), endPath(),
              )
            }
          }
          outputPage.pushOperators(
            fillColor, rectangle(0, 0, width, height), fill(),
            beginText(), setFillingRgbColor(32 / 255, 37 / 255, 34 / 255),
          )
          for (const line of lines) {
            const { font } = line
            let key = fontKeys.get(font)
            if (!key) {
              key = outputPage.node.newFontDictionary(font.name, font.ref)
              fontKeys.set(font, key)
            }
            outputPage.pushOperators(setFontAndSize(key, fontSize),
              setTextMatrix(line.scaleX, 0, 0, 1, line.x, line.y), showText(font.encodeText(line.text)))
          }
          outputPage.pushOperators(endText(), popGraphicsState())

          if (source) {
            for (const placement of overlay.placements) {
              const { source: box, left, top, scale } = placement
              const [sx, sy] = viewport.convertToPdfPoint(box.x, box.y)
              const [ex, ey] = viewport.convertToPdfPoint(box.x + box.width, box.y + box.height)
              const [dx, dy] = viewport.convertToPdfPoint(left, top)
              // Both endpoints are in the same page space, including CropBox
              // and rotation. Clip in source coordinates after mapping them.
              outputPage.pushOperators(
                pushGraphicsState(),
                concatTransformationMatrix(scale, 0, 0, scale, dx - sx * scale, dy - sy * scale),
                rectangle(Math.min(sx, ex), Math.min(sy, ey), Math.abs(ex - sx), Math.abs(ey - sy)),
                clip(), endPath(), drawObject(source), popGraphicsState(),
              )
            }
          }
        }
      }

      onProgress?.(pageNumber, pageCount)
      sourcePage.cleanup()
      sampleCanvas.width = 0
      sampleCanvas.height = 0
    }

    const result = await outputDocument.save()
    return { blob: new Blob([result], { type: 'application/pdf' }), preservedParagraphs }
  } finally {
    await sourceDocument.destroy()
  }
}
