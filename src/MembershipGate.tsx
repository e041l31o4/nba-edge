import type { FormEvent, ReactNode } from 'react'
import { App } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { useCallback, useEffect, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { supabase, supabaseConfigured } from './lib/supabase'
import { getScoreboard, taiwanDate, type Game } from './lib'


type Plan = { id: string; name: string; price_twd: number; duration_days: number; active: boolean; sort_order: number }
type Order = { id: string; user_id: string; plan_name: string; amount_twd: number; duration_days: number; status: string; created_at: string; submitted_at: string | null; transfer_last5: string | null; transfer_note: string | null; expires_at: string | null; profiles?: { email: string } }
type Settings = { bank_name: string; bank_code: string; account_name: string; account_number: string; payment_note: string }

export default function MembershipGate({ children }: { children: ReactNode }) {
  const membershipEnabled = import.meta.env.VITE_MEMBERSHIP_ENABLED === 'true'
  const [session, setSession] = useState<Session | null>(null)
  const [ready, setReady] = useState(false)
  const [maintenanceMode, setMaintenanceMode] = useState(false)
  const [maintenanceMessage, setMaintenanceMessage] = useState('NBA EDGE 正在進行數據維護，完成後將立即開放。')
  const [maintenanceReady, setMaintenanceReady] = useState(false)
  const [memberEmail, setMemberEmail] = useState('')
  const [resetMemberEmail, setResetMemberEmail] = useState('')
  const [adminNewPassword, setAdminNewPassword] = useState('')
  const [profile, setProfile] = useState<{ role: string; email: string } | null>(null)
  const [active, setActive] = useState(false)
  const [plans, setPlans] = useState<Plan[]>([])
  const [orders, setOrders] = useState<Order[]>([])
  const [settings, setSettings] = useState<Settings>({ bank_name: '', bank_code: '', account_name: '', account_number: '', payment_note: '' })
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [authView, setAuthView] = useState<'login'|'signup'|'forgot'|'reset'>('login')
  const [newPassword, setNewPassword] = useState('')
  const [last5, setLast5] = useState<Record<string,string>>({})
  const [note, setNote] = useState<Record<string,string>>({})
  const [planName, setPlanName] = useState('月費會員（送一個月）')
  const [planPrice, setPlanPrice] = useState('2000')
  const [planDays, setPlanDays] = useState('60')
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null)
  const [editPlanName, setEditPlanName] = useState('')
  const [editPlanPrice, setEditPlanPrice] = useState('')
  const [editPlanDays, setEditPlanDays] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [publicGames, setPublicGames] = useState<Game[]>([])
  const [publicGameIds, setPublicGameIds] = useState<string[]>([])
  const [publicDate, setPublicDate] = useState(taiwanDate())
  const dateOffset = (offset: number) => { const d = new Date(publicDate.slice(0,4)+'-'+publicDate.slice(4,6)+'-'+publicDate.slice(6,8)+'T12:00:00+08:00'); d.setDate(d.getDate()+offset); return taiwanDate(d) }
  const formatPublicDate = (d: string) => d.slice(0,4)+'-'+d.slice(4,6)+'-'+d.slice(6,8)

  useEffect(() => {
    const client = supabase
    if (!client) { setMaintenanceReady(true); return }
    let alive = true
    const loadSiteSettings = async () => {
      const { data, error: settingsError } = await client.from('site_settings').select('maintenance_mode,maintenance_message').eq('id', true).maybeSingle()
      if (!alive) return
      if (settingsError) {
        console.warn('NBA EDGE maintenance status unavailable:', settingsError)
        setMaintenanceMode(false)
        setMaintenanceReady(true)
        return
      }
      setMaintenanceMode(Boolean(data?.maintenance_mode))
      setMaintenanceMessage(data?.maintenance_message || 'NBA EDGE 正在進行數據維護，完成後將立即開放。')
      setMaintenanceReady(true)
    }
    void loadSiteSettings()
    // Maintenance status is administrative metadata, not a live scoreboard feed.
    // A 60-second refresh avoids constant background reads on every member device.
    const timer = window.setInterval(() => { void loadSiteSettings() }, 60000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [])

  const refresh = useCallback(async (current: Session | null) => {
    if (!supabase || !current) {
      setProfile(null); setActive(false); setPlans([]); setOrders([]); setReady(true)
      return
    }

    // First resolve only identity + entitlement. Active members never need the
    // plan catalogue, payment settings, or order history to enter the NBA board.
    const [{ data: p, error: pe }, { data: membership, error: me }] = await Promise.all([
      supabase.from('profiles').select('role,email').eq('id', current.user.id).single(),
      supabase.rpc('has_active_membership')
    ])
    if (pe || me) throw pe || me

    const isAdmin = p?.role === 'admin'
    const isActive = Boolean(membership) || isAdmin
    setProfile(p)
    setActive(isActive)

    // Admins need the review queue; inactive users need only their own recent
    // applications. Keep the payload narrow and bounded instead of select('*').
    if (!isActive || isAdmin) {
      const planQuery = supabase.from('membership_plans')
        .select('id,name,price_twd,duration_days,active,sort_order')
        .order('sort_order')
      const orderQuery = supabase.from('membership_orders')
        .select('id,user_id,plan_name,amount_twd,duration_days,status,created_at,submitted_at,transfer_last5,transfer_note,expires_at')
        .order('created_at', { ascending: false })
      const scopedOrderQuery = isAdmin
        ? orderQuery.limit(100)
        : orderQuery.eq('user_id', current.user.id).limit(20)
      const [{ data: pl, error: ple }, { data: ord, error: oe }, { data: s, error: se }] = await Promise.all([
        planQuery,
        scopedOrderQuery,
        supabase.from('membership_payment_settings')
          .select('bank_name,bank_code,account_name,account_number,payment_note')
          .eq('id', true).single()
      ])
      if (ple || oe || se) throw ple || oe || se

      let enrichedOrders = ord || []
      if (isAdmin && ord?.length) {
        const userIds = [...new Set(ord.map(order => order.user_id))]
        const { data: owners, error: ownersError } = await supabase.from('profiles').select('id,email').in('id', userIds)
        if (ownersError) throw ownersError
        const emailById = new Map((owners || []).map(owner => [owner.id, owner.email]))
        enrichedOrders = ord.map(order => ({ ...order, profiles: { email: emailById.get(order.user_id) || '未知帳號' } }))
      }

      setPlans(isAdmin ? (pl || []) : (pl || []).filter(plan => plan.active))
      setOrders(enrichedOrders)
      if (s) setSettings({
        bank_name:s.bank_name, bank_code:s.bank_code, account_name:s.account_name,
        account_number:s.account_number, payment_note:s.payment_note
      })
    } else {
      setPlans([])
      setOrders([])
    }
    setReady(true)
  }, [])

  useEffect(() => {
    const client = supabase
    if (!client || !Capacitor.isNativePlatform()) return
    let alive = true
    let handledUrl = ''
    let appUrlListener: { remove: () => Promise<void> } | undefined

    const handleAuthCallback = async (url: string) => {
      if (!alive || !url || url === handledUrl) return
      let callbackUrl: URL
      try {
        callbackUrl = new URL(url)
      } catch {
        return
      }

      // Only accept the app's registered Supabase callback deep link.
      // Ignore unrelated URLs delivered by the operating system.
      if (
        callbackUrl.protocol !== 'com.wangjin.nbaedge:' ||
        callbackUrl.hostname !== 'auth' ||
        callbackUrl.pathname !== '/callback'
      ) return

      handledUrl = url
      try {
        const hashParams = new URLSearchParams(
          callbackUrl.hash.startsWith('#') ? callbackUrl.hash.slice(1) : callbackUrl.hash
        )
        const callbackType =
          callbackUrl.searchParams.get('type') ||
          hashParams.get('type') ||
          callbackUrl.searchParams.get('flow') ||
          hashParams.get('flow')
        const isPasswordRecovery = callbackType === 'recovery'

        const callbackError =
          callbackUrl.searchParams.get('error_description') ||
          hashParams.get('error_description') ||
          callbackUrl.searchParams.get('error') ||
          hashParams.get('error')

        if (callbackError) {
          const errorCode = callbackUrl.searchParams.get('error_code') || hashParams.get('error_code')
          throw new Error(errorCode ? callbackError + ' (' + errorCode + ')' : callbackError)
        }

        const code = callbackUrl.searchParams.get('code')
        if (code) {
          const { error: exchangeError } = await client.auth.exchangeCodeForSession(code)
          if (exchangeError) throw exchangeError
          if (isPasswordRecovery) setAuthView('reset')
          return
        }

        const access_token = hashParams.get('access_token')
        const refresh_token = hashParams.get('refresh_token')
        if (access_token && refresh_token) {
          const { error: sessionError } = await client.auth.setSession({ access_token, refresh_token })
          if (sessionError) throw sessionError
          if (isPasswordRecovery) setAuthView('reset')
          return
        }

        throw new Error('驗證連結未包含登入憑證，請重新寄送驗證信或重設密碼連結。')
      } catch (callbackError) {
        console.error('NBA EDGE authentication callback failed:', callbackError)
        if (!alive) return
        const message = callbackError instanceof Error ? callbackError.message : '登入驗證回跳失敗'
        setError(message.slice(0, 300))
      }
    }

    void App.addListener('appUrlOpen', ({ url }) => handleAuthCallback(url)).then(listener => {
      if (alive) appUrlListener = listener
      else void listener.remove()
    })
    void App.getLaunchUrl().then(launch => {
      if (launch?.url) return handleAuthCallback(launch.url)
    }).catch(launchError => {
      console.warn('NBA EDGE launch URL unavailable:', launchError)
    })

    return () => {
      alive = false
      void appUrlListener?.remove()
    }
  }, [])

  useEffect(() => {
    if (!supabase) { setReady(true); return }
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      void refresh(data.session).catch(e => { setError(e.message || '會員資料讀取失敗'); setReady(true) })
    })
    const { data: listener } = supabase.auth.onAuthStateChange((event, next) => {
      // getSession() above already handles the initial session. Ignoring the
      // duplicate INITIAL_SESSION event prevents two simultaneous gate refreshes.
      if (event === 'INITIAL_SESSION') return
      if (event === 'PASSWORD_RECOVERY') setAuthView('reset')
      setSession(next)
      setReady(false)
      window.setTimeout(() => { void refresh(next).catch(e => { setError(e.message || '會員資料讀取失敗'); setReady(true) }) }, 0)
    })
    return () => listener.subscription.unsubscribe()
  }, [refresh])

  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError(''); setMessage('')
    try { await fn() } catch (e) { setError(e instanceof Error ? e.message : '操作失敗') } finally { setBusy(false) }
  }
  const authSubmit = (e: FormEvent) => {
    e.preventDefault()
    void act(async () => {
      if (!supabase) return
      if (authView === 'signup') {
        const { error: e1 } = await supabase.auth.signUp({ email: email.trim(), password, options: { emailRedirectTo: Capacitor.isNativePlatform() ? 'com.wangjin.nbaedge://auth/callback' : window.location.origin + window.location.pathname } })
        if (e1) throw e1
        setMessage('註冊申請已送出。若已開啟 Email 驗證，請先到信箱完成驗證，再回來登入。')
      } else {
        const { error: e1 } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
        if (e1) throw e1
      }
    })
  }
  const requestPasswordReset = () => void act(async () => {
    if (!supabase) return
    const target = email.trim()
    if (!target) throw new Error('請先輸入註冊 Email。')
    const { error: resetError } = await supabase.auth.resetPasswordForEmail(target, {
      // Preserve the recovery intent across the native deep link. Capacitor
      // handles the callback outside Supabase's browser URL detector, so the
      // PASSWORD_RECOVERY auth event is not guaranteed to fire automatically.
      redirectTo: Capacitor.isNativePlatform()
        ? 'com.wangjin.nbaedge://auth/callback?type=recovery'
        : window.location.origin + window.location.pathname,
    })
    if (resetError) throw resetError
    setMessage('重設密碼連結已寄出，請至 Email 收件匣（包含垃圾郵件）查看。')
  })
  const saveNewPassword = () => void act(async () => {
    if (!supabase) return
    if (newPassword.length < 8) throw new Error('新密碼至少需要 8 個字元。')
    const { error: updateError } = await supabase.auth.updateUser({ password: newPassword })
    if (updateError) throw updateError
    setNewPassword('')
    setPassword('')
    setAuthView('login')
    setMessage('密碼已更新成功，請使用新密碼登入。')
    await supabase.auth.signOut()
  })
  const signOut = () => void act(async () => { await supabase?.auth.signOut(); setSession(null); setProfile(null); setActive(false) })
  const reload = () => void act(async () => { if (session) await refresh(session) })
  const createOrder = (planId: string) => void act(async () => {
    const { error: e1 } = await supabase!.rpc('create_manual_membership_order', { p_plan_id: planId })
    if (e1) throw e1
    await refresh(session)
    setMessage('申請已建立，請依下方匯款資訊轉帳，再填寫帳號末五碼通知管理員。')
  })
  const submitTransfer = (orderId: string) => void act(async () => {
    const { error: e1 } = await supabase!.rpc('submit_manual_transfer', { p_order_id: orderId, p_transfer_last5: last5[orderId] || '', p_transfer_note: note[orderId] || '' })
    if (e1) throw e1
    await refresh(session)
    setMessage('匯款資料已送出，待管理員核對入帳。')
  })
  const approve = (orderId: string) => void act(async () => {
    const { error: e1 } = await supabase!.rpc('admin_approve_manual_order', { p_order_id: orderId })
    if (e1) throw e1
    await refresh(session)
    setMessage('已確認收款並開通會員。')
  })
  const toggleMaintenance = (enabled: boolean) => void act(async () => {
    const { error: e1 } = await supabase!.rpc('admin_set_maintenance_mode', { p_enabled: enabled, p_message: 'NBA EDGE 正在進行數據維護，完成後將立即開放。' })
    if (e1) throw e1
    setMaintenanceMode(enabled)
    setMessage(enabled ? '已切換為全站維修中；會員與訪客將看不到分析內容，管理員仍可繼續調整。' : '全站已重新開放，會員可正常查看內容。')
  })
  const resetMemberPassword = () => void act(async () => {
    if (!supabase) throw new Error('Supabase 尚未設定。')
    const target = resetMemberEmail.trim().toLowerCase()
    if (!target) throw new Error('請輸入會員註冊 Email。')
    if (adminNewPassword.length < 8) throw new Error('新密碼至少需要 8 個字元。')
    const { data, error: resetError } = await supabase.functions.invoke('admin-reset-member-password', {
      body: { email: target, newPassword: adminNewPassword },
    })
    if (resetError) throw resetError
    if (data?.error) throw new Error(data.error)
    setAdminNewPassword('')
    setMessage('已直接更新 ' + target + ' 的登入密碼；沒有寄送認證信，會員資格及歷史紀錄均保留。')
  })
  const expireMembership = () => void act(async () => {
    const target = memberEmail.trim().toLowerCase()
    if (!target) throw new Error('請先輸入會員 Email。')
    const { data, error: e1 } = await supabase!.rpc('admin_expire_membership', { p_email: target })
    if (e1) throw e1
    await refresh(session)
    setMemberEmail('')
    setMessage(`已關閉 ${target} 的會員資格，停用 ${Number(data) || 0} 筆有效訂單；帳號及歷史紀錄均保留。`)
  })
  const saveSettings = () => void act(async () => {
    const { error: e1 } = await supabase!.from('membership_payment_settings').upsert({ id:true, ...settings, updated_at:new Date().toISOString() })
    if (e1) throw e1
    setMessage('匯款資訊已更新。')
  })
  const startEditPlan = (plan: Plan) => {
    setEditingPlanId(plan.id)
    setEditPlanName(plan.name)
    setEditPlanPrice(String(plan.price_twd))
    setEditPlanDays(String(plan.duration_days))
  }
  const savePlan = () => void act(async () => {
    if (!editingPlanId) return
    const name = editPlanName.trim()
    const price = Number(editPlanPrice)
    const days = Number(editPlanDays)
    if (!name || !Number.isInteger(price) || price < 0 || !Number.isInteger(days) || days < 1) throw new Error('請確認方案名稱、價格及有效天數。')
    const { error: e1 } = await supabase!.from('membership_plans').update({ name, price_twd: price, duration_days: days, updated_at: new Date().toISOString() }).eq('id', editingPlanId)
    if (e1) throw e1
    setEditingPlanId(null)
    await refresh(session)
    setMessage('會員方案已修改。')
  })
  const deletePlan = (plan: Plan) => {
    if (!window.confirm('確定刪除「' + plan.name + '」方案嗎？既有訂單紀錄會保留。')) return
    void act(async () => {
      const { error: e1 } = await supabase!.from('membership_plans').delete().eq('id', plan.id)
      if (e1) throw e1
      await refresh(session)
      setMessage('會員方案已刪除。')
    })
  }
  const addPlan = (e: FormEvent) => {
    e.preventDefault()
    void act(async () => {
      const { error: e1 } = await supabase!.from('membership_plans').insert({ name:planName.trim(), price_twd:Number(planPrice), duration_days:Number(planDays), active:true, sort_order:plans.length })
      if (e1) throw e1
      setPlanName(''); setPlanPrice(''); setPlanDays('')
      await refresh(session)
      setMessage('會員方案已新增。')
    })
  }
  useEffect(() => {
    let alive = true
    if (profile?.role !== 'admin' || !supabase) {
      setPublicGames([])
      setPublicGameIds([])
      return () => { alive = false }
    }
    setPublicGames([])
    setPublicGameIds([])
    void Promise.all([
      getScoreboard(publicDate),
      supabase.from('public_game_access_by_date').select('game_ids').eq('game_date', formatPublicDate(publicDate)).maybeSingle()
    ]).then(([gamesResult, accessResult]) => {
      if (!alive) return
      setPublicGames(gamesResult)
      if (accessResult.error) throw accessResult.error
      setPublicGameIds(Array.isArray(accessResult.data?.game_ids) ? accessResult.data.game_ids : [])
    }).catch(e => { if (alive) { setPublicGames([]); setError(e instanceof Error ? e.message : '讀取賽事失敗') } })
    return () => { alive = false }
  }, [publicDate, profile?.role])
  const togglePublicGame = (gameId: string) => {
    setPublicGameIds(current => current.includes(gameId) ? current.filter(id => id !== gameId) : current.length < 2 ? [...current, gameId] : current)
  }
  const savePublicGames = () => void act(async () => {
    if (publicGameIds.length !== 2) throw new Error('請剛好選擇兩場公開賽事。')
    const { error: e1 } = await supabase!.from('public_game_access_by_date').upsert({ game_date: formatPublicDate(publicDate), game_ids: publicGameIds, updated_at: new Date().toISOString(), updated_by: session?.user.id })
    if (e1) throw e1
    setMessage(formatPublicDate(publicDate)+' 免費公開賽事已更新。')
  })
  const statusText = (s: string) => ({ pending:'待付款／待審核', paid:'已開通', failed:'未通過', refunded:'已退款', expired:'已到期' }[s] || s)
  const hasPendingOrder = orders.some(order => order.status === 'pending')
  if (!membershipEnabled && !maintenanceMode) return <>{children}</>
  if (!supabaseConfigured || !supabase) return <div className="member-shell"><div className="member-card"><b>NBA EDGE 會員系統尚未設定</b><p>目前尚未設定 Supabase 連線環境變數，會員登入暫不可用。</p></div></div>
  if (!maintenanceReady) return <div className="member-shell"><div className="member-card">正在確認網站狀態…</div></div>
  if (!ready) return <div className="member-shell"><div className="member-card">正在確認會員資格…</div></div>
  if (maintenanceMode && profile?.role !== 'admin') return <div className="member-shell"><div className="member-card member-auth"><div className="member-brand">NBA <b>EDGE</b></div><span className="member-kicker">SYSTEM MAINTENANCE</span><h1>全站維修中</h1><p>{maintenanceMessage}</p><p>目前暫停會員與訪客瀏覽，管理員完成數據調整並重新開放後即可繼續使用。</p></div></div>
  if (!session || authView === 'reset' || authView === 'forgot') return <><>{children}</><div className="member-shell"><div className="member-card member-auth"><div className="member-brand">NBA <b>EDGE</b></div><span className="member-kicker">MEMBER ACCESS</span><h1>{authView === 'signup' ? '建立會員帳號' : authView === 'forgot' ? '忘記密碼' : authView === 'reset' ? '設定新密碼' : '會員登入'}</h1><p>{authView === 'forgot' ? '輸入註冊時使用的 Email，我們會寄送安全的密碼重設連結。' : authView === 'reset' ? '請設定至少 8 個字元的新密碼。' : '註冊後選擇方案，完成匯款並由管理員確認，即可使用完整分析功能。'}</p>{authView === 'forgot' ? <form onSubmit={e=>{e.preventDefault();requestPasswordReset()}}><label>註冊 Email<input type="email" autoComplete="email" required value={email} onChange={e=>setEmail(e.target.value)}/></label><button className="member-primary" disabled={busy}>{busy?'寄送中…':'寄送重設連結'}</button></form> : authView === 'reset' ? <form onSubmit={e=>{e.preventDefault();saveNewPassword()}}><label>新密碼<input type="password" minLength={8} autoComplete="new-password" required value={newPassword} onChange={e=>setNewPassword(e.target.value)}/></label><button className="member-primary" disabled={busy}>{busy?'更新中…':'更新密碼'}</button></form> : <form onSubmit={authSubmit}><label>Email<input type="email" autoComplete="email" required value={email} onChange={e=>setEmail(e.target.value)}/></label><label>密碼<input type="password" minLength={8} autoComplete={authView==='login'?'current-password':'new-password'} required value={password} onChange={e=>setPassword(e.target.value)}/></label><button className="member-primary" disabled={busy}>{busy?'處理中…':authView==='login'?'登入':'註冊帳號'}</button></form>}{authView === 'login' && <button className="member-link" onClick={()=>{setAuthView('forgot');setError('');setMessage('')}}>忘記密碼？</button>}{authView === 'forgot' || authView === 'reset' ? <button className="member-link" onClick={()=>{setAuthView('login');setError('');setMessage('')}}>返回會員登入</button> : <button className="member-link" onClick={()=>{setAuthView(authView==='login'?'signup':'login');setError('');setMessage('')}}>{authView==='login'?'還沒有帳號？立即註冊':'已有帳號？返回登入'}</button>}{message&&<p className="member-message">{message}</p>}{error&&<p className="member-error">{error}</p>}</div></div></>
  if (!profile) return <div className="member-shell"><div className="member-card"><b>會員資料尚未建立</b><p>{error || '請確認資料庫 migration 已套用，並重新登入。'}</p><button onClick={reload}>重新讀取</button><button onClick={signOut}>登出</button></div></div>
  if (profile.role === 'admin') return <><>{children}</><div className="member-shell"><div className="member-dashboard"><header><div className="member-brand">NBA <b>EDGE</b><span>管理後台</span></div><button onClick={signOut}>登出</button></header><h1>會員管理</h1><p>管理員帳號永久免費。請以銀行實際入帳為準，核對後再開通。</p>{message&&<p className="member-message">{message}</p>}{error&&<p className="member-error">{error}</p>}<section className="member-panel"><h2>全站維修控制</h2><p>開啟後，所有會員與訪客都會暫時看不到賽事、預測與數據；管理員仍可登入並調整資料。完成後按「一鍵重新開放」即可恢復。</p><div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:12,flexWrap:'wrap'}}><b style={{color:maintenanceMode?'#c65d4d':'#25845d'}}>{maintenanceMode?'目前狀態：全站維修中':'目前狀態：正常開放'}</b><button className="member-primary" style={{background:maintenanceMode?'#25845d':'#c65d4d'}} onClick={()=>toggleMaintenance(!maintenanceMode)} disabled={busy}>{maintenanceMode?'一鍵重新開放':'一鍵全站維修中'}</button></div></section><section className="member-panel"><h2>管理員直接重設會員密碼</h2><p>輸入會員註冊 Email 與新密碼，即可直接更新登入密碼；不寄送認證信、不刪除帳號，也不影響會員資格、訂單及預測紀錄。</p><div className="member-fields"><label>會員 Email<input type="email" value={resetMemberEmail} onChange={e=>setResetMemberEmail(e.target.value)} placeholder="member@example.com" autoComplete="off"/></label><label>設定新密碼<input type="password" minLength={8} value={adminNewPassword} onChange={e=>setAdminNewPassword(e.target.value)} placeholder="至少 8 個字元" autoComplete="new-password"/></label><button type="button" className="member-primary" onClick={()=>{if(window.confirm('確定直接變更 '+resetMemberEmail.trim()+' 的登入密碼？會員原密碼將立即失效。')) resetMemberPassword()}} disabled={busy || !resetMemberEmail.trim() || adminNewPassword.length<8}>直接更新會員密碼</button></div></section><section className="member-panel"><h2>手動關閉會員資格</h2><p>輸入會員註冊 Email 即可立即停用其有效付費資格；不會刪除帳號，也不會刪除歷史訂單。</p><div className="member-fields"><label>會員 Email<input type="email" value={memberEmail} onChange={e=>setMemberEmail(e.target.value)} placeholder="member@example.com"/></label><button type="button" className="member-primary" onClick={()=>{if(window.confirm('確定關閉 '+memberEmail.trim()+' 的會員資格？此操作會保留帳號及歷史訂單。')) expireMembership()}} disabled={busy || !memberEmail.trim()}>確認關閉會員資格</button></div></section><section className="member-panel"><h2>收款帳戶設定</h2><div className="member-fields">{([['bank_name','銀行名稱'],['bank_code','銀行代碼'],['account_name','戶名'],['account_number','銀行帳號'],['payment_note','匯款備註']] as const).map(([k,label])=><label key={k}>{label}<input value={settings[k]} onChange={e=>setSettings(s=>({...s,[k]:e.target.value}))}/></label>)}</div><button className="member-primary" onClick={saveSettings} disabled={busy}>儲存匯款資訊</button></section><section className="member-panel"><h2>免費公開賽事設定</h2><p>未註冊及未開通會員只能看到所選日期的兩場。今天與明天分開儲存，互不影響。</p><div style={{display:'flex',gap:8,margin:'12px 0'}}><button type="button" className={publicDate===taiwanDate()?'member-primary':''} onClick={()=>setPublicDate(taiwanDate())}>今天</button><button type="button" className={publicDate===dateOffset(1)?'member-primary':''} onClick={()=>setPublicDate(dateOffset(1))}>明天</button></div><b>{formatPublicDate(publicDate)}</b><div className="member-orders">{publicGames.map(g=><label className="member-order" key={g.id} style={{display:'flex',alignItems:'center',gap:14,cursor:'pointer'}}><input type="checkbox" checked={publicGameIds.includes(g.id)} disabled={!publicGameIds.includes(g.id)&&publicGameIds.length>=2} onChange={()=>togglePublicGame(g.id)}/><div style={{display:'flex',alignItems:'center',gap:14,flex:1,minWidth:0}}><div style={{display:'flex',alignItems:'center',gap:8,flex:1,minWidth:0}}>{g.away.logo?<img src={g.away.logo} alt={g.away.displayName} style={{width:38,height:38,objectFit:'contain'}}/>:<b>{g.away.abbreviation}</b>}<span style={{minWidth:0}}><b>{g.away.displayName}</b><small>客隊</small></span></div><b style={{opacity:.6,fontSize:12}}>VS</b><div style={{display:'flex',alignItems:'center',gap:8,flex:1,minWidth:0}}>{g.home.logo?<img src={g.home.logo} alt={g.home.displayName} style={{width:38,height:38,objectFit:'contain'}}/>:<b>{g.home.abbreviation}</b>}<span style={{minWidth:0}}><b>{g.home.displayName}</b><small>主隊</small></span></div></div><small style={{whiteSpace:'nowrap'}}>{g.detail || g.status}</small></label>)}</div><small>已選 {publicGameIds.length}/2 場</small><button className="member-primary" onClick={savePublicGames} disabled={busy || publicGameIds.length!==2}>儲存兩場公開賽事</button></section><section className="member-panel"><h2>新增會員方案</h2><form className="member-fields" onSubmit={addPlan}><label>方案名稱<input required value={planName} onChange={e=>setPlanName(e.target.value)} placeholder="例如：月費會員"/></label><label>價格（NT$）<input type="number" min="0" required value={planPrice} onChange={e=>setPlanPrice(e.target.value)}/></label><label>有效天數<input type="number" min="1" required value={planDays} onChange={e=>setPlanDays(e.target.value)}/></label><button className="member-primary" disabled={busy}>新增方案</button></form><div className="member-orders">{plans.map(p=><div className="member-order" key={p.id}>{editingPlanId===p.id?<div className="member-fields"><label>方案名稱<input value={editPlanName} onChange={e=>setEditPlanName(e.target.value)}/></label><label>價格（NT$）<input type="number" min="0" value={editPlanPrice} onChange={e=>setEditPlanPrice(e.target.value)}/></label><label>有效天數<input type="number" min="1" value={editPlanDays} onChange={e=>setEditPlanDays(e.target.value)}/></label><div style={{display:"flex",gap:8}}><button type="button" className="member-primary" onClick={savePlan} disabled={busy}>儲存修改</button><button type="button" onClick={()=>setEditingPlanId(null)}>取消</button></div></div>:<><div><b>{p.name}</b><span>NT$ {p.price_twd.toLocaleString()}／{p.duration_days} 天 · {p.active?"開放中":"已停用"}</span></div><div style={{display:"flex",gap:8,marginTop:10}}><button type="button" onClick={()=>startEditPlan(p)}>修改方案</button><button type="button" onClick={()=>deletePlan(p)} disabled={busy}>刪除方案</button></div></>}</div>)}</div></section><section className="member-panel"><h2>會員申請與收款審核</h2>{orders.length===0?<p>目前沒有訂單。</p>:orders.map(o=><div className="member-order" key={o.id}><div><b>{o.plan_name}</b><span>NT$ {o.amount_twd.toLocaleString()} · {o.duration_days} 天</span><small>帳號 {o.profiles?.email || o.user_id.slice(0,8)+'…'} · 申請 {new Date(o.created_at).toLocaleString('zh-TW')}</small><small>匯款末五碼：{o.transfer_last5||'尚未填寫'} {o.transfer_note||''}</small><small>狀態：{statusText(o.status)} {o.expires_at?'· 到期 '+new Date(o.expires_at).toLocaleDateString('zh-TW'):''}</small></div>{o.status==='pending'&&o.submitted_at&&o.transfer_last5?<button className="member-primary" onClick={()=>approve(o.id)} disabled={busy}>確認收款並開通</button>:o.status==='pending'?<small>等待會員提交匯款末五碼</small>:null}</div>)}</section></div></div></>
  if (active) return <><div className="member-strip"><span>會員有效 · {profile.email}</span><button onClick={signOut}>登出</button></div>{children}</>
  return <><>{children}</><div className="member-shell"><div className="member-dashboard"><header><div className="member-brand">NBA <b>EDGE</b><span>會員中心</span></div><button onClick={signOut}>登出</button></header><h1>選擇會員方案</h1><p>完成匯款並由管理員確認後，系統會自動開通指定天數。</p>{message&&<p className="member-message">{message}</p>}{error&&<p className="member-error">{error}</p>}<div className="member-plan-grid">{plans.map(p=><article className="member-plan" key={p.id}><h2>{p.name}</h2><strong>NT$ {p.price_twd.toLocaleString()}</strong><span>有效 {p.duration_days} 天</span><button className="member-primary" onClick={()=>createOrder(p.id)} disabled={busy || hasPendingOrder}>{hasPendingOrder ? "已有待處理申請" : "申請此方案"}</button></article>)}</div>{plans.length===0&&<p>目前尚無開放方案，請稍後再查看。</p>}<section className="member-panel"><h2>匯款資訊</h2><p>請先建立方案申請，再依管理員提供的帳戶資訊匯款。</p><div className="member-bank"><p>銀行：{settings.bank_name||'尚未設定'}（{settings.bank_code}）</p><p>戶名：{settings.account_name||'尚未設定'}</p><p>帳號：{settings.account_number||'尚未設定'}</p><p>{settings.payment_note}</p></div><h2>我的申請紀錄</h2>{hasPendingOrder&&<p className="member-message">你已有一筆待處理申請，請完成匯款通知並等待管理員核帳後，再申請其他方案。</p>}{orders.map(o=><div className="member-order" key={o.id}><div><b>{o.plan_name} · NT$ {o.amount_twd.toLocaleString()}</b><span>{statusText(o.status)}{o.expires_at?' · 到期 '+new Date(o.expires_at).toLocaleDateString('zh-TW'):''}</span></div>{o.status==='pending'&&<div className="member-transfer"><label>匯款帳號末五碼<input inputMode="numeric" maxLength={5} value={last5[o.id]||o.transfer_last5||''} onChange={e=>setLast5(s=>({...s,[o.id]:e.target.value.replace(/\D/g,'').slice(0,5)}))}/></label><label>備註（選填）<input value={note[o.id]||o.transfer_note||''} onChange={e=>setNote(s=>({...s,[o.id]:e.target.value}))}/></label><button className="member-primary" onClick={()=>submitTransfer(o.id)} disabled={busy}>送出匯款通知</button></div>}</div>)}</section></div></div></>
}
