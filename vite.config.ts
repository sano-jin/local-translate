import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '')
  return {
    // GitHub Pages serves project sites below /<repository>/.
    base: env.VITE_BASE_PATH || '/',
    plugins: [vue()],
    server: {
      host: '127.0.0.1',
    },
  }
})
