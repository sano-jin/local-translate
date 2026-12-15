export {}

declare global {
  type TranslatorAvailability = 'available' | 'downloadable' | 'downloading' | 'unavailable'

  interface TranslatorMonitor extends EventTarget {}

  interface TranslatorCreateOptions {
    sourceLanguage: string
    targetLanguage: string
    monitor?: (monitor: TranslatorMonitor) => void
  }

  interface BrowserTranslator {
    readonly inputQuota?: number
    translate(text: string): Promise<string>
    measureInputUsage?(text: string): Promise<number>
  }

  interface TranslatorConstructor {
    availability(options: Pick<TranslatorCreateOptions, 'sourceLanguage' | 'targetLanguage'>): Promise<TranslatorAvailability>
    create(options: TranslatorCreateOptions): Promise<BrowserTranslator>
  }

  interface Window {
    Translator?: TranslatorConstructor
  }
}
