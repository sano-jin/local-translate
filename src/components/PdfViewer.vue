<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import { openPdfDocument } from '../lib/pdf'

interface PageCard {
  pageNumber: number
  width: number
  height: number
}

const props = defineProps<{
  label: string
  url: string
  fileName: string
  isBusy: boolean
  progress: string
  progressPercent: number | null
  scrollCommand: { progress: number; sequence: number } | null
}>()
const emit = defineEmits<{
  (event: 'scroll-progress', progress: number): void
}>()

const viewer = ref<HTMLElement | null>(null)
const pages = ref<PageCard[]>([])
const isLoading = ref(false)
const loadError = ref('')
let pdfDocument: PDFDocumentProxy | null = null
let observer: IntersectionObserver | null = null
let resizeObserver: ResizeObserver | null = null
const pageElements = new Map<number, HTMLElement>()
const canvases = new Map<number, HTMLCanvasElement>()
const visiblePages = new Set<number>()
const renderedPages = new Set<number>()
const renderTasks = new Map<number, RenderTask>()
let pendingSyncedScrollTop: number | null = null
let scrollEmitFrame: number | null = null

function applyScrollCommand(command: { progress: number; sequence: number } | null): void {
  if (!command) return
  const container = viewer.value
  if (!container) return
  const maxScrollTop = container.scrollHeight - container.clientHeight
  if (maxScrollTop <= 0) return
  const targetScrollTop = Math.max(0, Math.min(1, command.progress)) * maxScrollTop
  if (Math.abs(container.scrollTop - targetScrollTop) <= 1) return
  if (scrollEmitFrame !== null) {
    cancelAnimationFrame(scrollEmitFrame)
    scrollEmitFrame = null
  }
  pendingSyncedScrollTop = targetScrollTop
  container.scrollTop = targetScrollTop
}

function onScroll(): void {
  const container = viewer.value
  if (!container) return
  if (pendingSyncedScrollTop !== null) {
    const isSyncedScroll = Math.abs(container.scrollTop - pendingSyncedScrollTop) <= 1
    pendingSyncedScrollTop = null
    if (isSyncedScroll) return
  }
  if (scrollEmitFrame !== null) return
  scrollEmitFrame = requestAnimationFrame(() => {
    scrollEmitFrame = null
    const currentViewer = viewer.value
    if (!currentViewer) return
    const maxScrollTop = currentViewer.scrollHeight - currentViewer.clientHeight
    const progress = maxScrollTop > 0 ? currentViewer.scrollTop / maxScrollTop : 0
    emit('scroll-progress', Math.max(0, Math.min(1, progress)))
  })
}

function setPageElement(pageNumber: number, element: Element | null): void {
  const previous = pageElements.get(pageNumber)
  if (previous && observer) observer.unobserve(previous)
  if (!(element instanceof HTMLElement)) {
    pageElements.delete(pageNumber)
    return
  }
  pageElements.set(pageNumber, element)
  observer?.observe(element)
}

function setCanvas(pageNumber: number, element: Element | null): void {
  if (element instanceof HTMLCanvasElement) canvases.set(pageNumber, element)
  else canvases.delete(pageNumber)
}

async function renderPage(pageNumber: number): Promise<void> {
  const pageCanvas = canvases.get(pageNumber)
  const container = viewer.value
  if (!pdfDocument || !pageCanvas || !container || !visiblePages.has(pageNumber)) return
  const activeDocument = pdfDocument
  let activeTask: RenderTask | null = null

  try {
    const page: PDFPageProxy = await activeDocument.getPage(pageNumber)
    if (activeDocument !== pdfDocument || pageCanvas !== canvases.get(pageNumber)) return
    const naturalViewport = page.getViewport({ scale: 1 })
    const cssWidth = Math.max(80, container.clientWidth - 28)
    const fitScale = Math.min(cssWidth / naturalViewport.width, 1.35)
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2)
    const renderScale = fitScale * pixelRatio
    const viewport = page.getViewport({ scale: renderScale })
    const pixelWidth = Math.ceil(viewport.width)
    const pixelHeight = Math.ceil(viewport.height)
    const existingTask = renderTasks.get(pageNumber)
    const hasSameRenderSize = pageCanvas.width === pixelWidth && pageCanvas.height === pixelHeight
    if (hasSameRenderSize && (renderedPages.has(pageNumber) || existingTask)) return

    existingTask?.cancel()
    pageCanvas.width = pixelWidth
    pageCanvas.height = pixelHeight
    pageCanvas.style.width = `${viewport.width / pixelRatio}px`
    pageCanvas.style.height = `${viewport.height / pixelRatio}px`
    const task = page.render({ canvasContext: pageCanvas.getContext('2d')!, viewport })
    activeTask = task
    renderTasks.set(pageNumber, task)
    await task.promise
    if (renderTasks.get(pageNumber) !== task) return
    renderedPages.add(pageNumber)
    page.cleanup()
  } catch (error) {
    if (error instanceof Error && error.name === 'RenderingCancelledException') return
    loadError.value = 'ページを表示できませんでした。'
  } finally {
    if (activeTask && renderTasks.get(pageNumber) === activeTask) renderTasks.delete(pageNumber)
  }
}

function setupObserver(): void {
  observer?.disconnect()
  observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const pageNumber = Number((entry.target as HTMLElement).dataset.pageNumber)
      if (!Number.isFinite(pageNumber)) continue
      if (entry.isIntersecting) {
        visiblePages.add(pageNumber)
        void renderPage(pageNumber)
      } else {
        visiblePages.delete(pageNumber)
        if (!renderedPages.has(pageNumber)) renderTasks.get(pageNumber)?.cancel()
      }
    }
  }, { root: viewer.value, rootMargin: '700px 0px' })
  for (const element of pageElements.values()) observer.observe(element)
}

async function clearDocument(): Promise<void> {
  observer?.disconnect()
  for (const task of renderTasks.values()) task.cancel()
  renderTasks.clear()
  visiblePages.clear()
  renderedPages.clear()
  pageElements.clear()
  canvases.clear()
  const previous = pdfDocument
  pdfDocument = null
  pages.value = []
  if (previous) await previous.destroy()
}

async function loadDocument(url: string): Promise<void> {
  await clearDocument()
  loadError.value = ''
  if (!url) return
  isLoading.value = true
  try {
    const document = await openPdfDocument(url)
    pdfDocument = document
    const pageCards: PageCard[] = []
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber)
      const viewport = page.getViewport({ scale: 1 })
      pageCards.push({ pageNumber, width: viewport.width, height: viewport.height })
      page.cleanup()
    }
    if (pdfDocument !== document) {
      await document.destroy()
      return
    }
    pages.value = pageCards
    await nextTick()
    applyScrollCommand(props.scrollCommand)
    setupObserver()
    if (pageCards.length) {
      visiblePages.add(1)
      void renderPage(1)
    }
  } catch {
    loadError.value = 'PDFを表示できませんでした。'
  } finally {
    isLoading.value = false
  }
}

onMounted(() => {
  applyScrollCommand(props.scrollCommand)
  if (viewer.value) {
    resizeObserver = new ResizeObserver(() => {
      for (const pageNumber of visiblePages) void renderPage(pageNumber)
    })
    resizeObserver.observe(viewer.value)
  }
})

watch(() => props.url, (url) => void loadDocument(url), { immediate: true })
watch(() => props.scrollCommand, applyScrollCommand)

onBeforeUnmount(() => {
  if (scrollEmitFrame !== null) cancelAnimationFrame(scrollEmitFrame)
  resizeObserver?.disconnect()
  observer?.disconnect()
  void clearDocument()
})
</script>

<template>
  <section class="pdf-view" :aria-label="`${label}PDFビューア`">
    <div ref="viewer" class="pdf-scroll" @scroll.passive="onScroll">
      <div v-if="!url && !isLoading" class="viewer-empty">{{ label }}</div>
      <div v-if="isLoading" class="viewer-empty">PDFを読み込んでいます…</div>
      <div v-if="loadError" class="viewer-empty viewer-error" role="status">{{ loadError }}</div>
      <article
        v-for="page in pages"
        :key="`${url}-${page.pageNumber}`"
        :ref="(element) => setPageElement(page.pageNumber, element as Element | null)"
        class="pdf-page"
        :data-page-number="page.pageNumber"
        :style="{ aspectRatio: `${page.width} / ${page.height}` }"
        :aria-label="`${fileName} ${page.pageNumber}ページ`"
      >
        <canvas :ref="(element) => setCanvas(page.pageNumber, element as Element | null)" />
        <span class="page-number">{{ page.pageNumber }}</span>
      </article>
    </div>
    <div
      v-if="isBusy"
      class="viewer-progress"
      role="progressbar"
      :aria-label="progress || '翻訳の進行状況'"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="progressPercent ?? undefined"
      :aria-valuetext="progressPercent === null ? '処理中' : `${Math.round(progressPercent)}%`"
    >
      <svg class="progress-ring" viewBox="0 0 44 44" aria-hidden="true">
        <circle class="progress-ring-track" cx="22" cy="22" r="17" />
        <circle
          class="progress-ring-value"
          :class="{ 'is-indeterminate': progressPercent === null }"
          cx="22"
          cy="22"
          r="17"
          :style="progressPercent === null ? undefined : { strokeDashoffset: `${106.8 * (1 - progressPercent / 100)}` }"
        />
      </svg>
      <span class="progress-ring-label">{{ progressPercent === null ? '…' : `${Math.round(progressPercent)}%` }}</span>
    </div>
  </section>
</template>
