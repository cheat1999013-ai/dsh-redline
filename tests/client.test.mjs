import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
function setup({ desktop = false, latestTurn, originalTurn = () => latestTurn, originalFiles = () => ['handoff.md', 'notes.txt'], groupFetch, reportKind, changeFiles = ['notes.md', 'report.md', 'image.png'], sessionsAvailable = true } = {}) {
  let loaded
  let component
  let overlay
  let offset = 0
  const calls = []
  const states = []
  const stateUpdates = []
  const effects = []
  const refs = []
  const windowEvents = new Map()
  const timers = new Map()
  let timerId = 0
  let stateIndex = 0
  let effectIndex = 0
  let refIndex = 0
  const body = { id: 'app-body' }
  const react = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
    useState(value) { const index = stateIndex++; if (!(index in states)) states[index] = value; return [states[index], next => { states[index] = next; stateUpdates.push({ index, value: next }) }] },
    useRef(value) { const index = refIndex++; if (!(index in refs)) refs[index] = { current: value }; return refs[index] },
    useEffect(effect, deps) {
      const index = effectIndex++
      const prior = effects[index]
      if (!prior || deps.some((item, at) => item !== prior.deps[at])) {
        prior?.cleanup?.()
        effects[index] = { deps, cleanup: effect() }
      }
    },
  }
  const win = {
    __ModuleLoader__: { load(value) { loaded = value } },
    location: { protocol: desktop ? 'dsh-app:' : 'http:' },
    innerWidth: 1400,
    innerHeight: 900,
    addEventListener(type, listener) { windowEvents.set(type, listener) },
    removeEventListener(type, listener) { if (windowEvents.get(type) === listener) windowEvents.delete(type) },
    open() { throw new Error('The review must stay inside the DSH app') },
    ...(desktop ? { dshDesktopBoot: { ready() { throw new Error('No external stream URL needed') } } } : {}),
  }
  const doc = { baseURI: desktop ? 'dsh-app://app/' : 'http://127.0.0.1:62873/', body }
  const fetch = async (url, options) => {
    calls.push({ url, body: options?.body ? JSON.parse(options.body) : null, keepalive: options?.keepalive })
    if (url.startsWith('api/changes.summary')) return { ok: true, json: async () => ({ files: changeFiles.map(path => ({ path })) }) }
    if (url.startsWith('api/dsh-redline/group')) {
      if (groupFetch) return groupFetch(url)
      const other = url.includes('sessionId=other-room')
      const turn = other ? 9 : originalTurn()
      return { ok: true, json: async () => ({ kind: reportKind ?? (turn === undefined ? 'session' : 'group'), latestTurn: turn, members: other ? [{ name: 'other-bot', sessionId: 'other-member', files: ['other.md'] }] : [{ name: 'it-creator', sessionId: 'session-member', files: originalFiles() }] }) }
    }
    if (url === '/api/dsh-redline/close') return { ok: true, json: async () => ({ ok: true }) }
    return { ok: true, json: async () => ({ ticket: '123', url: '/api/dsh-redline/window?ticket=123' }) }
  }
  runInNewContext(source, { window: win, document: doc, URL, URLSearchParams, AbortController, AbortSignal, queueMicrotask, fetch, console,
    setTimeout(fn) { timers.set(++timerId, fn); return timerId }, clearTimeout(id) { timers.delete(id) },
  })
  const plugin = loaded.factory(name => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (child, container) => ({ type: 'portal', props: { container }, children: [child] }) }
    throw new Error(`Unexpected dependency ${name}`)
  })
  plugin.apply({ slots: { inject(name, register) { register() }, register(options, fn) {
    if (options.name === 'shell.overlay') overlay = fn
    else { assert.equal(options.name, 'conversation.chat.turnTail'); component = fn }
    assert.equal(options.id, 'dsh-redline-session'); return () => {}
  } } })
  const useSessions = selector => selector({ byId: { 'session-pin': { cwd: 'D:/drafts' }, 'session-member': { cwd: 'D:/member' } } })
  const reset = index => { stateIndex = effectIndex = refIndex = index }
  const renderOverlay = () => { reset(20); return overlay?.() }
  if (overlay) renderOverlay()
  const render = (paths, seq, turnNumber = latestTurn, sessionId = 'session-pin') => {
    reset(offset)
    const view = component({ sessionId, useSessions: sessionsAvailable ? useSessions : undefined, turn: { ...(turnNumber === undefined ? {} : { turn: turnNumber }), data: new Map([['deliverables', { presented: paths.map(path => ({ path })), ...(seq ? { changes: { seq } } : {}) }]]) } })
    if (!overlay) return view
    const window = renderOverlay()
    if (view && window) view.children[0].push(window)
    return view
  }
  const navigate = () => {
    for (let index = offset; index < offset + 20; index++) effects[index]?.cleanup?.()
    offset = offset === 0 ? 40 : offset + 20
  }
  return { render, renderAt(index, ...args) { offset = index; return render(...args) }, stateUpdates, renderOverlay, navigate, calls, body, tick() { for (const [id, fn] of [...timers]) { timers.delete(id); fn() } }, pageHide: () => windowEvents.get('pagehide')?.({ persisted: false }), dispose: () => effects.forEach(effect => effect?.cleanup?.()) }
}

function dialog(view) {
  const portal = view.children[0].find(item => item?.type === 'portal')
  assert.ok(portal, 'the review is rendered in an app-local portal')
  const outer = portal.children[0]
  const [toolbar, frame] = outer.children[0].children[0]
  const close = toolbar.children[0][1]
  return { portal, outer, frame, close }
}

test('one review card per presented Markdown and no card for unrelated file', async () => {
  const { render, calls, body } = setup()
  render([])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render(['image.png']), null)
  const view = render(['report.md', 'report.md', 'AGENTS.md'])
  assert.equal(view.children[0].filter(Boolean).length, 1)
  view.children[0][0].children[0][1].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const opens = calls.filter(call => call.url === '/api/dsh-redline/open')
  assert.equal(opens.length, 1)
  assert.deepEqual(opens[0].body, { path: 'D:/drafts/report.md', sessionId: 'session-pin' })
  const review = dialog(render(['report.md']))
  assert.equal(review.portal.props.container, body)
  assert.equal(review.outer.props.style.pointerEvents, 'none')
  assert.equal(review.outer.props['aria-modal'], undefined)
  assert.equal(review.frame.type, 'iframe')
  assert.equal(review.frame.props.src, '/api/dsh-redline/window?ticket=123')
})

test('desktop card opens inside dsh-app and closes its ticket', async () => {
  const { render, calls } = setup({ desktop: true })
  render([])
  await new Promise(resolve => setImmediate(resolve))
  render(['report.md']).children[0][0].children[0][1].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const review = dialog(render(['report.md']))
  assert.equal(review.frame.props.src, '/api/dsh-redline/window?ticket=123')
  review.close.props.onClick()
  const closed = render(['report.md'])
  assert.equal(closed.children[0].filter(Boolean).length, 1)
  assert.equal(calls.at(-1).url, '/api/dsh-redline/close')
  assert.deepEqual(calls.at(-1).body, { ticket: '123' })
  assert.equal(calls.at(-1).keepalive, true)
})

test('browser GUI uses the same in-app dialog without calling window.open', async () => {
  const { render } = setup()
  render([])
  await new Promise(resolve => setImmediate(resolve))
  render(['report.md']).children[0][0].children[0][1].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dialog(render(['report.md'])).frame.props.src, '/api/dsh-redline/window?ticket=123')
})

test('floating review drags independently, clamps to viewport, and stays interactive', async () => {
  const { render, calls } = setup({ desktop: true })
  render([])
  await new Promise(resolve => setImmediate(resolve))
  render(['report.md']).children[0][0].children[0][1].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const initial = dialog(render(['report.md']))
  const panel = initial.outer.children[0]
  assert.equal(panel.props.style.resize, 'both')
  assert.equal(panel.props.style.transform, 'translate(-50%, -50%)')
  const toolbar = panel.children[0][0]
  const captured = new Set()
  const currentTarget = {
    parentElement: { getBoundingClientRect: () => ({ left: 120, top: 80, width: 900, height: 600 }) },
    setPointerCapture: id => captured.add(id),
    hasPointerCapture: id => captured.has(id),
    releasePointerCapture: id => captured.delete(id),
  }
  const event = { button: 0, pointerId: 4, clientX: 130, clientY: 90, target: { closest: () => null }, currentTarget, preventDefault() {} }
  toolbar.props.onPointerDown(event)
  assert.equal(captured.has(4), true)
  toolbar.props.onPointerMove({ ...event, clientX: 330, clientY: 190 })
  let moved = dialog(render(['report.md']))
  assert.equal(moved.outer.children[0].props.style.left, 320)
  assert.equal(moved.outer.children[0].props.style.top, 180)
  assert.equal(moved.frame.props.style.pointerEvents, 'none')
  toolbar.props.onPointerMove({ ...event, clientX: 2130, clientY: 2090 })
  moved = dialog(render(['report.md']))
  assert.equal(moved.outer.children[0].props.style.left, 500)
  assert.equal(moved.outer.children[0].props.style.top, 300)
  toolbar.props.onPointerUp(event)
  assert.equal(captured.has(4), false)
  moved = dialog(render(['report.md']))
  assert.equal(moved.frame.props.style.pointerEvents, 'auto')
  assert.equal(moved.frame.props.src, '/api/dsh-redline/window?ticket=123')
  assert.equal(calls.filter(call => call.url === '/api/dsh-redline/close').length, 0)
})

test('Markdown changes remain available in an ordinary turn without present', async () => {
  const { render, calls } = setup()
  render([])
  await new Promise(resolve => setImmediate(resolve))
  render([], 13)
  await new Promise(resolve => setImmediate(resolve))
  const view = render([], 13)
  assert.equal(view.children[0].filter(Boolean).length, 2)
  assert.equal(view.children[0][0].children[0][0].children[0], '🔴 notes.md')
  assert.equal(view.children[0][1].children[0][0].children[0], '🔴 report.md')
  const summary = calls.find(call => call.url.startsWith('api/changes.summary'))
  assert.match(summary.url, /api\/changes\.summary\?sessionId=session-pin&seq=13/)
})

test('a group turn shows what its members delivered, named by member', async () => {
  const { render, calls } = setup({ latestTurn: 7 })
  assert.equal(render([]), null)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const view = render([])
  assert.ok(view, 'the group card renders from the Host report')
  const labels = view.children[0].filter(Boolean).map(row => row.children[0][0].children[0])
  assert.equal(labels.length, 1, 'only Markdown from the report is offered')
  assert.equal(labels[0], '🔴 handoff.md · it-creator')
  const probe = calls.find(call => call.url.startsWith('api/dsh-redline/group'))
  assert.match(probe.url, /api\/dsh-redline\/group\?sessionId=session-pin/)
  const open = view.children[0][0].children[0][1]
  open.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const sent = calls.find(call => call.url === '/api/dsh-redline/open')
  // A member's file opens against the member's own Session, not the room's.
  assert.deepEqual(sent.body, { path: 'D:/member/handoff.md', sessionId: 'session-member' })
})

test('a new delivery appears in an already open turn alongside its own Markdown', async () => {
  let files = []
  const { render, tick, calls } = setup({ latestTurn: 7, originalFiles: () => files })
  render(['local.md'])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render(['local.md']).children[0].filter(Boolean).length, 1)
  files = ['new-space.md']
  tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(calls.some(call => call.url.includes('refresh=1')))
  const labels = render(['local.md']).children[0].filter(Boolean).map(row => row.children[0][0].children[0])
  assert.deepEqual([...labels], ['🔴 local.md', '🔴 new-space.md · it-creator'])
})

test('a group card sits under the newest turn only, not under every turn of the room', async () => {
  const { render } = setup({ latestTurn: 7 })
  render([], undefined, 6)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render([], undefined, 6), null, 'an older turn of the room shows nothing')
  const view = render([], undefined, 7)
  assert.ok(view, 'the newest turn carries the room card')
  const labels = view.children[0].filter(Boolean).map(row => row.children[0][0].children[0])
  assert.equal(labels.length, 1)
  assert.equal(labels[0], '🔴 handoff.md · it-creator')
})

test('switching groups keeps an opened review bound and restores the original room card', async () => {
  const { render, renderOverlay, navigate, calls } = setup({ latestTurn: 7 })
  render([], undefined, 7)
  await new Promise(resolve => setImmediate(resolve))
  render([], undefined, 7).children[0][0].children[0][1].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  navigate()
  assert.equal(render([], undefined, 9, 'other-room'), null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render([], undefined, 9, 'other-room').children[0][0].children[0][0].children[0], '🔴 other.md · other-bot')
  assert.ok(renderOverlay(), 'the frame overlay outlives the original chat turn')
  assert.equal(calls.filter(call => call.url === '/api/dsh-redline/close').length, 0)
  navigate()
  render([], undefined, 7)
  await new Promise(resolve => setImmediate(resolve))
  const view = render([], undefined, 7)
  assert.equal(view.children[0][0].children[0][0].children[0], '🔴 handoff.md · it-creator')
  assert.equal(dialog(view).frame.props.src, '/api/dsh-redline/window?ticket=123')
  assert.equal(calls.filter(call => call.url.startsWith('api/dsh-redline/group?sessionId=session-pin')).length, 1)
  assert.equal(calls.filter(call => call.url.startsWith('api/dsh-redline/group?sessionId=other-room')).length, 1)
  dialog(view).close.props.onClick()
  renderOverlay()
  assert.equal(calls.filter(call => call.url === '/api/dsh-redline/close').length, 1)
})

test('returning to a newer group turn refreshes stale reports and page exit releases the review', async () => {
  let latest = 7
  const { render, renderOverlay, navigate, calls, pageHide } = setup({ originalTurn: () => latest })
  render([], undefined, 7)
  await new Promise(resolve => setImmediate(resolve))
  render([], undefined, 7).children[0][0].children[0][1].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  navigate()
  render([], undefined, 9, 'other-room')
  latest = 8
  navigate()
  render([], undefined, 8)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(render([], undefined, 8), 'a new room turn bypasses a still-fresh stale report')
  assert.ok(calls.some(call => call.url.includes('sessionId=session-pin&minTurn=8')))
  assert.ok(renderOverlay())
  pageHide()
  assert.equal(renderOverlay(), null)
  assert.equal(calls.filter(call => call.url === '/api/dsh-redline/close').length, 1)
})

test('a new room turn bypasses and cannot be overwritten by an older pending group response', async () => {
  const pending = []
  const { render, calls } = setup({ groupFetch(url) {
    return new Promise(resolve => pending.push({ url, resolve }))
  } })
  render([], undefined, 7)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.length, 1)
  render([], undefined, 8)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.length, 2, 'the new turn starts its own report request')
  assert.equal(render([], undefined, 8), null, 'the cached previous-turn report is hidden while the current report is pending')
  assert.match(pending[1].url, /minTurn=8/)
  pending[1].resolve({ ok: true, json: async () => ({ kind: 'group', latestTurn: 8, members: [{ name: 'new', sessionId: 'session-member', files: ['fresh.md'] }] }) })
  await new Promise(resolve => setImmediate(resolve))
  pending[0].resolve({ ok: true, json: async () => ({ kind: 'group', latestTurn: 7, members: [{ name: 'old', sessionId: 'session-member', files: ['stale.md'] }] }) })
  await new Promise(resolve => setImmediate(resolve))
  const view = render([], undefined, 8)
  const labels = view.children[0].filter(Boolean).map(row => row.children[0][0].children[0])
  assert.deepEqual([...labels], ['🔴 fresh.md · new'])
  assert.ok(calls.some(call => call.url.includes('minTurn=8')))
})

test('author policy still applies when the session store is unavailable', async () => {
  const { render } = setup({ sessionsAvailable: false, latestTurn: 7, groupFetch: async () => ({ ok: true, json: async () => ({
    kind: 'group', latestTurn: 7, roomName: 'lq-create', allowOwnFiles: false, allowedAuthors: ['lq'],
    members: [
      { name: 'lq-X', sessionId: 'collector', files: ['D:/01_成稿/X/collector.md'] },
      { name: 'lq', sessionId: 'session-member', files: ['D:/01_成稿/X/article.md'] },
    ],
  }) }) })
  assert.equal(render(['D:/01_成稿/X/collector.md']), null)
  await new Promise(resolve => setImmediate(resolve))
  const labels = render(['D:/01_成稿/X/collector.md']).children[0].filter(Boolean).map(row => row.children[0][0].children[0])
  assert.deepEqual([...labels], ['🔴 article.md · lq'])
})

test('a policy lookup failure never exposes turn-local collector files', async () => {
  const { render } = setup({ sessionsAvailable: false, latestTurn: 7, groupFetch: async () => { throw new Error('policy unavailable') } })
  assert.equal(render(['D:/03_数据/采集/X热点速览.md']), null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render(['D:/03_数据/采集/X热点速览.md']), null)
})

test('lq-create policy hides collector and turn-local reports while keeping lq articles', async () => {
  const { render } = setup({ latestTurn: 7, groupFetch: async () => ({ ok: true, json: async () => ({
    kind: 'group', latestTurn: 7, roomName: 'lq-create', allowOwnFiles: false, allowedAuthors: ['lq'],
    members: [
      { name: 'lq-X', sessionId: 'collector', files: ['D:/03_数据/采集/X热点速览.md'] },
      { name: 'lq-review', sessionId: 'reviewer', files: ['D:/03_数据/打分/审校报告.md'] },
      { name: 'lq', sessionId: 'session-member', files: ['D:/01_成稿/X/文章.md'] },
    ],
  }) }) })
  assert.equal(render(['D:/03_数据/采集/X热点速览.md']), null, 'policy loading must not flash a collector card')
  await new Promise(resolve => setImmediate(resolve))
  const labels = render(['D:/03_数据/采集/X热点速览.md']).children[0].filter(Boolean).map(row => row.children[0][0].children[0])
  assert.deepEqual([...labels], ['🔴 文章.md · lq'])
})


test('a newer mounted turn invalidates and notifies the old card before its report arrives', async () => {
  let latest = 7
  let finishNew
  const { renderAt, stateUpdates, tick, calls, dispose } = setup({ groupFetch(url) {
    if (latest === 8) return new Promise(resolve => { finishNew = resolve })
    return Promise.resolve({ ok: true, json: async () => ({ kind: 'group', latestTurn: 7, members: [{ name: 'author', sessionId: 'session-member', files: ['old.md'] }] }) })
  } })
  try {
    renderAt(0, [], undefined, 7)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(renderAt(0, [], undefined, 7))
    const updatesBefore = stateUpdates.filter(update => update.index === 3).length
    latest = 8
    renderAt(40, [], undefined, 8)
    assert.ok(stateUpdates.filter(update => update.index === 3).length > updatesBefore, 'the old mounted card is notified when the new turn is requested')
    assert.equal(renderAt(0, [], undefined, 7), null, 'old Markdown disappears while the new report is pending')
    tick()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.filter(call => call.url.startsWith('api/dsh-redline/group')).length, 2, 'the superseded card no longer polls')
    finishNew({ ok: true, json: async () => ({ kind: 'group', latestTurn: 8, members: [] }) })
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(stateUpdates.some(update => update.index === 3 && update.value?.report?.latestTurn === 8), 'the accepted report notifies all mounted cards for the room')
    assert.equal(renderAt(0, [], undefined, 7), null)
    assert.equal(renderAt(40, [], undefined, 8), null, 'an empty latest report never restores the historical document')
  } finally { dispose() }
})

test('a delayed latest turn keeps refreshing past the old retry limit and opens the new Markdown', async () => {
  let attempts = 0
  const { render, tick, calls, dispose } = setup({ latestTurn: 8, groupFetch: async () => ({ ok: true, json: async () => {
    attempts += 1
    return { kind: 'group', latestTurn: attempts < 6 ? 7 : 8, members: [{ name: 'author', sessionId: 'session-member', files: [attempts < 6 ? 'old.md' : 'new.md'] }] }
  } }) })
  try {
    render([])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(render([]), null, 'the previous-turn document is not substituted')
    for (let i = 0; i < 6; i++) {
      tick()
      await new Promise(resolve => setImmediate(resolve))
    }
    const view = render([])
    assert.ok(view, 'late delivery is discovered without reloading the page')
    assert.equal(view.children[0][0].children[0][0].children[0], '🔴 new.md · author')
    assert.ok(calls.filter(call => call.url.includes('refresh=1')).length >= 5)
    view.children[0][0].children[0][1].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls.find(call => call.url === '/api/dsh-redline/open').body, { path: 'D:/member/new.md', sessionId: 'session-member' })
  } finally { dispose() }
})

test('temporary report failures recover without a page reload after more than four attempts', async () => {
  let attempts = 0
  const { render, tick, dispose } = setup({ latestTurn: 7, groupFetch: async () => {
    attempts += 1
    if (attempts < 6) throw new Error('host temporarily unavailable')
    return { ok: true, json: async () => ({ kind: 'group', latestTurn: 7, members: [{ name: 'author', sessionId: 'session-member', files: ['recovered.md'] }] }) }
  } })
  try {
    render([])
    await new Promise(resolve => setImmediate(resolve))
    for (let i = 0; i < 6; i++) {
      tick()
      await new Promise(resolve => setImmediate(resolve))
    }
    const view = render([])
    assert.ok(view, 'polling resumes after temporary host failures')
    assert.equal(view.children[0][0].children[0][0].children[0], '🔴 recovered.md · author')
  } finally { dispose() }
})


function cardLabels(view) {
  return view ? Array.from(view.children[0].filter(Boolean), row => row.children[0][0].children[0]) : []
}

test('an explicit delivery takes priority over unrelated Markdown edits', async () => {
  const { render, calls } = setup()
  render(['article.md'], 13)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cardLabels(render(['article.md'], 13)), ['🔴 article.md'])
  assert.equal(calls.filter(call => call.url.startsWith('api/changes.summary')).length, 0)
})

test('a non-Markdown delivery does not promote incidental Markdown edits', async () => {
  const { render, calls } = setup()
  render(['image.png'], 13)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render(['image.png'], 13), null)
  assert.equal(calls.filter(call => call.url.startsWith('api/changes.summary')).length, 0)
})

test('Bot private chats require an explicit delivery, not a workspace change list', async () => {
  const { render, calls } = setup({ reportKind: 'bot', changeFiles: Array.from({ length: 80 }, (_, i) => 'draft-' + i + '.md') })
  render([], 13)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render([], 13), null)
  assert.equal(calls.filter(call => call.url.startsWith('api/changes.summary')).length, 0)
  assert.deepEqual(cardLabels(render(['articles/final.md'], 13)), ['🔴 final.md'])
})

test('internal Bot files are excluded even if presented alongside an article', async () => {
  const { render } = setup({ reportKind: 'bot' })
  const files = ['article.markdown', 'MEMORY.md', 'SOUL.md', 'USER.md', 'IDENTITY.md', 'TOOLS.md', 'HEARTBEAT.markdown',
    'README.en.md', 'SKILL.MARKDOWN', 'D:/bot/memory/2026-12-04.md', "D:\\bot\\skills\\editor\\reference.md",
    '.agents/notes/handoff.md', '.git/cache.md', 'node_modules/pkg/guide.md', 'logs/daily.md', 'Temp/scratch.md']
  render(files)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cardLabels(render(files)), ['🔴 article.markdown'])
})

test('ordinary sessions retain filtered Markdown-change fallback without a delivery', async () => {
  const { render } = setup({ changeFiles: ['articles/draft.md', 'MEMORY.md', 'memory/daily.md', 'skills/editor/reference.md', 'logs/run.md', 'README.zh-CN.markdown'] })
  render([], 13)
  await new Promise(resolve => setImmediate(resolve))
  render([], 13)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cardLabels(render([], 13)), ['🔴 draft.md'])
})

test('group member files use the same internal-file filter without truncating real deliveries', async () => {
  const articles = Array.from({ length: 12 }, (_, i) => 'articles/chapter-' + i + '.md')
  const files = ['MEMORY.md', 'memory/daily.md', 'skills/editor/reference.md', ...articles, 'docs/memory-palace.md', 'docs/skills-guide.md']
  const { render } = setup({ latestTurn: 7, originalFiles: () => files })
  render([])
  await new Promise(resolve => setImmediate(resolve))
  const labels = cardLabels(render([]))
  assert.equal(labels.length, 14)
  assert.ok(labels.includes('🔴 chapter-11.md · it-creator'))
  assert.ok(labels.includes('🔴 memory-palace.md · it-creator'))
  assert.ok(labels.includes('🔴 skills-guide.md · it-creator'))
})


test('a late explicit delivery replaces previously loaded change candidates', async () => {
  const { render } = setup()
  render([], 13)
  await new Promise(resolve => setImmediate(resolve))
  render([], 13)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cardLabels(render([], 13)).length, 2)
  assert.deepEqual(cardLabels(render(['final.md'], 13)), ['🔴 final.md'])
})

test('an unverified session never fetches or renders change candidates', async () => {
  const { render, calls } = setup({ groupFetch: async () => { throw new Error('classification unavailable') } })
  render([], 13)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render([], 13), null)
  assert.equal(calls.filter(call => call.url.startsWith('api/changes.summary')).length, 0)
})

test('a group change announcement does not supplement member deliveries with workspace files', async () => {
  const { render, calls } = setup({ latestTurn: 7 })
  render([], 13)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cardLabels(render([], 13)), ['🔴 handoff.md · it-creator'])
  assert.equal(calls.filter(call => call.url.startsWith('api/changes.summary')).length, 0)
})
