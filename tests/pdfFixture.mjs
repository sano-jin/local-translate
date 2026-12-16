import { registerHooks } from 'node:module'

// ブラウザ用の Worker URL だけを Node.js 用に解決し、本番と同じ抽出処理を通す。
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'pdfjs-dist') return next('pdfjs-dist/legacy/build/pdf.mjs', context)
    if (name === 'pdfjs-dist/build/pdf.worker.min.mjs?url') {
      const worker = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')
      return { shortCircuit: true, url: 'data:text/javascript,export default ' + JSON.stringify(worker) }
    }
    if (name === './sentences') return next('./sentences.ts', context)
    return next(name, context)
  },
})
export const { extractPdfPages } = await import('../src/lib/pdf.ts')
hooks.deregister()
