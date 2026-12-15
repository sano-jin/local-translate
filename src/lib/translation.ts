import { splitIntoSentences } from './sentences.ts'

type Translate = (input: string) => Promise<string>

// URL やメールだけの行は原文を残す。説明文に含まれる場合はアドレスだけを保護する。
const link = /https?:\/\/[^\s<>"「」]+(?<![.,;:!?)\]])|[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi

export function isNotation(text: string): boolean {
  const prose = text.replace(link, '').trim()
  return /^[A-Z][A-Z0-9]{0,3}$/.test(prose.replace(/\s+/g, '')) || !/[A-Za-z]{3,}/.test(prose)
}

// 数値・単位だけの欄、引用付きの名称、識別子を文章として訳さない。
// 見出しでは短い単語や大文字の表記も多いので、本文のラベル判定とは分ける。
export function isTableText(text: string): boolean {
  if (/\[\d+[\d, –-]*\]|[=±×÷∑∫<>≤≥_{}]|https?:\/\/|@/.test(text)) return false
  if (/^[A-Z\d.-]{1,4}$/.test(text) || /^[\d.,%+\s-]+[a-zA-Z]{0,3}$/.test(text)) return false
  if (/\d\s*[xX]\s*\d|^[A-Za-z]+-?\d+[\w-]*(?:\s+[A-Za-z])?$/.test(text)) return false
  if (/^[A-Za-z]+[A-Z][a-z]+$/.test(text)) return false
  return /[A-Za-z]{3,}/.test(text) || /^[A-Z][a-z]$/.test(text)
}

const magnitudes: Record<string, number> = {
  thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12,
  万: 1e4, 億: 1e8, 兆: 1e12,
}

// 英語と日本語で異なる桁区切りと大きな数の表記を比較用にそろえる。
// 例：3.6 billion と 36億。訳文自体の数値は書き換えない。
function valueTokens(text: string) {
  return text.normalize('NFKC')
    .replace(/(\d)\s+%/g, '$1%')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/(\d+(?:\.\d+)?)\s*(thousand\b|million\b|billion\b|trillion\b|[万億兆])/gi,
      (_, amount: string, unit: string) => String(Number(amount) * magnitudes[unit.toLowerCase()]))
    .replace(/QZX\s*(\d+)\s*XZQ/gi, 'QZX$1XZQ')
    .match(/QZX\d+XZQ|\d+(?:\.\d+)?%?/g) ?? []
}

// 日本語の語順を許容しつつ、同じ数値が複数回現れる場合は出現回数も確認する。
function losesValues(source: string, result: string) {
  const available = new Map<string, number>()
  for (const token of valueTokens(result)) available.set(token, (available.get(token) ?? 0) + 1)
  for (const token of valueTokens(source)) {
    const count = available.get(token)
    if (!count) return true
    available.set(token, count - 1)
  }
  return false
}

// 数値を含むセルは桁や百分率が失われたまま差し替えない。
export function sameCellValues(source: string, translated: string): boolean {
  const expected = valueTokens(source)
  return !expected.length || expected.join('|') === valueTokens(translated).join('|')
}

const citation = /\[\d+(?:\s*[,–-]\s*\d+)*\]/g

// 数式用の ID とは別の記号を使う。訳文内で順序が入れ替わっても、
// 各 ID がちょうど一度ずつ現れたときだけ元の文字列に戻す。
async function translateProtected(text: string, translate: Translate, includeCitations = false) {
  const values: string[] = []
  const protect = (value: string) => 'ZXT' + values.push(value) + 'TXZ'
  let input = text.replace(link, protect)
  if (includeCitations) input = input.replace(citation, protect)
  if (!values.length) return translate(text)
  if (/ZXT|TXZ/i.test(text)) throw new Error('原文と保護用の記号が重複しています。')

  const translated = await translate(input)
  const remaining = new Set(values.keys())
  const restored = translated.replace(/ZXT\s*(\d+)\s*TXZ/gi, (marker, id) => {
    const index = Number(id) - 1
    return remaining.delete(index) ? values[index] : marker
  })
  if (remaining.size || /ZXT|TXZ/i.test(restored)) {
    throw new Error('原文中のアドレスまたは引用番号を復元できませんでした。')
  }
  return restored
}

// まず段落全体で翻訳する。数値・数式 ID の欠落が疑われるときだけ
// 引用番号の保護、文単位の翻訳の順に試す。再試行で改善しなければ
// 文脈を保った初回の訳を使う。数式の最終的な照合は呼び出し元で行う。
async function translateChecked(text: string, translate: Translate) {
  const paragraph = await translateProtected(text, translate)
  if (!losesValues(text, paragraph)) return paragraph

  if (text.match(citation)) {
    const retry = await translateProtected(text, translate, true).catch(() => '')
    if (retry && !losesValues(text, retry)) return retry
  }
  if (typeof Intl.Segmenter !== 'function') return paragraph
  const sentences = splitIntoSentences(text)
  if (sentences.length < 2) return paragraph
  const parts: string[] = []
  for (const sentence of sentences) {
    const part = await translateProtected(sentence, translate, true).catch(() => '')
    if (!part || losesValues(sentence, part)) return paragraph
    parts.push(part)
  }
  return parts.join(' ')
}

export async function translateProse(text: string, translate: Translate) {
  const result = await translateChecked(text, translate)
  // 日本語同士の余分な空白を取り、英数字の語境界は保つ。
  return result
    .replace(/(?<=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}。]) +(?=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])/gu, '')
    .replace(/\[\d+(?:、\s*\d+)+\]/g, citation => citation.replace(/、\s*/g, ', '))
}

// 数字の直後の単独の × は、記号も含めてモデルに渡す。
// 寸法（例：3 × 4）や同じ倍率が複数ある場合は通常の数式処理に任せる。
export async function translateMultiplier(text: string, marker: string, translate: Translate) {
  const match = text.match(/(\d+(?:\.\d+)?)\s+(QZX\d+XZQ)(?=\s+[A-Za-z])/)
  if (!match || match[2] !== marker) return
  const amount = match[1]
  const result = await translate(text.replace(match[0], amount + '×'))
  const matches = [...result.matchAll(/(\d+(?:\.\d+)?)\s*[倍×]/g)].filter(m => m[1] === amount)
  if (matches.length !== 1 || /QZX|XZQ/i.test(result)) return
  const multiplier = matches[0]
  return result.slice(0, multiplier.index) + amount + marker + result.slice(multiplier.index + multiplier[0].length)
}
