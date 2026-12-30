import { supabase } from './supabase'

const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {}
const privateMode = env.VITE_MEMBERSHIP_ENABLED === 'true'
const baseUrl = env.BASE_URL ?? '/'

// Member pages request several independent datasets during startup. Allow a wider,
// bounded read burst and reuse recent results so the five-minute refresh does not
// download the same large JSON payloads repeatedly.
const MAX_PRIVATE_READS = 8
let activePrivateReads = 0
const privateReadWaiters: Array<() => void> = []
const privateReadsInFlight = new Map<string, Promise<unknown>>()
const privateDatasetCache = new Map<string, { value: unknown; expiresAt: number }>()
let authGeneration = 0

const cacheTtlMs = (key: string) => {
  if (key === 'prediction-ledger') return 20_000
  if (key === 'odds') return 30_000
  if (key === 'odds-history') return 5 * 60_000
  return 2 * 60_000
}

// Never carry private data across account changes or sign-out.
supabase?.auth.onAuthStateChange(() => {
  authGeneration += 1
  privateDatasetCache.clear()
  privateReadsInFlight.clear()
})


// Bound every private dataset read: a hung Supabase request must surface as an
// error the UI can show/retry, never as an endless loading screen.
const withTimeout = <T,>(promise: Promise<T>, ms = 15_000): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => window.setTimeout(() => reject(new Error('會員資料讀取逾時，請稍後重新整理')), ms)),
  ])

async function withPrivateReadSlot<T>(request: () => Promise<T>): Promise<T> {
  if (activePrivateReads >= MAX_PRIVATE_READS) {
    await new Promise<void>(resolve => privateReadWaiters.push(resolve))
  } else {
    activePrivateReads += 1
  }

  try {
    return await request()
  } finally {
    const next = privateReadWaiters.shift()
    if (next) next()
    else activePrivateReads -= 1
  }
}

export async function loadDataset<T>(key: string, publicFile: string): Promise<T | null> {
  if (privateMode) {
    const client = supabase
    if (!client) throw new Error('會員資料庫尚未設定')

    const cached = privateDatasetCache.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.value as T | null
    if (cached) privateDatasetCache.delete(key)

    const existing = privateReadsInFlight.get(key)
    if (existing) return existing as Promise<T | null>

    const requestGeneration = authGeneration
    const request = withPrivateReadSlot(async () => {
      const { data, error } = await withTimeout(Promise.resolve(client.rpc('get_member_dataset', { p_dataset_key: key })))
      if (error) throw new Error(error.message || '會員資料讀取失敗')
      if (requestGeneration === authGeneration) {
        privateDatasetCache.set(key, { value: data, expiresAt: Date.now() + cacheTtlMs(key) })
      }
      return data as T
    })
    privateReadsInFlight.set(key, request)

    try {
      return await request
    } finally {
      if (privateReadsInFlight.get(key) === request) privateReadsInFlight.delete(key)
    }
  }

  const response = await fetch(`${baseUrl}data/${publicFile}?t=${Date.now()}`, { cache: 'no-store' })
  if (!response.ok) return null
  if (publicFile.endsWith('.jsonl')) {
    const raw = await response.text()
    return raw.split(/\\r?\\n/).filter(line => line.trim()).map(line => JSON.parse(line)) as T
  }
  return response.json() as Promise<T>
}

export async function loadPredictionLedger<T>(gameDate: string): Promise<T | null> {
  if (!privateMode) return loadDataset<T>('prediction-ledger', 'prediction-ledger.json')
  const client = supabase
  if (!client) throw new Error('會員資料庫尚未設定')

  const cacheKey = `prediction-ledger:${gameDate}`
  const cached = privateDatasetCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.value as T | null
  if (cached) privateDatasetCache.delete(cacheKey)

  const existing = privateReadsInFlight.get(cacheKey)
  if (existing) return existing as Promise<T | null>

  const requestGeneration = authGeneration
  const request = withPrivateReadSlot(async () => {
    const { data, error } = await withTimeout(Promise.resolve(client.rpc('get_member_prediction_ledger', { p_game_date: gameDate })))
    if (error) throw new Error(error.message || '會員預測紀錄讀取失敗')
    if (requestGeneration === authGeneration) {
      privateDatasetCache.set(cacheKey, { value: data, expiresAt: Date.now() + cacheTtlMs('prediction-ledger') })
    }
    return data as T
  })
  privateReadsInFlight.set(cacheKey, request)
  try {
    return await request
  } finally {
    if (privateReadsInFlight.get(cacheKey) === request) privateReadsInFlight.delete(cacheKey)
  }
}

// 2026-11-24: redeploy the member-facing app after restoring the private prediction ledger.
