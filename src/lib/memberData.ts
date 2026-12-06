import { supabase } from './supabase'

const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {}
const privateMode = env.VITE_MEMBERSHIP_ENABLED === 'true'
const baseUrl = env.BASE_URL ?? '/'

// Keep member RPC bursts bounded and share an in-flight read for the same dataset.
// This reduces connection-pool pressure without changing dataset contents or release rules.
const MAX_PRIVATE_READS = 3
let activePrivateReads = 0
const privateReadWaiters: Array<() => void> = []
const privateReadsInFlight = new Map<string, Promise<unknown>>()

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

    const existing = privateReadsInFlight.get(key)
    if (existing) return existing as Promise<T | null>

    const request = withPrivateReadSlot(async () => {
      const { data, error } = await client.rpc('get_member_dataset', { p_dataset_key: key })
      if (error) throw new Error(error.message || '會員資料讀取失敗')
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

// 2026-11-24: redeploy the member-facing app after restoring the private prediction ledger.
