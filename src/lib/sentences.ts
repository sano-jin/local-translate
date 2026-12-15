/** Keep paragraph boundaries so the translator receives enough context. */
export function splitIntoParagraphs(text: string): string[] {
  const normalized = text
    .replace(/\u00ad/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v ]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (!normalized) return []
  return normalized
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.split(/\s*\n\s*/).reduce(joinEnglishLines, '').trim())
    .filter(Boolean)
}

// 数字や大文字、連続するハイフンから複合語を判定する。
// 小文字で続く通常の行末分割はハイフンを取り除いてつなぐ。
export function joinEnglishLines(previous: string, next: string): string {
  if (!previous) return next
  if (!previous.endsWith('-') || previous.endsWith(' -')) return previous + ' ' + next
  const compound = /\d-$|[A-Z]{2,}-$|\w+-\w+-$/.test(previous) || /^\w+-\w/.test(next)
  return (compound || !/^[a-z]/.test(next) ? previous : previous.slice(0, -1)) + next
}

export function splitIntoSentences(text: string): string[] {
  if (typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter('en', { granularity: 'sentence' }).segment(text), ({ segment }) => segment.trim()).filter(Boolean)
  }
  return text.match(/.{1,450}(?:\s|$)|.{1,450}/g)?.map((part) => part.trim()).filter(Boolean) ?? [text]
}

// 文自体が長すぎる場合は空白で区切り、長い識別子だけ文字単位で分割する。
export function splitVeryLongPart(text: string, maxLength = 350): string[] {
  const words = text.split(/\s+/)
  const chunks: string[] = []
  let current = ''
  for (const word of words) {
    if (word.length > maxLength) {
      if (current) chunks.push(current)
      current = ''
      const chars = Array.from(word)
      for (let index = 0; index < chars.length; index += maxLength) chunks.push(chars.slice(index, index + maxLength).join(''))
    } else if (current && `${current} ${word}`.length > maxLength) {
      chunks.push(current)
      current = word
    } else {
      current = current ? `${current} ${word}` : word
    }
  }
  if (current) chunks.push(current)
  return chunks
}
