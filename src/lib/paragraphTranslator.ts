import type { FormulaBox } from './pdf'
import { splitIntoSentences, splitVeryLongPart } from './sentences.ts'
import { translateMultiplier, translateProse } from './translation.ts'

// 本文と数式入りの段落で、文字数制限と翻訳結果の検査を共有する。
export async function translateParagraph(translator: BrowserTranslator, text: string, boxes?: FormulaBox[], listMarker?: string): Promise<string> {
  const prefix = listMarker && text.startsWith(listMarker + ' ') ? listMarker + ' ' : ''
  const body = text.slice(prefix.length)
  const translated = boxes?.length
    ? await translateWithMath(translator, body, boxes)
    : await translateText(translator, body)
  return prefix + translated
}

function translateText(translator: BrowserTranslator, text: string) {
  return translateProse(text, input => translateWithinQuota(translator, input))
}

// モデルの入力上限を超えたときだけ文境界で分割し、収まる範囲で文をまとめる。
async function translateWithinQuota(translator: BrowserTranslator, text: string): Promise<string> {
  if (!translator.measureInputUsage || translator.inputQuota === undefined) return translator.translate(text)
  const usage = await translator.measureInputUsage(text)
  if (usage <= translator.inputQuota) return translator.translate(text)

  let parts = splitIntoSentences(text)
  if (parts.length === 1 && parts[0] === text) parts = splitVeryLongPart(text)
  const batches: string[] = []
  let batch = ''
  for (const part of parts) {
    const candidate = batch ? `${batch} ${part}` : part
    const candidateUsage = await translator.measureInputUsage(candidate)
    if (batch && candidateUsage > translator.inputQuota) {
      batches.push(batch)
      batch = part
    } else {
      batch = candidate
    }
  }
  if (batch) batches.push(batch)

  const translations: string[] = []
  for (const item of batches) {
    const itemUsage = await translator.measureInputUsage(item)
    if (itemUsage > translator.inputQuota) {
      for (const smallerPart of splitVeryLongPart(item)) translations.push(await translator.translate(smallerPart))
    } else {
      translations.push(await translator.translate(item))
    }
  }
  return translations.join(' ')
}

function formulaIds(text: string) {
  return [...text.matchAll(/QZX(\d+)XZQ/g)].map(match => Number(match[1])).sort((a, b) => a - b)
}

async function translateWithMath(translator: BrowserTranslator, text: string, boxes: FormulaBox[]) {
  const count = boxes.length
  const translate = (input: string) => translateText(translator, input)

  async function translatePart(part: string, retrySentences: boolean): Promise<string> {
    const ids = formulaIds(part)
    if (!ids.length) return translate(part)

    // 倍率記号と下付き数字は前の語と一体で翻訳し、対応が一意のときだけ元の字形を戻す。
    if (ids.length === 1 && boxes[ids[0] - 1]?.multiplicationSign) {
      const result = await translateMultiplier(part, 'QZX' + ids[0] + 'XZQ', translate)
      if (result) return result
    }
    const subscript = ids.length === 1 ? boxes[ids[0] - 1]?.subscript : undefined
    if (subscript) {
      const token = subscript.base + subscript.digits
      const marker = 'QZX' + ids[0] + 'XZQ'
      if (!part.includes(token)) {
        const result = await translate(part.replace(marker, token))
        const pieces = result.split(token)
        if (pieces.length === 2 && !/QZX|XZQ/i.test(result)) return pieces.join(marker)
      }
    }
    // 記号が壊れた場合は数値形式で再試行する。語順は変わっても ID の重複や欠落は許さない。
    for (const numeric of [false, true]) {
      if (numeric && /\[87\d{4}\]/.test(part)) break
      const input = numeric ? part.replace(/QZX(\d+)XZQ/g, (_, id) => '[' + (870000 + Number(id)) + ']') : part
      const result = await translate(input)
      const marker = numeric ? /[\[［]\s*87(\d{4})\s*[\]］]/g : /QZX\s*(\d+)\s*XZQ/gi
      const normalized = result.replace(marker, (_, id) => 'QZX' + Number(id) + 'XZQ')
      if (formulaIds(normalized).join() === ids.join()
        && !/QZX|XZQ/i.test(normalized.replace(/QZX\d+XZQ/g, ''))) return normalized
    }
    if (retrySentences) {
      const sentences = splitIntoSentences(part)
      if (sentences.length > 1) {
        const translated = []
        for (const sentence of sentences) translated.push(await translatePart(sentence, false))
        return translated.join(' ')
      }
    }
    throw new Error('数式の対応を確認できませんでした')
  }

  const result = await translatePart(text, true)
  const ids = formulaIds(result)
  if (ids.length !== count || ids.some((id, i) => id !== i + 1)) {
    throw new Error('数式の対応を確認できませんでした')
  }
  return result
}
