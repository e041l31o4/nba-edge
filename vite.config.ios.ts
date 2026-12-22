import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Native WKWebView loads the bundled app from the app container,
// so assets must use relative paths. The normal GitHub Pages build
// keeps its existing /nba-edge/ base in vite.config.ts.
export default defineConfig({
  plugins: [react()],
  base: './'
})
