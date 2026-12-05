import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { snapshot, saveAnnotations, StorageError } from '../lib/storage.js'
import { apply, ROUTES } from '../lib/index.js'

async function fixture(work) {
  const dir = await mkdtemp(join(tmpdir(), 'redline-dsh-'))
  try {
    const path = join(dir, 'document.md')
    await writeFile(path, '# 文档\n\n第一段可批注。\n')
    return await work(path)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

function host(sessions = {}, { stored = {}, idle = [] } = {}) {
  const routes = new Map()
  const prompts = []
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
    effect(fn) { fn() },
    get(name) {
      if (name === 'sessions') return { get: id => id in sessions && !idle.includes(id) ? { snapshotEvents: () => sessions[id] } : undefined }
      if (name !== 'sessionPersistence') return undefined
      return {
        async open(id) {
          if (!(id in stored)) throw new Error(`session "${id}" not found`)
          return { async read() { return { events: stored[id] } }, async close() {} }
        },
      }
    },
    sessionController: {
      async resolveAgent(id) {
        // A real idle Session is not attached: the controller rejects instead of returning an agent.
        if (idle.includes(id)) throw new Error(`session "${id}" not found (not attached)`)
        return { agent: { session: { id, snapshotEvents: () => sessions[id] ?? [] } } }
      },
      async prompt(request) { prompts.push(request); return { accepted: true } },
    },
  }
  apply(ctx)
  async function call(path, method = 'GET', value, origin = 'http://127.0.0.1:62873') {
    const parsed = new URL(path, origin)
    const body = value === undefined ? '' : JSON.stringify(value)
    const req = Readable.from(body ? [Buffer.from(body)] : [])
    req.url = parsed.pathname + parsed.search
    req.method = method
    req.socket = { remoteAddress: '127.0.0.1' }
    req.headers = { host: parsed.host, origin, ...(body ? { 'content-length': String(Buffer.byteLength(body)) } : {}) }
    return new Promise((resolve, reject) => {
      const res = {
        writeHead(status, headers) { this.status = status; this.headers = headers },
        end(content) {
          try { resolve({ status: this.status, headers: this.headers, body: this.headers['content-type'].startsWith('application/json') ? JSON.parse(content) : content }) }
          catch (error) { reject(error) }
        },
      }
      routes.get(parsed.pathname)(req, res)
    })
  }
  return { call, prompts }
}

test('sidecar persists annotation array, checks revision, preserves document', async () => fixture(async path => {
  const initial = await snapshot(path)
  assert.deepEqual(initial.items, [])
  const items = [{ id: 'note-1', kind: 'question', status: 'open', block: 1, quote: '第一段', note: '解释一下' }]
  const saved = await saveAnnotations(path, items, initial.revision)
  assert.equal(saved.ok, true)
  assert.deepEqual(JSON.parse(await readFile(path + '.redline.json', 'utf8')), items)
  assert.equal((await snapshot(path)).revision, saved.revision)
  assert.equal((await readFile(path, 'utf8')), '# 文档\n\n第一段可批注。\n')
  await assert.rejects(() => saveAnnotations(path, [], initial.revision), error => error instanceof StorageError && error.status === 409)
}))

test('review window pins the original session across focus changes and deduplicates submission', async () => fixture(async path => {
  const { call, prompts } = host()
  const first = await call(ROUTES.open, 'POST', { path, sessionId: 'bot-session-1' })
  assert.equal(first.status, 200)
  const ticket = first.body.ticket
  const binding = await call(`${ROUTES.open}?ticket=${ticket}`)
  assert.equal(binding.body.sessionId, 'bot-session-1')
  const page = await call(`${ROUTES.window}?ticket=${ticket}`)
  assert.equal(page.status, 200)
  assert.match(page.body, /Redline/)
  const doc = await call(`${ROUTES.document}?ticket=${ticket}`)
  const items = [{ id: 'n1', kind: 'comment', status: 'open', block: 1, quote: '第一段', note: '修正', delivery_status: 'pending', submission_id: 'redline-session-12345678', submission_session_id: 'bot-session-1', submission_text: `🔴 redline — review of ${path} (1 notes):\n1. [comment] selection: "第一段"\n   → 修正` }]
  const saved = await call(ROUTES.annotations, 'POST', { ticket, items, expectedRevision: doc.body.revision })
  assert.equal(saved.status, 200)
  const payload = { ticket, submissionId: items[0].submission_id, text: items[0].submission_text }
  const parallel = await Promise.all([call(ROUTES.submit, 'POST', payload), call(ROUTES.submit, 'POST', payload)])
  assert.deepEqual(parallel.map(item => item.status), [200, 200])
  assert.equal((await call(ROUTES.submit, 'POST', payload)).status, 200)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'bot-session-1')
  assert.equal(prompts[0].requestId, 'redline-session-12345678')
  assert.equal((await call(ROUTES.submit, 'POST', { ...payload, submissionId: 'redline-session-99999999' })).status, 409)
  const second = await call(ROUTES.open, 'POST', { path, sessionId: 'other-session' })
  assert.equal(second.status, 200)
  assert.equal((await call(ROUTES.annotations, 'POST', { ticket, items, expectedRevision: saved.body.revision })).status, 409)
  assert.equal((await call(ROUTES.annotations, 'POST', { ticket: second.body.ticket, items, expectedRevision: saved.body.revision })).status, 200)
  assert.equal((await call(ROUTES.close, 'POST', { ticket: second.body.ticket })).status, 200)
  const restored = await call(`${ROUTES.annotations}?ticket=${ticket}`)
  assert.equal(restored.body.writable, true)
}))

test('DS Bot group member session is identified from room.sessions', async () => fixture(async path => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-state-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({ rooms: { room: { id: 'group-1', sessions: { chief: 'group-member-session' } } }, bots: {} }))
    process.env.DSH_HOME = home
    const { call } = host()
    const opened = await call(ROUTES.open, 'POST', { path, sessionId: 'group-member-session' })
    assert.equal(opened.status, 200)
    const binding = await call(`${ROUTES.open}?ticket=${opened.body.ticket}`)
    assert.equal(binding.body.kind, 'group')
    assert.equal(binding.body.roomId, 'group-1')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}))

test('rejects cross-origin requests and invalid document extension', async () => fixture(async path => {
  const { call } = host()
  assert.equal((await call(ROUTES.open, 'POST', { path, sessionId: 'session-1' }, 'http://malicious.example')).status, 403)
  assert.equal((await call(ROUTES.open, 'POST', { path: path.replace(/\.md$/, '.txt'), sessionId: 'session-1' })).status, 404)
  await assert.rejects(() => snapshot(''), error => error instanceof StorageError && error.status === 400)
}))

test('a group reports what each member delivered most recently', async () => fixture(async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-group-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      rooms: { room: { id: 'group-1', sessions: { worker: 'member-session', quiet: 'quiet-session' } } },
      bots: { worker: { id: 'worker', name: 'it-creator' }, quiet: { id: 'quiet', name: 'UI-plug' } },
    }))
    process.env.DSH_HOME = home
    const { call } = host({
      'group-1': [{ type: 'turn/start', time: 40, data: { turn: 2 } }],
      'member-session': [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'deliverables/presented', seq: 2, data: { turn: 1, files: [{ path: 'D:/old.md' }] } },
        { type: 'turn/end', seq: 3, data: { turn: 1 } },
        { type: 'turn/start', seq: 4, data: { turn: 2 } },
        { type: 'deliverables/presented', seq: 5, time: 40, data: { turn: 2, files: [{ path: 'D:/boundary.md' }] } },
        { type: 'deliverables/presented', seq: 6, time: 50, data: { turn: 2, files: [{ path: 'D:/report.md' }, { path: 'D:/report.md' }] } },
      ],
      'quiet-session': [{ type: 'turn/start', seq: 1, data: { turn: 1 } }],
    })
    const report = await call(`${ROUTES.group}?sessionId=member-session`)
    assert.equal(report.status, 200)
    assert.deepEqual(report.body, { kind: 'group', roomId: 'group-1', latestTurn: 2, members: [{ name: 'it-creator', sessionId: 'member-session', files: ['D:/boundary.md', 'D:/report.md'] }] })
    const solo = await call(`${ROUTES.group}?sessionId=session-1`)
    assert.deepEqual(solo.body, { kind: 'session', members: [] })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}))

test('a group keeps deliveries after the latest direct user request across later bot relay turns', async () => fixture(async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-user-boundary-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      rooms: { room: { id: 'group-user-boundary', sessions: { worker: 'member-session' } } },
      bots: { worker: { name: 'operation' } },
    }))
    process.env.DSH_HOME = home
    const roomEvents = [
      { type: 'turn/start', time: 40, data: { turn: 2 } },
      { type: 'user/message', time: 45, data: { role: 'user', source: { kind: 'user' } } },
      { type: 'turn/start', time: 60, data: { turn: 3 } },
      { type: 'user/message', time: 61, data: { role: 'user', source: { kind: 'bot', form: 'relay' } } },
      { type: 'turn/start', time: 80, data: { turn: 4 } },
    ]
    const { call } = host({}, { stored: {
      'group-user-boundary': roomEvents,
      'member-session': [
        { type: 'deliverables/presented', time: 44, data: { files: [{ path: 'D:/historical.md' }] } },
        { type: 'deliverables/presented', time: 55, data: { files: [{ path: 'D:/latest-user-work.md' }] } },
      ],
    } })
    const report = await call(`${ROUTES.group}?sessionId=group-user-boundary`)
    assert.equal(report.body.latestTurn, 4)
    assert.deepEqual(report.body.members, [{ name: 'operation', sessionId: 'member-session', files: ['D:/latest-user-work.md'] }])
    roomEvents.push({ type: 'user/message', time: 90, data: { role: 'user', source: { kind: 'user' } } })
    const nextRequest = await call(`${ROUTES.group}?sessionId=group-user-boundary&refresh=1`)
    assert.deepEqual(nextRequest.body.members, [])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}))

test('a group says which turn its members files belong to', async () => fixture(async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-turn-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      rooms: { room: { id: 'group-9', sessions: { worker: 'member-session' } } },
      bots: { worker: { id: 'worker', name: 'it-creator' } },
    }))
    process.env.DSH_HOME = home
    const { call } = host(
      { 'member-session': [{ type: 'deliverables/presented', seq: 2, time: 90, data: { files: [{ path: 'D:/report.md' }] } }] },
      { stored: { 'group-9': [{ type: 'turn/start', seq: 1, time: 10, data: { turn: 3 } }, { type: 'turn/start', seq: 8, time: 80, data: { turn: 5 } }] } },
    )
    const report = await call(`${ROUTES.group}?sessionId=group-9`)
    assert.equal(report.status, 200)
    assert.deepEqual(report.body, { kind: 'group', roomId: 'group-9', latestTurn: 5, members: [{ name: 'it-creator', sessionId: 'member-session', files: ['D:/report.md'] }] })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}))

test('group cards target the visible room session even when the room ID has its own turn log', async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-visible-room-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      rooms: { room: { id: 'metadata-room', sessionId: 'visible-room', sessions: { worker: 'delivery-member' } } },
      bots: { worker: { name: 'operation' } },
    }))
    process.env.DSH_HOME = home
    const files = ['ep01_shots_v2.md', 'ep01_seedance25.md', 'ep01_h3.md']
    const visibleEvents = [{ type: 'turn/start', time: 100, data: { turn: 321 } }]
    const memberEvents = [
      { type: 'deliverables/presented', time: 20, data: { files: [{ path: '小红书热点_20261112_1958.md' }] } },
      { type: 'deliverables/presented', time: 110, data: { files: files.slice(0, 2).map(path => ({ path })) } },
      { type: 'deliverables/presented', time: 120, data: { files: [{ path: files[2] }] } },
    ]
    const { call } = host({}, { stored: {
      'metadata-room': [{ type: 'turn/start', data: { turn: 1 } }],
      'visible-room': visibleEvents,
      'delivery-member': memberEvents,
    } })
    for (const id of ['metadata-room', 'visible-room', 'delivery-member']) {
      const report = await call(`${ROUTES.group}?sessionId=${id}`)
      assert.equal(report.status, 200)
      assert.deepEqual(report.body, {
        kind: 'group', roomId: 'metadata-room', latestTurn: 321,
        members: [{ name: 'operation', sessionId: 'delivery-member', files }],
      })
    }
    visibleEvents.push({ type: 'turn/start', time: 200, data: { turn: 322 } })
    const refreshed = await call(`${ROUTES.group}?sessionId=visible-room&minTurn=322`)
    assert.equal(refreshed.status, 200)
    assert.equal(refreshed.body.latestTurn, 322)
    assert.deepEqual(refreshed.body.members, [])
    memberEvents.push({ type: 'deliverables/presented', time: 210, data: { files: [{ path: 'D:/new-space.md' }] } })
    const arrived = await call(`${ROUTES.group}?sessionId=visible-room&minTurn=322&refresh=1`)
    assert.deepEqual(arrived.body.members, [{ name: 'operation', sessionId: 'delivery-member', files: ['D:/new-space.md'] }])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('a group still reports a member whose session is not attached', async () => fixture(async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-idle-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      rooms: { room: { id: 'group-2', sessions: { worker: 'idle-session' } } },
      bots: { worker: { id: 'worker', name: 'lq' } },
    }))
    process.env.DSH_HOME = home
    const { call } = host({}, {
      idle: ['idle-session'],
      stored: {
        'group-2': [{ type: 'turn/start', time: 10, data: { turn: 5 } }],
        'idle-session': [
          { type: 'turn/start', seq: 1, data: { turn: 1 } },
          { type: 'deliverables/presented', seq: 2, time: 20, data: { turn: 1, files: [{ path: 'D:/handoff.md' }] } },
        ],
      },
    })
    const report = await call(`${ROUTES.group}?sessionId=idle-session`)
    assert.equal(report.status, 200)
    assert.deepEqual(report.body, { kind: 'group', roomId: 'group-2', latestTurn: 5, members: [{ name: 'lq', sessionId: 'idle-session', files: ['D:/handoff.md'] }] })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}))

test('a later room turn without deliverables does not repeat an old delivery', async () => fixture(async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-late-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      rooms: { room: { id: 'group-3', sessions: { worker: 'chatty-session' } } },
      bots: { worker: { id: 'worker', name: 'Chief' } },
    }))
    process.env.DSH_HOME = home
    const { call } = host({
      'group-3': [{ type: 'turn/start', time: 40, data: { turn: 3 } }],
      'chatty-session': [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'deliverables/presented', seq: 2, time: 20, data: { turn: 1, files: [{ path: 'D:/handoff.md' }] } },
        { type: 'turn/end', seq: 3, data: { turn: 1 } },
        { type: 'turn/start', seq: 4, data: { turn: 2 } },
        { type: 'assistant/message', seq: 5, data: { turn: 2 } },
        { type: 'turn/end', seq: 6, data: { turn: 2 } },
        { type: 'turn/start', seq: 7, data: { turn: 3 } },
        { type: 'turn/end', seq: 8, data: { turn: 3 } },
      ],
    })
    const report = await call(`${ROUTES.group}?sessionId=chatty-session`)
    assert.deepEqual(report.body, { kind: 'group', roomId: 'group-3', latestTurn: 3, members: [] })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}))

test('lq-create reports only lq article files without restricting other rooms', async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-lq-policy-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    const members = { writer: 'policy-writer', collector: 'policy-collector', reviewer: 'policy-reviewer' }
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      rooms: {
        filtered: { id: 'policy-lq-room', name: 'lq-create', sessions: members },
        ordinary: { id: 'policy-other-room', name: 'other-room', sessions: members },
      },
      bots: { writer: { name: 'lq' }, collector: { name: 'lq-X' }, reviewer: { name: 'lq-review' } },
    }))
    process.env.DSH_HOME = home
    const article = 'D:/blog/01_成稿/X/article.md'
    const pending = ['D:', 'blog', '02_待发布', 'X', 'draft.markdown'].join(String.fromCharCode(92))
    const writerFiles = [article, pending, 'D:/blog/03_数据/验证/report.md', 'D:/blog/01_成稿/X/receipt.txt']
    const roomEvents = [{ type: 'turn/start', time: 100, data: { turn: 7 } }]
    const delivered = files => [{ type: 'deliverables/presented', time: 110, data: { files: files.map(path => ({ path })) } }]
    const { call } = host({
      'policy-lq-room': roomEvents,
      'policy-other-room': roomEvents,
      'policy-writer': delivered(writerFiles),
      'policy-collector': delivered(['D:/blog/01_成稿/X/collector.md']),
      'policy-reviewer': delivered(['D:/blog/01_成稿/X/review.md']),
    })
    const filtered = await call(`${ROUTES.group}?sessionId=policy-lq-room`)
    assert.equal(filtered.status, 200)
    assert.equal(filtered.body.allowOwnFiles, false)
    assert.deepEqual(filtered.body.allowedAuthors, ['lq'])
    assert.deepEqual(filtered.body.members, [{ name: 'lq', sessionId: 'policy-writer', files: [article, pending] }])
    const ordinary = await call(`${ROUTES.group}?sessionId=policy-other-room`)
    assert.equal(ordinary.status, 200)
    assert.equal(ordinary.body.allowOwnFiles, undefined)
    assert.equal(ordinary.body.allowedAuthors, undefined)
    assert.equal(ordinary.body.members.length, 3)
    assert.deepEqual(ordinary.body.members[0].files, writerFiles)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('a room is recognised by its own id, which the client renders', async () => fixture(async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-id-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      rooms: { room: { id: 'session-room-id', sessions: { worker: 'member-session' } } },
      bots: { worker: { id: 'worker', name: 'UI-plug' } },
    }))
    process.env.DSH_HOME = home
    const { call } = host({ 'member-session': [{ type: 'deliverables/presented', seq: 1, time: 10, data: { files: [{ path: 'D:/report.md' }] } }] })
    const report = await call(`${ROUTES.group}?sessionId=session-room-id`)
    assert.deepEqual(report.body, { kind: 'group', roomId: 'session-room-id', members: [] })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}))


test('Bot classification covers private sessions and retained conversation segments', async () => {
  const home = await mkdtemp(join(tmpdir(), 'redline-bot-classification-'))
  const previous = process.env.DSH_HOME
  try {
    await mkdir(join(home, 'bot'))
    await writeFile(join(home, 'bot', 'state.json'), JSON.stringify({
      bots: { author: { id: 'author', sessionId: 'private-bot-current', segments: [{ sessionId: 'private-bot-segment' }] } }, rooms: {},
    }))
    process.env.DSH_HOME = home
    const { call } = host()
    for (const sessionId of ['private-bot-current', 'private-bot-segment']) {
      const report = await call(ROUTES.group + '?sessionId=' + sessionId)
      assert.equal(report.status, 200)
      assert.equal(report.body.kind, 'bot')
      assert.deepEqual(report.body.members, [])
    }
    const ordinary = await call(ROUTES.group + '?sessionId=ordinary-classification-session')
    assert.equal(ordinary.body.kind, 'session')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
