import { joinEnglishLines } from './sentences'
import * as pdfjs from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

export interface FormulaBox {
  multiplicationSign?: boolean
  subscript?: { base: string; digits: string }
  x: number
  y: number
  width: number
  height: number
}

export interface PositionedParagraph {
  listMarker?: string
  inline?: FormulaBox[]
  text: string
  centerX: number
  centerY: number
  width: number
  height: number
  fontSize: number
  rotation: number
  isTable: boolean
  isTableCell?: boolean
  isFormula: boolean
  isByline?: boolean
  isReference?: boolean
  isCode: boolean
}

export interface ExtractedPage {
  pageNumber: number
  width: number
  height: number
  rotation: number
  text: string
  paragraphs: PositionedParagraph[]
}

interface PositionedItem {
  math: boolean
  code: boolean
  str: string
  originX: number
  originY: number
  width: number
  fontSize: number
  dirX: number
  dirY: number
  normalX: number
  normalY: number
  upX: number
  upY: number
  hasEOL?: boolean
}

interface TextLine {
  inline?: FormulaBox[]
  items: PositionedItem[]
  text: string
  flowStart: number
  flowEnd: number
  normalStart: number
  normalEnd: number
  dirX: number
  dirY: number
  normalX: number
  normalY: number
  fontSize: number
}

interface TableRegion {
  rows?: number[]
  dirX: number
  dirY: number
  normalX: number
  normalY: number
  flowStart: number
  flowEnd: number
  normalStart: number
  normalEnd: number
}

export function openPdfDocument(source: string | Uint8Array) {
  return pdfjs.getDocument(typeof source === 'string' ? source : { data: source }).promise
}

interface PdfTextItem {
  fontName: string
  str: string
  transform: number[]
  width: number
  height: number
  hasEOL?: boolean
}

function isTextItem(item: unknown): item is PdfTextItem {
  return typeof item === 'object'
    && item !== null
    && 'str' in item
    && typeof item.str === 'string'
    && 'transform' in item
    && Array.isArray(item.transform)
}

function toPositionedItem(item: PdfTextItem, viewport: pdfjs.PageViewport, math: boolean, code: boolean): PositionedItem {
  const transform = pdfjs.Util.transform(viewport.transform, item.transform)
  const directionLength = Math.max(Math.hypot(transform[0], transform[1]), 1)
  const fontSize = Math.max(Math.hypot(transform[2], transform[3]), 1)
  const dirX = transform[0] / directionLength
  const dirY = transform[1] / directionLength
  return {
    str: item.str,
    math,
    code,
    originX: transform[4],
    originY: transform[5],
    width: item.width * viewport.scale,
    fontSize,
    dirX,
    dirY,
    normalX: -dirY,
    normalY: dirX,
    upX: transform[2],
    upY: transform[3],
    hasEOL: item.hasEOL,
  }
}

function flowPosition(item: PositionedItem): number {
  return item.originX * item.dirX + item.originY * item.dirY
}

function normalPosition(item: PositionedItem): number {
  return item.originX * item.normalX + item.originY * item.normalY
}

// Group horizontal rules by both endpoints. Adjacent columns often share
// baselines, but their rules have different left and right edges.
async function ruledRegions(page: pdfjs.PDFPageProxy, viewport: pdfjs.PageViewport): Promise<TableRegion[]> {
  const { fnArray, argsArray } = await page.getOperatorList()
  let matrix = viewport.transform
  const stack: number[][] = []
  const groups: Array<{ left: number; right: number; rows: number[] }> = []
  for (const [i, op] of fnArray.entries()) {
    const args = argsArray[i]
    if (op === pdfjs.OPS.save) stack.push(matrix)
    if (op === pdfjs.OPS.restore) matrix = stack.pop() ?? viewport.transform
    if (op === pdfjs.OPS.transform) matrix = pdfjs.Util.transform(matrix, args)
    if (op !== pdfjs.OPS.constructPath || !args[2]) continue
    const bounds = args[2]
    const [x, y] = pdfjs.Util.applyTransform(bounds, matrix)
    const [u, v] = pdfjs.Util.applyTransform(bounds.slice(2), matrix)
    if (Math.abs(y - v) > 2 || Math.abs(x - u) < 24) continue
    const left = Math.min(x, u)
    const right = Math.max(x, u)
    const group = groups.find(g => Math.abs(left - g.left) < 2 && Math.abs(right - g.right) < 2)
    if (group) group.rows.push(y)
    else groups.push({ left, right, rows: [y] })
  }
  const regions: TableRegion[] = []
  for (const { left, right, rows } of groups) {
    rows.sort((a, b) => a - b)
    let first = 0
    for (let i = 1; i <= rows.length; i++) {
      if (i < rows.length && rows[i] - rows[i - 1] <= 90) continue
      if (i - first >= 3 && rows[i - 1] - rows[first] > 12) {
        regions.push({ dirX: 1, dirY: 0, normalX: 0, normalY: 1,
          rows: rows.slice(first, i), flowStart: left, flowEnd: right, normalStart: rows[first], normalEnd: rows[i - 1] })
      }
      first = i
    }
  }
  return regions
}

function detectTableRegions(items: PositionedItem[]): TableRegion[] {
  const orientations: Array<{ dirX: number; dirY: number; normalX: number; normalY: number; items: PositionedItem[] }> = []
  for (const item of items) {
    const orientation = orientations.find((candidate) => candidate.dirX * item.dirX + candidate.dirY * item.dirY > 0.98)
    if (orientation) orientation.items.push(item)
    else orientations.push({ dirX: item.dirX, dirY: item.dirY, normalX: item.normalX, normalY: item.normalY, items: [item] })
  }

  const regions: TableRegion[] = []
  for (const orientation of orientations) {
    const sortedItems = [...orientation.items].sort((a, b) => normalPosition(a) - normalPosition(b))
    const rows: PositionedItem[][] = []
    for (const item of sortedItems) {
      const row = rows[rows.length - 1]
      const baseline = row?.reduce((sum, current) => sum + normalPosition(current), 0) / (row?.length || 1)
      if (row && Math.abs(normalPosition(item) - baseline) <= Math.max(item.fontSize * 0.28, 1.4)) row.push(item)
      else rows.push([item])
    }
    if (rows.length < 3) continue

    const rowNormals = rows.map((row) => row.reduce((sum, item) => sum + normalPosition(item), 0) / row.length)
    const windowSize = Math.min(8, rows.length)
    const regionsForOrientation: TableRegion[] = []

    for (let windowStart = 0; windowStart <= rows.length - windowSize; windowStart += 1) {
      const windowRows = rows.slice(windowStart, windowStart + windowSize)
      const fontSize = windowRows.flat().reduce((sum, item) => sum + item.fontSize, 0) / windowRows.flat().length
      const anchorTolerance = Math.max(fontSize * 0.8, 4)
      const columnSpacing = Math.max(fontSize * 2.4, 16)
      // Count compact cells only. Full lines of prose also align across columns.
      const positions = windowRows.flatMap((row, rowIndex) => row.filter(item => item.width < fontSize * 9).map((item) => ({ position: flowPosition(item), rowIndex })))
        .sort((a, b) => a.position - b.position)
      const rawAnchors: Array<{ position: number; rows: Set<number> }> = []

      for (const point of positions) {
        let anchor = rawAnchors.find((candidate) => Math.abs(candidate.position - point.position) <= anchorTolerance)
        if (!anchor) {
          anchor = { position: point.position, rows: new Set<number>() }
          rawAnchors.push(anchor)
        } else {
          anchor.position = (anchor.position * anchor.rows.size + point.position) / (anchor.rows.size + 1)
        }
        anchor.rows.add(point.rowIndex)
      }

      const repeated = rawAnchors.filter((anchor) => anchor.rows.size >= 3).sort((a, b) => b.rows.size - a.rows.size)
      const columns: typeof repeated = []
      for (const anchor of repeated) {
        if (columns.every((column) => Math.abs(column.position - anchor.position) >= columnSpacing)) columns.push(anchor)
      }
      const spacedColumns = columns.sort((a, b) => a.position - b.position)
      if (spacedColumns.length < 2) continue

      const qualifyingRows: number[] = []
      for (let rowIndex = 0; rowIndex < windowRows.length; rowIndex += 1) {
        const hitCount = spacedColumns.filter((column) => windowRows[rowIndex].some((item) => Math.abs(flowPosition(item) - column.position) <= anchorTolerance)).length
        if (hitCount >= 2 && !windowRows[rowIndex].some(item => item.width > fontSize * 12)) qualifyingRows.push(rowIndex)
      }
      const isTable = qualifyingRows.length >= (spacedColumns.length >= 3 ? 3 : 5)
      if (!isTable) continue

      const absoluteRows = qualifyingRows.map((rowIndex) => windowStart + rowIndex)
      let first = Math.min(...absoluteRows)
      const last = Math.max(...absoluteRows)
      const headerSearchLimit = Math.max(first - 3, 0)
      for (let rowIndex = first - 1; rowIndex >= headerSearchLimit; rowIndex -= 1) {
        if (Math.abs(rowNormals[rowIndex + 1] - rowNormals[rowIndex]) > Math.max(fontSize * 2, 12)) break
        const starts = rows[rowIndex].map(flowPosition)
        const spread = Math.max(...starts) - Math.min(...starts)
        if (rows[rowIndex].some(item => item.width > fontSize * 12)) break
        if (starts.length >= 2 && spread >= columnSpacing * 2) {
          first = rowIndex
          break
        }
      }
      const flowPad = Math.max(fontSize * 0.6, 4)
      const normalPad = Math.max(fontSize * 0.8, 4)
      const flowStart = spacedColumns[0].position - flowPad
      const flowEnd = spacedColumns[spacedColumns.length - 1].position + flowPad + fontSize * 6
      const normalStart = Math.min(...rowNormals.slice(first, last + 1)) - normalPad
      const normalEnd = Math.max(...rowNormals.slice(first, last + 1)) + normalPad
      regionsForOrientation.push({ ...orientation, flowStart, flowEnd, normalStart, normalEnd })
    }

    for (const region of regionsForOrientation) {
      const previous = regions[regions.length - 1]
      if (previous
        && previous.dirX * region.dirX + previous.dirY * region.dirY > 0.98
        && region.flowStart < previous.flowEnd && region.flowEnd > previous.flowStart
        && region.normalStart <= previous.normalEnd + 12
        && region.normalEnd >= previous.normalStart - 12) {
        previous.flowStart = Math.min(previous.flowStart, region.flowStart)
        previous.flowEnd = Math.max(previous.flowEnd, region.flowEnd)
        previous.normalStart = Math.min(previous.normalStart, region.normalStart)
        previous.normalEnd = Math.max(previous.normalEnd, region.normalEnd)
      } else regions.push({ ...region })
    }
  }
  return regions
}

function lineFromItems(items: PositionedItem[]): TextLine {
  const reference = items[0]
  const ordered = [...items].sort((a, b) => flowPosition(a) - flowPosition(b))
  let text = ''
  let previous: PositionedItem | undefined

  for (const item of ordered) {
    if (previous) {
      const horizontalGap = flowPosition(item) - (flowPosition(previous) + previous.width)
      if (horizontalGap > Math.max(item.fontSize * 0.12, 1.5) && !/\s$/.test(text) && !/^\s/.test(item.str)) text += ' '
    }
    text += item.str
    previous = item
  }

  const flowStart = Math.min(...ordered.map(flowPosition))
  const flowEnd = Math.max(...ordered.map((item) => flowPosition(item) + item.width))
  const normalValues = ordered.flatMap((item) => {
    // Computer Modern radicals are anchored at the top of the vinculum.
    const descent = item.math && item.str.trim() === '√' ? 1 : 0.23
    const start = normalPosition(item) + item.fontSize * descent
    const verticalExtent = item.upX * item.normalX + item.upY * item.normalY
    return [start, start + verticalExtent]
  })
  return {
    items: ordered,
    text: text.trim(),
    flowStart,
    flowEnd,
    normalStart: Math.min(...normalValues),
    normalEnd: Math.max(...normalValues),
    dirX: reference.dirX,
    dirY: reference.dirY,
    normalX: reference.normalX,
    normalY: reference.normalY,
    fontSize: Math.max(...ordered.map((item) => item.fontSize)),
  }
}

// PDF.js may emit the bullet in a symbol font, separately from the item text.
const markerPattern = /^(?:[•◦▪‣●○■–—-]|\d{1,3}\.|(?:\d{1,3}|[a-z])\)|\((?:\d{1,3}|[a-z])\))$/

function listMarker(line: TextLine) {
  const [first, body] = line.text.split(/\s+/, 2)
  return body && markerPattern.test(first) ? first : undefined
}

function makeLines(items: PositionedItem[]): TextLine[] {
  const lines: TextLine[] = []
  let group: PositionedItem[] = []

  const flush = (): void => {
    if (group.length) lines.push(lineFromItems(group))
    group = []
  }

  for (const item of items) {
    const previous = group[group.length - 1]
    if (!previous) {
      group.push(item)
      continue
    }

    const sameOrientation = previous.dirX * item.dirX + previous.dirY * item.dirY > 0.98
    const normalGap = Math.abs((item.originX - previous.originX) * previous.normalX + (item.originY - previous.originY) * previous.normalY)
    const alongGap = (item.originX - previous.originX) * previous.dirX + (item.originY - previous.originY) * previous.dirY - previous.width
    const sameLine = sameOrientation && normalGap <= Math.max(item.fontSize, previous.fontSize) * 0.45
    const separateColumn = alongGap > Math.max(item.fontSize * 1.75, 12) || alongGap < -previous.width - item.fontSize
    if (sameLine && group.length === 1 && markerPattern.test(previous.str.trim())
      && alongGap >= 0 && alongGap <= item.fontSize * 2.5 && !item.math && !previous.code) {
      group[0] = { ...previous, math: false, str: previous.str.trim() + ' ' }
    } else if (!sameLine || separateColumn || previous.math !== item.math) flush()
    group.push(item)
    if (item.hasEOL) flush()
  }
  flush()
  return lines
}

function isHeadingLine(line: TextLine): boolean {
  const text = line.text.replace(/\s+/g, ' ').trim()
  if (!text || text.length > 100 || /[.!?,;:]$/.test(text)) return false
  if (/^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(text)) return true

  const words = text.split(' ')
  if (words.length > 12) return false
  return words.every((word, index) => index === 0
    ? /^[A-Z]/.test(word)
    : /^(?:[A-Z][A-Za-z0-9’'&()/-]*|[A-Z]{2,}|and|or|of|the|in|for|to|with|on|as|by|from|a|an|at)$/i.test(word)
      && (/[A-Z]/.test(word[0]) || /^(?:and|or|of|the|in|for|to|with|on|as|by|from|a|an|at)$/.test(word)))
}

function isMathematicalLine(line: TextLine): boolean {
  // Dimensions, ratios and alternatives occur in ordinary prose too.
  const text = line.text
    .replace(/\b[a-z]\w*_[a-z]\w*\(\)/gi, 'function')
    .replace(/(?<=[a-z0-9])\/(?=[a-z0-9])/gi, ' ')
    .replace(/(?<=\d)×(?=\d|\s|$)/g, ' ')
  if (/[=+−*/^<>≤≥×÷≈≠√∑∫∞∂∇∈∉∝·]/u.test(text)) return true
  if (/[_^]\s*(?:\{[^}]+\}|[A-Za-z0-9])/u.test(text)) return true
  // 関数名のリストを使わず、引数や括弧で構成された独立行を保護する。
  return /^[A-Za-z]\w*\s*\([^()]*\)[.,;]?$/.test(text) && !/\(see\s/i.test(text)
}

// Reassemble runs on a shared baseline before detecting paragraph breaks.
// Only horizontal prose can use viewport-space crops.
function joinInlineRuns(lines: TextLine[], excluded: (line: TextLine) => boolean): TextLine[] {
  const result: TextLine[] = []
  let row: TextLine[] = []
  const flush = () => {
    if (!row.length) return
    const runs = row
    row = []
    const prose = runs.filter(r => !r.items[0].math).map(r => r.text).join(' ')
    if (!runs.some(r => r.items[0].math) || !/[A-Za-z]{3,}/.test(prose)
      || /^(where|if|for|with|otherwise)\W*$/i.test(prose.trim())
      || /QZX|\uFFFC/i.test(prose)) {
      result.push(...runs)
      return
    }
    const merged = lineFromItems(runs.flatMap(r => r.items))
    const boxes: FormulaBox[] = []
    let text = ''
    for (const [index, run] of runs.entries()) {
      if (!run.items[0].math) {
        text += ' ' + run.text
        continue
      }
      // Keep a short abbreviation and its lowered digits together, including
      // when the surrounding sentence is reordered by the translator.
      const base = text.match(/\b([a-z]{0,2}[A-Z]{1,5})$/)?.[1]
      const prior = runs[index - 1]
      if (base && prior && /^\d{1,3}$/.test(run.text) && run.fontSize < prior.fontSize * 0.85
        && run.items[0].originY > prior.items.at(-1)!.originY + prior.fontSize * 0.06
        && Math.abs(run.flowStart - prior.flowEnd) < prior.fontSize * 0.2) {
        boxes.push({ x: run.flowStart, y: run.normalStart, width: run.flowEnd - run.flowStart,
          height: run.normalEnd - run.normalStart, subscript: { base, digits: run.text } })
        text = text.slice(0, -base.length) + '\uFFFC'
        continue
      }
      const last = boxes.at(-1)
      if (last && !last.subscript && text.endsWith('\uFFFC') && run.flowStart <= last.x + last.width + 3) {
        const bottom = Math.max(last.y + last.height, run.normalEnd)
        const right = Math.max(last.x + last.width, run.flowEnd)
        last.multiplicationSign = false
        last.x = Math.min(last.x, run.flowStart)
        last.y = Math.min(last.y, run.normalStart)
        last.width = right - last.x
        last.height = bottom - last.y
      } else {
        boxes.push({ x: run.flowStart, y: run.normalStart, multiplicationSign: run.text === '×',
          width: run.flowEnd - run.flowStart, height: run.normalEnd - run.normalStart })
        text += ' \uFFFC'
      }
    }
    merged.text = text.trim().replace(/\s+([,.;:])/g, '$1')
    merged.inline = boxes
    result.push(merged)
  }
  for (const line of lines) {
    if (line.dirX !== 1 || excluded(line)) {
      flush()
      result.push(line)
      continue
    }
    const first = row[0]
    const prev = row.at(-1)
    if (first && prev) {
      const size = Math.max(first.fontSize, line.fontSize)
      const gap = line.flowStart - prev.flowEnd
      if (Math.abs(first.normalEnd - line.normalEnd) > size * 0.69
        || gap > size * 1.4 || gap < -size * 1.5) flush()
    }
    row.push(line)
  }
  flush()
  return result
}

// 本文より狭い空白で隣の列が始まる。文字間の空白は残し、
// PDF の描画位置が離れた部分だけを別のセルに分割する。
function splitTableLine(line: TextLine): TextLine[] {
  const cells: TextLine[] = []
  let group: PositionedItem[] = []
  for (const item of line.items) {
    const previous = group.at(-1)
    if (previous) {
      const gap = flowPosition(item) - flowPosition(previous) - previous.width
      if (gap >= Math.max(previous.fontSize, item.fontSize) * 0.55) {
        cells.push(lineFromItems(group))
        group = []
      }
    }
    group.push(item)
  }
  if (group.length) cells.push(lineFromItems(group))
  return cells
}

// 罫線なしの表は図や数式と混同しやすい。別の行にも同じ列配置が
// ある場合だけセルとして扱い、単独のラベルや添字は原位置に残す。
function hasAlignedCells(line: TextLine, candidates: TextLine[]) {
  const tolerance = line.fontSize * 0.55
  const sameRow = (a: TextLine, b: TextLine) => Math.abs(a.normalEnd - b.normalEnd) < tolerance
  const sameColumn = (a: TextLine, b: TextLine) =>
    Math.abs(a.flowStart - b.flowStart) < tolerance || Math.abs(a.flowEnd - b.flowEnd) < tolerance
    || Math.abs(a.flowStart + a.flowEnd - b.flowStart - b.flowEnd) < tolerance * 2

  const neighbors = candidates.filter(other => sameRow(line, other)
    && (other.flowStart > line.flowEnd + tolerance || other.flowEnd < line.flowStart - tolerance))
  if (!neighbors.length) return false
  return candidates.some(other => {
    const distance = Math.abs(line.normalEnd - other.normalEnd) / line.fontSize
    if (distance < 0.9 || distance > 4 || !sameColumn(line, other)) return false
    return candidates.some(cell => cell !== other && sameRow(other, cell)
      && neighbors.some(neighbor => sameColumn(neighbor, cell)))
  })
}

function makeParagraphs(lines: TextLine[], rules: TableRegion[], inferred: TableRegion[]): PositionedParagraph[] {
  const paragraphs: PositionedParagraph[] = []
  const isCode = (line: TextLine) => line.items.every(item => item.code)
  const isMath = (line: TextLine) => !line.inline && (line.items[0].math || isMathematicalLine(line))
  // A short qualifier typeset beside a display equation belongs to the display.
  const displayQualifiers = new Set(lines.filter((line, index) => {
    const next = lines[index + 1]
    return /^(where|if|otherwise|for|with)$/i.test(line.text)
      && next?.items[0].math && /[=<>≤≥]/.test(next.text)
      && Math.abs(next.normalEnd - line.normalEnd) < line.fontSize
  }))
  const inside = (line: TextLine, region: TableRegion) =>
    region.dirX * line.dirX + region.dirY * line.dirY > 0.98
    && line.flowEnd > region.flowStart && line.flowStart < region.flowEnd
    && (line.normalStart + line.normalEnd) / 2 >= region.normalStart
    && (line.normalStart + line.normalEnd) / 2 <= region.normalEnd
  // Aligned equation terms and a table in the opposite column can create
  // false cell anchors. Never relax protection inside actual ruled bounds.
  const afterEquation = new Set(lines.filter((line, i) => {
    const prev = lines[i - 1]
    return prev && /^\(\d+[a-z]?\)$/.test(prev.text) && prev.flowStart > line.flowStart
      && prev.flowEnd < line.flowEnd + line.fontSize && line.normalStart >= prev.normalEnd
  }))
  const inTable = (line: TextLine) => {
    if (rules.some(region => inside(line, region))) return true
    if (!inferred.some(region => inside(line, region))) return false
    if (line.dirX === 1 && line.flowEnd - line.flowStart > line.fontSize * 18
      && line.text.split(/\s+/).length >= 6 && !isMath(line)) {
      const center = (line.normalStart + line.normalEnd) / 2
      if (afterEquation.has(line) || rules.some(r => center >= r.normalStart
        && center <= r.normalEnd && (line.flowEnd < r.flowStart || line.flowStart > r.flowEnd))) return false
    }
    return true
  }
  lines = joinInlineRuns(lines, line => inTable(line) || isCode(line) || displayQualifiers.has(line))
  // 番号で始まる参考文献の並びも左端がそろう。列に分ける前に除外する。
  const references = inferred.filter(region =>
    lines.filter(line => inside(line, region) && /^\[\d+\](?:\s|$)/.test(line.text)).length >= 2)
  const tableLines = new Set<TextLine>()
  lines = lines.flatMap(line => {
    if (!inTable(line)) return [line]
    if (!rules.some(rule => inside(line, rule)) && references.some(region => inside(line, region))) {
      tableLines.add(line)
      return [line]
    }
    const cells = splitTableLine(line)
    for (const cell of cells) tableLines.add(cell)
    return cells
  })
  const horizontal = [...tableLines].filter(line => line.dirX === 1 && line.fontSize >= 5.5
    && !isMath(line) && !isCode(line) && !references.some(region => inside(line, region))
    && !line.items.some(item => item.math || item.code))
  const cells = new Set(horizontal.filter(line => {
    if (rules.some(rule => inside(line, rule))) return true
    // 別の段や別の表にある文字を同一行の根拠に使わない。
    return inferred.some(region => inside(line, region)
      && hasAlignedCells(line, horizontal.filter(other => inside(other, region))))
  }))

  let current: TextLine[] = []

  const flush = (): void => {
    if (!current.length) return
    const rawLines = current.map((line) => line.text).filter(Boolean)
    const text = rawLines.reduce(joinEnglishLines, '').replace(/\s+/g, ' ').trim()

    if (text) {
      const { dirX, dirY, normalX, normalY } = current[0]
      const flowStart = Math.min(...current.map((line) => line.flowStart))
      const flowEnd = Math.max(...current.map((line) => line.flowEnd))
      const normalStart = Math.min(...current.map((line) => line.normalStart))
      const normalEnd = Math.max(...current.map((line) => line.normalEnd))
      const centerFlow = (flowStart + flowEnd) / 2
      const centerNormal = (normalStart + normalEnd) / 2
      const isTable = current.some(line => tableLines.has(line))
      const inline = current.flatMap(line => line.inline ?? [])
      let id = 0
      const paragraph: PositionedParagraph = {
        listMarker: isTable || isCode(current[0]) ? undefined : listMarker(current[0]),
        inline: inline.length ? inline : undefined,
        text: inline.length ? text.replace(/\uFFFC/g, () => 'QZX' + (++id) + 'XZQ') : text,
        centerX: centerFlow * dirX + centerNormal * normalX,
        centerY: centerFlow * dirY + centerNormal * normalY,
        width: flowEnd - flowStart,
        height: normalEnd - normalStart,
        fontSize: current.reduce((sum, line) => sum + line.fontSize, 0) / current.length,
        rotation: Math.atan2(dirY, dirX) * 180 / Math.PI,
        isTable,
        isTableCell: isTable && current.every(line => cells.has(line)),
        isCode: current.some(isCode),
        isFormula: current.some(line => isMath(line) || displayQualifiers.has(line)),
      }
      // A drop cap occupies the margin beside the first lines. The body
      // returns to its left edge below the initial, enclosing both in one box.
      const initial = paragraphs.at(-1)
      if (initial && /^[A-Z]$/.test(initial.text) && /^[A-Za-z]/.test(text)
        && !initial.rotation && !paragraph.rotation && !initial.isFormula && !paragraph.isFormula
        && !initial.isCode && !paragraph.isCode && !initial.isTable && !isTable
        && initial.fontSize >= paragraph.fontSize * 1.8 && initial.height < paragraph.height
        && Math.abs(initial.centerY - initial.height / 2 - normalStart) < paragraph.fontSize * 0.5
        && Math.abs(initial.centerX - initial.width / 2 - flowStart) < paragraph.fontSize * 0.3
        && Math.abs(initial.centerX + initial.width / 2 - current[0].flowStart) < paragraph.fontSize * 0.6) {
        paragraphs.pop()
        paragraph.text = initial.text + paragraph.text
        const top = Math.min(normalStart, initial.centerY - initial.height / 2)
        const bottom = Math.max(normalEnd, initial.centerY + initial.height / 2)
        const left = Math.min(flowStart, initial.centerX - initial.width / 2)
        paragraph.height = bottom - top
        paragraph.centerY = (bottom + top) / 2
        paragraph.width = flowEnd - left
        paragraph.centerX = (flowEnd + left) / 2
      }
      paragraphs.push(paragraph)
    }
    current = []
  }

  for (const [index, line] of lines.entries()) {
    const previous = current[current.length - 1]
    if (!previous) {
      current.push(line)
      continue
    }

    const sameOrientation = previous.dirX * line.dirX + previous.dirY * line.dirY > 0.98
    const gap = line.normalStart - previous.normalEnd
    const fontSize = Math.max(line.fontSize, previous.fontSize)
    const aligned = Math.abs(line.flowStart - previous.flowStart) <= Math.max(fontSize * 2.2, 24)
      || Math.min(line.flowEnd, previous.flowEnd) - Math.max(line.flowStart, previous.flowStart) > fontSize * 2
    const newReference = /^\[\d+\]\s/.test(line.text)
    const marker = !isCode(current[0]) && listMarker(current[0])
    const startsItem = !isCode(line) && listMarker(line)
    // Hanging indents belong to the item. A return to the outer margin ends it.
    const leavesItem = marker && line.flowStart < previous.flowStart - fontSize * 0.5
      && (line.flowStart >= current[0].flowStart || !/[.)]$/.test(marker) || /[.!?;]$/.test(previous.text))
    const headingBoundary = newReference || startsItem || leavesItem
      || (!marker && isHeadingLine(previous)) || isHeadingLine(line)
    const indented = (!marker || previous.flowStart < current[0].flowStart - fontSize * 0.5)
      && line.flowStart - previous.flowStart > fontSize * 0.8 && /[.!?]$/.test(previous.text)
    // A partial line next to a formula cannot share a rectangular overlay
    // with the next full line. Its bounding box would cover the formula.
    const adjacentFormula = (lines[index - 2]?.items[0].math && !lines[index - 2].inline
      && Math.abs(lines[index - 2].normalEnd - previous.normalEnd) < fontSize * 0.7)
      || (lines[index + 1]?.items[0].math && !lines[index + 1].inline
        && Math.abs(lines[index + 1].normalEnd - line.normalEnd) < fontSize * 0.7)
    // セル間をまたぐ段落を作らない。罫線で囲まれた同じ行内の
    // 折り返しだけは、一つの翻訳単位にまとめる。
    if (tableLines.has(previous) || tableLines.has(line)) {
      const wrapped = cells.has(previous) && cells.has(line)
        && Math.abs(previous.flowStart - line.flowStart) < fontSize * 0.35
        && previous.flowEnd - previous.flowStart > fontSize * 10
        && gap >= -fontSize * 0.1 && gap < fontSize * 0.25
        && !/[.!?]$/.test(previous.text) && /^[a-z]/.test(line.text)
        && rules.some(rule => inside(previous, rule) && inside(line, rule)
          && !rule.rows?.some(y => y > previous.normalEnd - fontSize * 0.5 && y < line.normalEnd - fontSize * 0.5))
      if (!wrapped) flush()
      current.push(line)
      continue
    }
    const continues = isCode(previous) === isCode(line) && !adjacentFormula && !isMath(previous) && !isMath(line) && !indented && !headingBoundary && sameOrientation && aligned && gap >= -fontSize * 0.9 && gap <= fontSize * 0.46
    if (!continues) flush()
    current.push(line)
  }
  flush()

  // URLs and punctuation can split a hanging-indent reference across runs.
  // Keep its continuation lines with the citation, even after a math run.
  let citation: PositionedParagraph | undefined
  let bottom = 0
  for (const p of paragraphs) {
    if (/^\[\d+\]\s/.test(p.text)) {
      citation = p
    } else if (citation) {
      const indent = (p.centerX - p.width / 2) - (citation.centerX - citation.width / 2)
      const gap = p.centerY - p.height / 2 - bottom
      if (indent < citation.fontSize * 0.5 || indent > citation.fontSize * 4
        || Math.abs(gap) > citation.fontSize * 0.7 || p.rotation !== citation.rotation
        || p.fontSize > citation.fontSize * 1.1) citation = undefined
    }
    if (citation) p.isReference = true
    bottom = p.centerY + p.height / 2
  }
  return paragraphs
}

function markByline(paragraphs: PositionedParagraph[], height: number): void {
  const horizontal = paragraphs.filter(p => Math.abs(p.rotation) < 1)
  const abstract = horizontal.find(p => /^(abstract|summary)\b/i.test(p.text))
  const limit = abstract ? abstract.centerY - abstract.height / 2 : height * 0.35
  const front = horizontal.filter(p => p.centerY < limit)
  const title = front.sort((a, b) => b.fontSize - a.fontSize)[0]
  if (!title || (!abstract && !front.some(p => p.text.includes('@')))) return
  for (const p of front) {
    if (p.centerY > title.centerY + title.height / 2 && p.fontSize < title.fontSize * 0.95) {
      p.isByline = true
    }
  }
}

export async function extractPdfPages(
  file: File,
  onProgress?: (page: number, total: number) => void,
): Promise<ExtractedPage[]> {
  const data = new Uint8Array(await file.arrayBuffer())
  const document = await openPdfDocument(data)
  const pages: ExtractedPage[] = []

  try {
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber)
      const viewport = page.getViewport({ scale: 1 })
      const content = await page.getTextContent()
      // getOperatorList populates the font objects used by PDF.js.
      const rules = await ruledRegions(page, viewport)
      const codeFonts = new Set<string>()
      const mathFonts = new Set<string>()
      for (const id of Object.keys(content.styles)) {
        if (!page.commonObjs.has(id)) continue
        const name = page.commonObjs.get(id).name?.replace(/^[A-Z]{6}\+/, '') ?? ''
        if (/^(?:NimbusMon|Courier|CMTT|SFTT|LMMono)|Mono/i.test(name)) codeFonts.add(id)
        // Roman and bold Computer Modern are also used for ordinary LaTeX prose.
        // Treat them as math companions only when they are not body fonts.
        if (/^(?:CM(?:MI|SY|EX)|MS[AB]M|Symbol)|Math|MathItalic/i.test(name)
          || (/^CM(?:R|BX)\d/i.test(name) && !content.items.some(i =>
            isTextItem(i) && i.fontName === id && /[a-z]{3,}\s+[a-z]{3,}/i.test(i.str)))) {
          mathFonts.add(id)
        }
      }
      const positionedItems: PositionedItem[] = []
      for (const item of content.items) {
        if (isTextItem(item) && item.str.trim().length > 0) positionedItems.push(toPositionedItem(item, viewport, mathFonts.has(item.fontName), codeFonts.has(item.fontName)))
      }
      const paragraphs = makeParagraphs(makeLines(positionedItems), rules, detectTableRegions(positionedItems))
      if (pageNumber === 1) markByline(paragraphs, viewport.height)
      pages.push({
        pageNumber,
        width: viewport.width,
        height: viewport.height,
        rotation: viewport.rotation,
        text: paragraphs.map((paragraph) => paragraph.text).join('\n\n'),
        paragraphs,
      })
      onProgress?.(pageNumber, document.numPages)
      page.cleanup()
    }
  } finally {
    await document.destroy()
  }

  return pages
}
