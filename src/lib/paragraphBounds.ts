import type { PositionedParagraph } from './pdf'

type ReadBand = (left: number, top: number, width: number, height: number) => Uint8ClampedArray

export function overlayPadding(p: PositionedParagraph) {
  return p.isTable ? 0 : p.fontSize * 0.035
}

// A lowered glyph can extend the nominal line box into the next paragraph.
// Only trim against a visibly empty horizontal row in the source rendering.
export function separateParagraphs<T extends PositionedParagraph>(paragraphs: T[], scale: number, read: ReadBand): T[] {
  const result = paragraphs.map(p => ({ ...p }))
  const prose = result.filter(p => !p.rotation && !p.isFormula && !p.isCode && !p.isTable
    && !p.isReference && !p.isByline && p.height >= p.fontSize)
    .sort((a, b) => a.centerY - a.height / 2 - (b.centerY - b.height / 2))

  for (const [i, above] of prose.entries()) {
    const bottom = above.centerY + above.height / 2
    for (let j = i + 1; j < prose.length; j++) {
      const below = prose[j]
      const top = below.centerY - below.height / 2
      if (top >= bottom) break
      const size = Math.min(above.fontSize, below.fontSize)
      if (bottom - top > size * 0.2) continue
      const left = above.centerX - above.width / 2
      const right = above.centerX + above.width / 2
      if (Math.abs(left - (below.centerX - below.width / 2)) > size
        || Math.abs(right - (below.centerX + below.width / 2)) > size) continue

      const x = Math.floor(Math.min(left, below.centerX - below.width / 2) * scale)
      const width = Math.ceil(Math.max(right, below.centerX + below.width / 2) * scale) - x
      const y = Math.floor(top * scale)
      const height = Math.ceil(bottom * scale) - y
      const pixels = read(x, y, width, height)
      for (let row = 0; row < height; row++) {
        const start = row * width * 4
        if (!pixels.subarray(start, start + width * 4).every(channel => channel >= 250)) continue
        const boundary = (y + row + 0.5) / scale
        const trimBottom = Math.max(0, bottom - boundary + overlayPadding(above))
        const trimTop = Math.max(0, boundary - top + overlayPadding(below))
        if (above.height - trimBottom < above.fontSize || below.height - trimTop < below.fontSize) continue
        above.centerY -= trimBottom / 2
        above.height -= trimBottom
        below.centerY += trimTop / 2
        below.height -= trimTop
        break
      }
      break
    }
  }
  return result
}
