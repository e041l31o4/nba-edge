import React from 'react'
import { Capacitor } from '@capacitor/core'
import ReactDOM from 'react-dom/client'
import App from './App'
import MembershipGate from './MembershipGate'
import './styles.css'
import './membership.css'
import './edge-theme.css'

ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><MembershipGate><App /></MembershipGate></React.StrictMode>)

// PWA shell only: never cache Supabase auth, member datasets, odds, predictions, or scores.
if (!Capacitor.isNativePlatform() && 'serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, {
      scope: import.meta.env.BASE_URL
    }).catch(error => {
      console.warn('NBA EDGE PWA service worker registration failed:', error)
    })
  })
}
