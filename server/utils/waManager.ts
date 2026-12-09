// server/utils/waManager.ts
import fs from 'fs'
import path from 'path'
import pino from 'pino'
import QRCode from 'qrcode'
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys'

export type WaConnectionStatus = 'disconnected' | 'connecting' | 'qr' | 'connected'

export interface WaSessionState {
  sessionId: string
  status: WaConnectionStatus
  connected: boolean
  qrDataUrl: string | null
  phone: string | null
  sock: any | null
  updatedAt: string
}

export interface BulkLogItem {
  timestamp: string
  sessionId: string
  senderPhone: string
  targetPhone: string
  status: 'success' | 'failed'
  message: string
  error?: string
}

const globalForWa = globalThis as unknown as {
  __waSessions?: Record<string, WaSessionState>
  __waLocks?: Record<string, boolean>
  __waReconnectTimers?: Record<string, ReturnType<typeof setTimeout>>
}

export const sessions: Record<string, WaSessionState> =
  globalForWa.__waSessions ?? (globalForWa.__waSessions = {})

const initLocks: Record<string, boolean> =
  globalForWa.__waLocks ?? (globalForWa.__waLocks = {})

const reconnectTimers: Record<string, ReturnType<typeof setTimeout>> =
  globalForWa.__waReconnectTimers ?? (globalForWa.__waReconnectTimers = {})

const logger = pino({ level: process.env.WA_LOG_LEVEL || 'warn' })

export function sanitizeSessionId(raw?: string): string {
  const cleaned = (raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '')
  return cleaned || 'default'
}

export function formatPhoneToJid(phone: string): string {
  let digits = phone.replace(/[^0-9]/g, '')
  if (digits.startsWith('0')) {
    digits = '62' + digits.slice(1)
  }
  return `${digits}@s.whatsapp.net`
}

export function extractPhoneFromJid(jid?: string | null): string | null {
  if (!jid) return null
  const num = jid.split(':')[0].replace(/[^0-9]/g, '')
  return num || null
}

export function getSessionSnapshot(sessionIdInput?: string) {
  const sessionId = sanitizeSessionId(sessionIdInput)
  const s = sessions[sessionId]

  if (!s) {
    return {
      sessionId,
      status: 'disconnected' as WaConnectionStatus,
      connected: false,
      qr: null,
      phone: null,
      updatedAt: null
    }
  }

  const hasActiveSock = Boolean(s.sock && s.sock.user)
  const effectiveStatus: WaConnectionStatus =
    s.status === 'connected' && !hasActiveSock ? 'connecting' : s.status
  const isConnected = effectiveStatus === 'connected' && hasActiveSock
  const livePhone = extractPhoneFromJid(s.sock?.user?.id) || s.phone

  return {
    sessionId: s.sessionId,
    status: effectiveStatus,
    connected: isConnected,
    qr: effectiveStatus === 'qr' ? s.qrDataUrl : null,
    phone: livePhone,
    updatedAt: s.updatedAt
  }
}

export function appendReportLog(senderPhone: string, item: BulkLogItem) {
  const safeSender = senderPhone.replace(/[^0-9]/g, '') || 'unknown'
  const dir = path.resolve(process.cwd(), 'wa_reports', safeSender)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const filePath = path.join(dir, 'report_log.json')
  let logs: BulkLogItem[] = []

  if (fs.existsSync(filePath)) {
    try {
      logs = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
      if (!Array.isArray(logs)) logs = []
    } catch {
      logs = []
    }
  }

  logs.unshift(item)
  fs.writeFileSync(filePath, JSON.stringify(logs, null, 2), 'utf-8')
}

export function readReportLogs(senderPhone: string): BulkLogItem[] {
  const safeSender = senderPhone.replace(/[^0-9]/g, '')
  if (!safeSender) return []
  const filePath = path.resolve(process.cwd(), 'wa_reports', safeSender, 'report_log.json')
  if (!fs.existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function startWaSession(sessionIdInput?: string): Promise<WaSessionState> {
  const sessionId = sanitizeSessionId(sessionIdInput)

  if (reconnectTimers[sessionId]) {
    clearTimeout(reconnectTimers[sessionId])
    delete reconnectTimers[sessionId]
  }

  if (initLocks[sessionId] && sessions[sessionId]) {
    return sessions[sessionId]
  }

  initLocks[sessionId] = true

  try {
    const sessionDir = path.resolve(process.cwd(), 'auth_sessions', sessionId)
    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true })
    }

    const current: WaSessionState = sessions[sessionId] || {
      sessionId,
      status: 'connecting',
      connected: false,
      qrDataUrl: null,
      phone: null,
      sock: null,
      updatedAt: new Date().toISOString()
    }

    if (current.sock) {
      try {
        current.sock.ev.removeAllListeners('connection.update')
        current.sock.ev.removeAllListeners('creds.update')
        current.sock.end(undefined)
      } catch {}
      current.sock = null
    }

    current.status = 'connecting'
    current.connected = false
    current.qrDataUrl = null
    current.updatedAt = new Date().toISOString()
    sessions[sessionId] = current

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir)

    let version: [number, number, number] = [2, 3000, 1015901307]
    try {
      const latest = await fetchLatestBaileysVersion()
      if (latest?.version) {
        version = latest.version
      }
    } catch {
      console.warn(`[WA:${sessionId}] Gagal ambil versi terbaru Baileys, pakai fallback version.`)
    }

    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      browser: ['Ubuntu', 'Chrome', '20.04.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    })

    current.sock = sock
    current.updatedAt = new Date().toISOString()

    sock.ev.on('creds.update', async () => {
      await saveCreds()
    })

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update
      const target = sessions[sessionId]
      if (!target) return

      if (qr) {
        target.status = 'qr'
        target.connected = false
        target.qrDataUrl = await QRCode.toDataURL(qr)
        target.updatedAt = new Date().toISOString()
      }

      if (connection === 'open') {
        target.status = 'connected'
        target.connected = Boolean(sock.user)
        target.qrDataUrl = null
        target.phone = extractPhoneFromJid(sock.user?.id) || target.phone
        target.updatedAt = new Date().toISOString()
      }

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode
        const isLoggedOut = statusCode === DisconnectReason.loggedOut
        const isReplaced = statusCode === 440

        console.warn(
          `[WA:${sessionId}] Koneksi tertutup. statusCode=${statusCode}, loggedOut=${isLoggedOut}, replaced=${isReplaced}`
        )

        if (target.sock === sock) {
          target.sock = null
        }
        target.connected = false
        target.qrDataUrl = null
        target.updatedAt = new Date().toISOString()

        if (isLoggedOut) {
          target.status = 'disconnected'
          await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {})
          return
        }

        target.status = 'connecting'
        const delayReconnect = isReplaced ? 10000 : 7000

        reconnectTimers[sessionId] = setTimeout(() => {
          const latest = sessions[sessionId]
          if (latest && !(latest.status === 'connected' && latest.connected && latest.sock)) {
            startWaSession(sessionId).catch(() => {})
          }
        }, delayReconnect)
      }
    })

    return current
  } finally {
    initLocks[sessionId] = false
  }
}

export async function logoutWaSession(sessionIdInput?: string) {
  const sessionId = sanitizeSessionId(sessionIdInput)
  if (reconnectTimers[sessionId]) {
    clearTimeout(reconnectTimers[sessionId])
    delete reconnectTimers[sessionId]
  }

  const s = sessions[sessionId]
  if (s?.sock) {
    try {
      s.sock.ev.removeAllListeners('connection.update')
      s.sock.ev.removeAllListeners('creds.update')
      await s.sock.logout()
    } catch {}
  }

  const sessionDir = path.resolve(process.cwd(), 'auth_sessions', sessionId)
  await fs.promises.rm(sessionDir, { recursive: true, force: true }).catch(() => {})

  sessions[sessionId] = {
    sessionId,
    status: 'disconnected',
    connected: false,
    qrDataUrl: null,
    phone: null,
    sock: null,
    updatedAt: new Date().toISOString()
  }

  return getSessionSnapshot(sessionId)
}