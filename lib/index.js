import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { snapshot, saveAnnotations, StorageError } from './storage.js'

export const name = 'dsh-redline-session'
export const inject = ['webServer', 'sessionController', 'sessionPersistence']
export const ROUTES = Object.freeze({
  open: '/api/dsh-redline/open', window: '/api/dsh-redline/window', document: '/api/dsh-redline/document',
  annotations: '/api/dsh-redline/annotations', submit: '/api/dsh-redline/submit', close: '/api/dsh-redline/close',
  group: '/api/dsh-redline/group', health: '/api/dsh-redline/health',
})

const sessions = new Map()
const admitted = new Map()
const admissions = new Map()
const MAX_BODY = 600_000
const SESSION_LIFE = 12 * 60 * 60 * 1000
const LEASE_LIFE = 12_000
const WINDOW_HTML = fileURLToPath(new URL('./review.html', import.meta.url))

function sameOrigin(req) {
  const remote = String(req.socket?.remoteAddress ?? '').toLowerCase()
  if (remote !== '::1' && !/^127\./.test(remote) && !/^::ffff:127\./.test(remote)) return false
  if (req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['sec-fetch-site'] === 'cross-site') return false
  let host
  try { host = new URL(`http://${req.headers.host}`) } catch { return false }
  if (!['localhost', '[::1]'].includes(host.hostname) && !/^127\./.test(host.hostname)) return false
  if (req.headers.origin) {
    try { if (new URL(req.headers.origin).host !== host.host) return false }
    catch { return false }
  }
  return true
}
function respond(res, status, data, contentType = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'" })
  res.end(contentType.startsWith('application/json') ? JSON.stringify(data) : data)
}
async function parseBody(req) {
  if (Number(req.headers['content-length'] || 0) > MAX_BODY) throw new StorageError('Request body exceeds 600 KB', 413)
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new StorageError('Request body exceeds 600 KB', 413)
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new StorageError('Invalid JSON body') }
}
function ticketOf(req, body) {
  const ticket = body?.ticket ?? new URL(req.url, 'http://localhost').searchParams.get('ticket')
  const session = sessions.get(ticket)
  if (!session || Date.now() - session.created > SESSION_LIFE) throw new StorageError('Review window expired; reopen its card', 410)
  session.seen = Date.now()
  return session
}
function writerOf(session) {
  const now = Date.now()
  for (const old of sessions.values()) {
    if (old !== session && old.path === session.path && old.writer && now - old.seen < LEASE_LIFE) return false
  }
  return session.writer
}
function requireWriter(session) {
  if (!writerOf(session)) throw new StorageError('This document is writable in another Redline window', 409)
}
async function sessionKind(sessionId) {
  const statePath = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'bot', 'state.json')
  let state
  try { state = JSON.parse(await readFile(statePath, 'utf8')) } catch { return { kind: 'session' } }
  // A room is addressed by its own id (which is itself session-shaped), by its room
  // Session, or by any member Session: the client hands over whichever it renders.
  const room = Object.values(state.rooms ?? {}).find(row => row.id === sessionId || row.sessionId === sessionId || Object.values(row.sessions ?? {}).includes(sessionId))
  if (room) return {
    kind: 'group',
    roomName: room.name,
    roomId: room.id,
    roomSessionId: room.sessionId ?? room.id,
    members: Object.entries(room.sessions ?? {}).map(([botId, memberSessionId]) => ({ botId, name: state.bots?.[botId]?.name ?? botId, sessionId: memberSessionId })),
  }
  const bot = Object.values(state.bots ?? {}).find(row => row.sessionId === sessionId || row.segments?.some(part => part.sessionId === sessionId))
  if (bot) return { kind: 'bot', botId: bot.id }
  return { kind: 'session' }
}
const groupCache = new Map()
const GROUP_CACHE_MS = 10_000

// A group's own turn carries nothing — its members deliver in their own Sessions.
// A member usually chats for many turns after the one that presented files, so a
// group card looks at the most recent turn that actually presented something.
export function lastPresentedFiles(events) {
  const list = Array.isArray(events) ? events : Array.from(events ?? [])
  for (let at = list.length - 1; at >= 0; at -= 1) {
    const event = list[at]
    if (event?.type !== 'deliverables/presented') continue
    const files = []
    for (const file of event.data?.files ?? []) {
      if (typeof file?.path === 'string' && !files.includes(file.path)) files.push(file.path)
    }
    if (files.length) return files
  }
  return []
}

// The newest turn a Session started; a group card belongs on that turn only, so the
// same members' files do not repeat under every earlier turn of the room.
export function latestTurnOf(events) {
  const list = Array.isArray(events) ? events : Array.from(events ?? [])
  for (let at = list.length - 1; at >= 0; at -= 1) {
    const event = list[at]
    if (event?.type !== 'turn/start') continue
    const turn = event.data?.turn
    if (typeof turn === 'number') return turn
  }
  return undefined
}

// A member Session is often idle: sessionController.resolveAgent() throws "not attached"
// for those, so the durable log is read through the persistence handle instead.
async function storedEvents(ctx, sessionId) {
  const persistence = ctx.sessionPersistence ?? ctx.get('sessionPersistence')
  if (persistence === undefined || typeof persistence?.open !== 'function') return []
  const handle = await persistence.open(sessionId, 'read')
  try {
    const read = await handle.read(0, undefined)
    return read?.events ?? []
  } finally {
    try { await handle.close() } catch {}
  }
}

async function sessionEvents(ctx, sessionId) {
  const live = ctx.get('sessions')?.get(sessionId)
  if (typeof live?.snapshotEvents === 'function') return live.snapshotEvents()
  return storedEvents(ctx, sessionId)
}

function latestGroupRequest(events) {
  const list = Array.isArray(events) ? events : Array.from(events ?? [])
  const latestUserMessage = list.findLast(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && Number.isFinite(event.time))
  if (latestUserMessage) return latestUserMessage
  return list.findLast(event => event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn))
}

export function presentedFilesSince(events, since) {
  const files = new Set()
  if (!Number.isFinite(since)) return []
  for (const event of events) {
    if (event.type !== 'deliverables/presented' || !Number.isFinite(event.time) || event.time < since) continue
    for (const file of event.data?.files ?? []) {
      if (typeof file?.path === 'string') files.add(file.path)
    }
  }
  return [...files]
}

async function groupDeliverables(ctx, sessionId, minTurn, refresh) {
  const cached = groupCache.get(sessionId)
  const coversTurn = minTurn === undefined || cached?.data.kind !== 'group' || cached?.data.latestTurn >= minTurn
  if (!refresh && cached && coversTurn && Date.now() - cached.at < GROUP_CACHE_MS) return cached.data
  const kind = await sessionKind(sessionId)
  const members = []
  let latestTurn
  if (kind.kind === 'group') {
    let roomEvents = []
    try { roomEvents = await sessionEvents(ctx, kind.roomSessionId) } catch {}
    const boundary = latestGroupRequest(roomEvents)
    latestTurn = latestTurnOf(roomEvents)
    if (Number.isFinite(boundary?.time)) {
      for (const member of kind.members) {
        if (kind.roomName === 'lq-create' && member.name !== 'lq') continue
        try {
          const files = presentedFilesSince(await sessionEvents(ctx, member.sessionId), boundary.time)
            .filter(path => kind.roomName !== 'lq-create' || /(?:^|[\\/])(?:01_成稿|02_待发布)[\\/].+\.(?:md|markdown)$/i.test(path))
          if (files.length) members.push({ name: member.name, sessionId: member.sessionId, files })
        } catch {}
      }
    }
  }
  const data = { kind: kind.kind, ...(kind.roomId ? { roomId: kind.roomId } : {}), ...(kind.roomName ? { roomName: kind.roomName } : {}), ...(kind.roomName === 'lq-create' ? { allowOwnFiles: false, allowedAuthors: ['lq'] } : {}), ...(latestTurn === undefined ? {} : { latestTurn }), members }
  groupCache.set(sessionId, { at: Date.now(), data })
  if (groupCache.size > 200) groupCache.delete(groupCache.keys().next().value)
  return data
}

// A group member's Session is usually idle, and resolveAgent() rejects those with
// "not attached". A stored Session is still reviewable, so the durable log decides.
async function storedSession(ctx, sessionId) {
  const persistence = ctx.sessionPersistence ?? ctx.get('sessionPersistence')
  if (persistence === undefined || typeof persistence?.open !== 'function') return false
  try {
    const handle = await persistence.open(sessionId, 'read')
    await handle.close()
    return true
  } catch { return false }
}

async function validateSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) throw new StorageError('Session ID required')
  let resolved
  try { resolved = await ctx.sessionController.resolveAgent(sessionId) } catch { resolved = undefined }
  if (resolved === undefined || resolved?.error) {
    if (await storedSession(ctx, sessionId)) return
    throw new StorageError(resolved?.error?.message ?? 'Session is no longer available', 404)
  }
  if (resolved?.agent?.session?.id !== sessionId) throw new StorageError('The selected session changed', 409)
}
async function dispatch(ctx, action, req, res) {
  if (!sameOrigin(req)) return respond(res, 403, { error: 'Same-origin local request required' })
  const method = ['open', 'submit', 'close'].includes(action) ? 'POST' : 'GET'
  if (action === 'annotations' || action === 'open') {
    if (!['GET', 'POST'].includes(req.method)) return respond(res, 405, { error: 'Method not allowed' })
  } else if (req.method !== method) return respond(res, 405, { error: 'Method not allowed' })
  try {
    const body = req.method === 'POST' ? await parseBody(req) : undefined
    if (action === 'health') return respond(res, 200, { ok: true, plugin: name, windows: sessions.size })
    if (action === 'group') {
      const params = new URL(req.url, 'http://localhost').searchParams
      const sessionId = params.get('sessionId') ?? ''
      if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) return respond(res, 400, { error: 'Session ID required' })
      const minTurn = Number(params.get('minTurn'))
      return respond(res, 200, await groupDeliverables(ctx, sessionId, Number.isSafeInteger(minTurn) && minTurn > 0 ? minTurn : undefined, params.get('refresh') === '1'))
    }
    if (action === 'open' && req.method === 'GET') {
      const session = ticketOf(req)
      const { roomSessionId: _roomSessionId, ...binding } = await sessionKind(session.sessionId)
      return respond(res, 200, { path: session.path, sessionId: session.sessionId, ...binding, writable: writerOf(session) })
    }
    if (action === 'open') {
      const { path, sessionId } = body ?? {}
      await validateSession(ctx, sessionId)
      const doc = await snapshot(path)
      const ticket = randomUUID()
      const now = Date.now()
      for (const [id, old] of sessions) if (now - old.created > SESSION_LIFE) sessions.delete(id)
      for (const old of sessions.values()) if (old.path === doc.path) old.writer = false
      sessions.set(ticket, { ticket, path: doc.path, sessionId, created: now, seen: now, writer: true })
      return respond(res, 200, { ticket, url: `${ROUTES.window}?ticket=${encodeURIComponent(ticket)}` })
    }
    const session = ticketOf(req, body)
    if (action === 'window') return respond(res, 200, await readFile(WINDOW_HTML, 'utf8'), 'text/html; charset=utf-8')
    if (action === 'close') {
      sessions.delete(session.ticket)
      const previous = [...sessions.values()].filter(old => old.path === session.path && Date.now() - old.seen < LEASE_LIFE).at(-1)
      if (previous) previous.writer = true
      return respond(res, 200, { ok: true })
    }
    if (action === 'document') {
      const { path, content, revision } = await snapshot(session.path)
      return respond(res, 200, { path, content, revision })
    }
    if (action === 'annotations') {
      if (req.method === 'POST') {
        requireWriter(session)
        const result = await saveAnnotations(session.path, body.items, body.expectedRevision)
        return respond(res, 200, result)
      }
      const { path, items, revision } = await snapshot(session.path)
      return respond(res, 200, { path, items, revision, writable: writerOf(session) })
    }
    if (action === 'submit') {
      requireWriter(session)
      const { submissionId, text } = body ?? {}
      if (typeof submissionId !== 'string' || !/^redline-session-[a-zA-Z0-9-]{8,80}$/.test(submissionId) || typeof text !== 'string' || !text.startsWith('🔴 redline — review of ') || text.length > 60_000) throw new StorageError('Invalid review submission')
      const { items } = await snapshot(session.path)
      const pending = items.filter(item => item.delivery_status === 'pending' && item.submission_id === submissionId && item.submission_text === text && item.submission_session_id === session.sessionId)
      if (!pending.length) throw new StorageError('Immutable pending submission does not match the pinned session', 409)
      const key = `${session.sessionId}:${submissionId}`
      if (admitted.has(key)) return respond(res, 200, { ok: true, status: 'admitted' })
      if (!admissions.has(key)) {
        const inFlight = (async () => {
          await validateSession(ctx, session.sessionId)
          const receipt = await ctx.sessionController.prompt({ requestId: submissionId, sessionId: session.sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(30_000))
          if (receipt?.accepted !== true) throw new Error(receipt?.error?.message ?? 'Review submission was not accepted')
          admitted.set(key, Date.now())
        })()
        admissions.set(key, inFlight)
        void inFlight.finally(() => admissions.delete(key)).catch(() => {})
      }
      await admissions.get(key)
      return respond(res, 200, { ok: true, status: 'admitted' })
    }
    return respond(res, 404, { error: 'Not found' })
  } catch (error) {
    const status = error instanceof StorageError ? error.status : 500
    respond(res, status, { error: error.message || String(error), code: status === 409 ? 'REVISION_CONFLICT' : 'REDLINE_ERROR', ...(error.currentRevision ? { currentRevision: error.currentRevision } : {}) })
  }
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  const actions = Object.keys(ROUTES)
  ctx.effect(() => {
    const disposers = actions.map(action => ctx.webServer.register({ kind: 'exact', path: ROUTES[action], handler: (req, res) => void dispatch(ctx, action, req, res) }))
    return () => { for (const dispose of disposers) dispose(); sessions.clear(); admitted.clear(); admissions.clear() }
  }, 'redline-session: review routes')
}
