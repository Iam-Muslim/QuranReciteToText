import { createApp } from 'vue'
import './style.css'
import App from './App.vue'
import { ensurePersistentStorage } from './services/projectVault'
import { projectStore } from './services/projectStore'

/**
 * Application Bootstrap
 *
 * 1. Installs global error handlers to prevent unhandled UI crashes.
 * 2. Mounts the root App component to the DOM.
 * 3. Registers the offline service worker in browser (PWA) mode.
 */
function bootstrap() {
  const app = createApp(App)

  // Global Vue runtime error handler
  app.config.errorHandler = (err, _instance, info) => {
    console.error('[QuranReciteToText] Vue Component Error:', err, { info })
  }

  // Global unhandled promise rejection handler
  window.addEventListener('unhandledrejection', (event) => {
    console.warn('[QuranReciteToText] Unhandled Promise Rejection:', event.reason)
  })

  // Mount root application
  app.mount('#app')

  if (import.meta.env.DEV) (window as any).__projectStore = projectStore

  // Register offline Service Worker for browser PWA
  if (typeof window !== 'undefined' && 'serviceWorker' in navigator && !((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch((err) => {
        console.warn('[QuranReciteToText] Service worker registration bypassed:', err)
      })
    })
    void ensurePersistentStorage()
  }
}

// Start application
bootstrap()
