<script setup lang="ts">
import { isNotation, isTableText } from './lib/translation'
import { translateParagraph } from './lib/paragraphTranslator'
import { onBeforeUnmount, ref } from 'vue'
import PdfViewer from './components/PdfViewer.vue'
import type { ExtractedPage } from './lib/pdf'

import type { TranslatedPage } from './lib/translatedPdf'

interface ScrollSyncCommand {
  progress: number
  sequence: number
}

const fileInput = ref<HTMLInputElement | null>(null)
const fileName = ref('')
const originalPdfUrl = ref('')
const translatedPdfUrl = ref('')
const progress = ref('')
const progressPercent = ref<number | null>(0)
const originalScrollCommand = ref<ScrollSyncCommand | null>(null)
const translatedScrollCommand = ref<ScrollSyncCommand | null>(null)
const translationComplete = ref(false)
const errorMessage = ref('')
const isBusy = ref(false)
const progressStage = ref<'idle' | 'extract' | 'model' | 'translate' | 'build'>('idle')
const modelDownloadProgress = ref<number | null>(null)
let activeTranslator: BrowserTranslator | null = null
let translatorPromise: Promise<BrowserTranslator> | null = null
let sourcePages: ExtractedPage[] = []
let currentFile: File | null = null
let scrollSyncSequence = 0

function syncOriginalScroll(progress: number): void {
  translatedScrollCommand.value = { progress, sequence: ++scrollSyncSequence }
}

function syncTranslatedScroll(progress: number): void {
  originalScrollCommand.value = { progress, sequence: ++scrollSyncSequence }
}

function openFilePicker(): void {
  if (isBusy.value) return
  // Chrome may require user activation to start downloading its translation model.
  void requestTranslator().catch(() => {})
  fileInput.value?.click()
}

function onFileInput(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) void loadPdf(file)
}

function requestTranslator(): Promise<BrowserTranslator> {
  if (activeTranslator) return Promise.resolve(activeTranslator)
  if (translatorPromise) return translatorPromise
  const translatorApi = window.Translator
  if (!translatorApi) return Promise.reject(new Error('翻訳にはブラウザ内蔵Translator API対応のChromeが必要です。'))

  translatorPromise = translatorApi.create({
    sourceLanguage: 'en',
    targetLanguage: 'ja',
    monitor(monitor) {
      monitor.addEventListener('downloadprogress', (event) => {
        const loaded = (event as ProgressEvent).loaded
        if (!Number.isFinite(loaded)) return
        modelDownloadProgress.value = Math.max(0, Math.min(1, loaded))
        if (isBusy.value && progressStage.value === 'model') {
          progressPercent.value = 15 + modelDownloadProgress.value * 10
        }
      })
    },
  }).then((translator) => {
    activeTranslator = translator
    modelDownloadProgress.value = 1
    return translator
  }).catch((error: unknown) => {
    translatorPromise = null
    throw error
  })
  return translatorPromise
}

function revokeUrl(url: string): void {
  if (url) URL.revokeObjectURL(url)
}

async function loadPdf(file: File): Promise<void> {
  if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
    errorMessage.value = 'PDFファイルを選択してください。'
    return
  }
  if (file.size > 150 * 1024 * 1024) {
    errorMessage.value = '150 MB以下のPDFを選択してください。'
    return
  }

  revokeUrl(originalPdfUrl.value)
  revokeUrl(translatedPdfUrl.value)
  originalPdfUrl.value = URL.createObjectURL(file)
  translatedPdfUrl.value = ''
  originalScrollCommand.value = null
  translatedScrollCommand.value = null
  fileName.value = file.name
  currentFile = file
  sourcePages = []
  translationComplete.value = false
  errorMessage.value = ''
  progress.value = 'PDFを読み込んでいます…'
  progressPercent.value = 0
  progressStage.value = 'extract'
  isBusy.value = true

  try {
    const pages = await import('./lib/pdf').then(({ extractPdfPages }) => extractPdfPages(file, (page, total) => {
      progress.value = `PDFを読み込んでいます… ${page} / ${total}`
      progressPercent.value = total ? (page / total) * 15 : 0
    }))
    const paragraphCount = pages.reduce((total, page) => total + page.paragraphs.length, 0)
    if (paragraphCount === 0) throw new Error('テキストを抽出できませんでした。スキャン画像だけのPDFは読み取れません。')
    sourcePages = pages
    await translatePdf(file, pages)
  } catch (error) {
    errorMessage.value = translationErrorMessage(error)
    progress.value = ''
    progressPercent.value = null
  } finally {
    progressStage.value = 'idle'
    isBusy.value = false
  }
}

function translationErrorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === 'NotAllowedError') {
    return '翻訳モデルの準備に操作が必要です。「翻訳を開始」を押してください。'
  }
  if (error instanceof Error) return error.message
  return 'PDFを翻訳できませんでした。'
}

async function translatePdf(file: File, pages: ExtractedPage[]): Promise<void> {
  errorMessage.value = ''
  progress.value = '翻訳モデルを準備しています…'
  progressStage.value = 'model'
  progressPercent.value = modelDownloadProgress.value === null ? null : 15 + modelDownloadProgress.value * 10

  const translator = await requestTranslator()
  const translatedPages: TranslatedPage[] = pages.map((page) => ({
    pageNumber: page.pageNumber,
    paragraphs: page.paragraphs.map((paragraph) => ({ ...paragraph, translated: '' })),
  }))
  const paragraphs = translatedPages.flatMap((page) => page.paragraphs.map((paragraph) => ({ pageNumber: page.pageNumber, paragraph })))
  let failedCount = 0
  progressStage.value = 'translate'
  progressPercent.value = 25
  for (const [index, item] of paragraphs.entries()) {
    progress.value = `翻訳しています… ${index + 1} / ${paragraphs.length}`
    progressPercent.value = 25 + (index / paragraphs.length) * 65
    const { text, fontSize, width, rotation, isTable, isFormula } = item.paragraph
    const label = (width < fontSize * 10 && fontSize < 8)
      || Math.abs(rotation - pages[item.pageNumber - 1].rotation) % 360 > 0.5
    const skipText = isTable
      ? !item.paragraph.isTableCell || !isTableText(text)
      : label || isNotation(text)
    if (item.paragraph.isCode || item.paragraph.isByline || isFormula || skipText || item.paragraph.isReference) {
      item.paragraph.translated = item.paragraph.text
      progressPercent.value = 25 + ((index + 1) / paragraphs.length) * 65
      continue
    }
    try {
      item.paragraph.translated = await translateParagraph(translator, text, item.paragraph.inline)
    } catch {
      item.paragraph.translated = item.paragraph.text
      failedCount += 1
    }
    progressPercent.value = 25 + ((index + 1) / paragraphs.length) * 65
  }

  progressStage.value = 'build'
  progressPercent.value = 90
  progress.value = '翻訳PDFを作成しています…'
  const { buildTranslatedPdf } = await import('./lib/translatedPdf')
  const { blob: translatedBlob, preservedParagraphs } = await buildTranslatedPdf(
    file,
    file.name.replace(/\.pdf$/i, ''),
    translatedPages,
    (page, total) => {
      progress.value = `翻訳PDFを作成しています… ${page} / ${total}`
      progressPercent.value = 90 + (page / total) * 9
    },
  )
  translatedPdfUrl.value = URL.createObjectURL(translatedBlob)
  const statusParts = ['翻訳完了']
  if (failedCount) statusParts.push(`${failedCount}段落は翻訳できませんでした`)
  if (preservedParagraphs) statusParts.push(`${preservedParagraphs}段落は配置を保つため原文のままです`)
  progress.value = statusParts.join(' · ')
  progressPercent.value = 100
  translationComplete.value = true
}

async function startTranslation(): Promise<void> {
  if (!currentFile || sourcePages.length === 0 || isBusy.value) return
  isBusy.value = true
  translationComplete.value = false
  errorMessage.value = ''
  try {
    await translatePdf(currentFile, sourcePages)
  } catch (error) {
    errorMessage.value = translationErrorMessage(error)
    progress.value = ''
    progressPercent.value = null
  } finally {
    progressStage.value = 'idle'
    isBusy.value = false
  }
}

function downloadTranslatedPdf(): void {
  if (!translatedPdfUrl.value) return
  if (!fileName.value) return
  const anchor = document.createElement('a')
  anchor.href = translatedPdfUrl.value
  anchor.download = `${fileName.value.replace(/\.pdf$/i, '')}_ja.pdf`
  anchor.click()
}

onBeforeUnmount(() => {
  revokeUrl(originalPdfUrl.value)
  revokeUrl(translatedPdfUrl.value)
})
</script>

<template>
  <main class="app-shell">
    <header class="toolbar">
      <input ref="fileInput" class="file-input" type="file" accept=".pdf,application/pdf" @change="onFileInput">
      <button class="action-button open-button" type="button" :disabled="isBusy" @click="openFilePicker">PDFを開く</button>
      <span v-if="fileName" class="file-name" :title="fileName">{{ fileName }}</span>
      <span class="status" :class="{ 'status-error': errorMessage }" role="status">{{ errorMessage || progress }}</span>
      <button v-if="translatedPdfUrl" class="action-button download-button" type="button" :disabled="isBusy" @click="downloadTranslatedPdf">
        翻訳PDFをダウンロード
      </button>
      <button v-else-if="sourcePages.length && !isBusy" class="action-button download-button" type="button" @click="startTranslation">
        翻訳を開始
      </button>
      <button v-else class="action-button download-button" type="button" disabled>
        {{ isBusy ? '処理中…' : 'アップロード後に自動翻訳' }}
      </button>
      <div
        v-if="isBusy"
        class="progress-inline"
        role="progressbar"
        :aria-label="progress || '翻訳の進行状況'"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="progressPercent ?? undefined"
        :aria-valuetext="progressPercent === null ? '処理中' : `${Math.round(progressPercent)}%`"
      >
        <div class="progress-track">
          <span
            class="progress-fill"
            :class="{ 'is-indeterminate': progressPercent === null }"
            :style="progressPercent === null ? undefined : { width: `${progressPercent}%` }"
          />
        </div>
        <span v-if="progressPercent !== null" class="progress-value">{{ Math.round(progressPercent) }}%</span>
      </div>
    </header>

    <section class="pdf-pair" aria-label="原文と翻訳PDF">
      <PdfViewer
        label="原文"
        :url="originalPdfUrl"
        :file-name="fileName"
        :scroll-command="originalScrollCommand"
        @scroll-progress="syncOriginalScroll"
      />
      <PdfViewer
        label="日本語訳"
        :url="translatedPdfUrl"
        :file-name="fileName"
        :scroll-command="translatedScrollCommand"
        @scroll-progress="syncTranslatedScroll"
      />
    </section>
  </main>
</template>
