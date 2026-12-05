window.__ModuleLoader__.load({
  id: 'dsh-redline-session',
  factory: require => {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const inject = ['slots', 'sessions']
    const groupReports = new Map()
    const groupReportListeners = new Set()
    const reviewListeners = new Set()
    let activeReview = null
    let openingReview = false

    function setActiveReview(next) {
      const previous = activeReview
      activeReview = next
      for (const listener of reviewListeners) listener(next)
      if (previous && previous.ticket !== next?.ticket) {
        void fetch('/api/dsh-redline/close', {
          method: 'POST', credentials: 'same-origin', keepalive: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: previous.ticket }),
        }).catch(() => {})
      }
    }

    function groupReport(sessionId, minTurn, refresh) {
      let entry = groupReports.get(sessionId)
      if (!entry) {
        entry = {}
        groupReports.set(sessionId, entry)
        if (groupReports.size > 100) groupReports.delete(groupReports.keys().next().value)
      }
      // Invalidate historical cards as soon as any mounted turn observes a newer request.
      if (Number.isSafeInteger(minTurn) && minTurn > (entry.requestedTurn ?? -1)) {
        entry.requestedTurn = minTurn
        for (const listener of groupReportListeners) listener(sessionId)
      }
      const newerPendingTurn = Number.isSafeInteger(minTurn) && minTurn > (entry?.pendingTurn ?? -1)
      if (entry?.pending && !newerPendingTurn) return entry.pending
      const behind = entry?.report?.kind === 'group' && Number.isSafeInteger(minTurn) &&
        (!Number.isSafeInteger(entry.report.latestTurn) || entry.report.latestTurn < minTurn)
      if (!refresh && entry?.expires > Date.now() && !behind) return Promise.resolve(entry.report)
      const params = new URLSearchParams({ sessionId })
      if (behind || newerPendingTurn) params.set('minTurn', String(minTurn))
      if (refresh) params.set('refresh', '1')
      const url = `api/dsh-redline/group?${params}`
      const requestId = (entry.requestId ?? 0) + 1
      entry.requestId = requestId
      const pending = fetch(url, { credentials: 'same-origin', signal: AbortSignal.timeout(15_000) })
        .then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.json() })
        .then(report => {
          const cachedTurn = entry.report?.latestTurn
          if (entry.requestId === requestId && (!Number.isSafeInteger(cachedTurn) || !Number.isSafeInteger(report.latestTurn) || report.latestTurn >= cachedTurn)) {
            entry.report = report
            entry.expires = Date.now() + 10_000
            for (const listener of groupReportListeners) listener(sessionId)
          }
          return entry.report ?? report
        })
        .finally(() => { if (entry.pending === pending) { entry.pending = undefined; entry.pendingTurn = undefined } })
      entry.pending = pending
      entry.pendingTurn = Number.isSafeInteger(minTurn) ? minTurn : -1
      return pending
    }

    function isReviewable(path) {
      if (typeof path !== 'string' || !/\.(md|markdown)$/i.test(path)) return false
      if (/(?:^|[\\/])(?:\.git|\.agents|\.claude|\.codex|\.pi|node_modules|skills|memory|memories|logs|cache|temp|tmp)[\\/]/i.test(path)) return false
      return !/(?:^|[\\/])(?:AGENTS|SKILL|README|CHANGELOG|MEMORY|SOUL|USER|IDENTITY|TOOLS|HEARTBEAT|BOOTSTRAP)(?:\.[a-z0-9_-]+)*\.(?:md|markdown)$/i.test(path)
    }

    function ReviewCards({ turn, sessionId, useSessions }) {
      const [error, setError] = React.useState('')
      const [opening, setOpening] = React.useState('')
      const [changes, setChanges] = React.useState(null)
      const [group, setGroup] = React.useState(null)
      // The sessions store resolves owner paths; author policy also applies without it.
      const sessionRows = typeof useSessions === 'function' ? useSessions(state => state.byId) : undefined
      const delivery = turn?.data?.get('deliverables')
      const listed = delivery?.presented ?? []
      const changeSeq = delivery?.changes?.seq
      const changedFiles = changes && changes.sessionId === sessionId && changes.seq === changeSeq ? changes.files : []
      const report = groupReports.get(sessionId)?.report ?? (group?.sessionId === sessionId ? group.report : undefined)
      // Workspace churn is not a Bot delivery; explicit presents also outrank incidental edits.
      const autoChanges = report?.kind === 'session' && report.allowOwnFiles !== false && listed.length === 0
      const own = [...new Set((listed.length ? listed.map(item => item?.path) : autoChanges ? changedFiles : []).filter(isReviewable))]
      React.useEffect(() => {
        if (!autoChanges || !sessionId || !Number.isSafeInteger(changeSeq) || changeSeq < 1) return
        const controller = new AbortController()
        const url = `api/changes.summary?${new URLSearchParams({ sessionId, seq: String(changeSeq) })}`
        fetch(url, { credentials: 'same-origin', signal: controller.signal })
          .then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.json() })
          .then(summary => {
            if (!controller.signal.aborted) setChanges({ sessionId, seq: changeSeq, files: Array.isArray(summary.files) ? summary.files.map(file => file.path) : [] })
          })
          .catch(() => {})
        return () => controller.abort()
      }, [sessionId, changeSeq, autoChanges])
      // A group turn carries no deliverables of its own: the Host reports what the members delivered.
      React.useEffect(() => {
        if (!sessionId) return
        let current = true
        let timer
        const onReport = id => {
          if (current && id === sessionId) setGroup({ sessionId, report: groupReports.get(sessionId)?.report })
        }
        groupReportListeners.add(onReport)
        const refresh = (force = false) => {
          if (!current || (Number.isSafeInteger(turn?.turn) && turn.turn < (groupReports.get(sessionId)?.requestedTurn ?? -1))) return
          groupReport(sessionId, turn?.turn, force)
            .then(report => {
              if (!current) return
              setGroup({ sessionId, report })
              if (report.kind === 'group' && Number.isSafeInteger(turn?.turn) &&
                (!Number.isSafeInteger(report.latestTurn) || report.latestTurn <= turn.turn)) {
                timer = setTimeout(() => refresh(true), 5000)
              }
            })
            .catch(() => { if (current) timer = setTimeout(() => refresh(true), 5000) })
        }
        refresh()
        return () => { current = false; clearTimeout(timer); groupReportListeners.delete(onReport) }
      }, [sessionId, turn?.turn])
      // Only show member deliveries with a verified room-turn boundary.
      const onNewestTurn = Number.isSafeInteger(report?.latestTurn) && turn?.turn === report.latestTurn &&
        turn.turn >= (groupReports.get(sessionId)?.requestedTurn ?? -1)
      // Resolve the room policy before showing turn-local files, avoiding a collector-card flash.
      const allowOwn = Boolean(report) && report.allowOwnFiles !== false
      const rows = allowOwn && own.length ? own.map(path => ({ path, owner: '' })) : []
      if (onNewestTurn) {
        for (const member of Array.isArray(report?.members) ? report.members : []) {
          if (Array.isArray(report.allowedAuthors) && !report.allowedAuthors.includes(member.name)) continue
          for (const path of Array.isArray(member?.files) ? member.files : []) {
            if (isReviewable(path)) rows.push({ path, owner: member.name, ownerSessionId: member.sessionId })
          }
        }
      }
      if (!rows.length) return null
      const open = async (path, ownerSessionId) => {
        if (openingReview) return
        openingReview = true
        setOpening(path)
        setError('')
        try {
          const targetSessionId = ownerSessionId ?? sessionId
          const cwd = sessionRows?.[targetSessionId]?.cwd
          const absolute = /^(?:[a-z]:[\\/]|[/\\]{2}|\/)/i.test(path)
          if (!absolute && ownerSessionId && !cwd) throw new Error('无法确定交付成员的工作目录，请使用绝对路径重新交付。')
          const fullPath = absolute || !cwd ? path : `${cwd.replace(/[\\/]$/, '')}/${path}`
          const response = await fetch('/api/dsh-redline/open', {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: fullPath, sessionId: targetSessionId }),
          })
          const body = await response.json()
          if (!response.ok || !body.ticket || !/^\/api\/dsh-redline\/window\?ticket=/.test(body.url ?? '')) throw new Error(body.error ?? `HTTP ${response.status}`)
          // The iframe stays on the current app origin, including dsh-app://app in Electron.
          setActiveReview({ ticket: body.ticket, path, url: body.url })
        } catch (failure) {
          setError(failure.message || String(failure))
        } finally {
          openingReview = false
          setOpening('')
        }
      }
      return h('div', { 'data-redline-session': true, style: { display: 'grid', gap: 5, margin: '8px 0', fontSize: 12 } }, [
        ...rows.map(row => h('div', { key: `${row.ownerSessionId ?? sessionId}:${row.path}`, style: { display: 'flex', gap: 10, alignItems: 'center', padding: '7px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1, #ddd)', background: 'var(--dsw-alias-bg-layer-1, #fff)' } }, [
          h('span', { key: 'label', title: row.path, style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `🔴 ${row.path.replace(/^.*[\\/]/, '')}${row.owner ? ` · ${row.owner}` : ''}`),
          h('button', { key: 'open', type: 'button', disabled: Boolean(opening), onClick: () => void open(row.path, row.ownerSessionId), style: { cursor: 'pointer', padding: '4px 9px', borderRadius: 6, border: '1px solid currentColor', background: 'transparent', color: 'inherit' } }, opening === row.path ? '正在打开…' : 'Review in Redline'),
        ])),
        error ? h('span', { key: 'error', role: 'alert', style: { color: '#b91c1c' } }, error) : null,
      ])
    }

    function ReviewOverlay() {
      const [review, setReview] = React.useState(activeReview)
      const [position, setPosition] = React.useState(null)
      const [dragging, setDragging] = React.useState(false)
      const drag = React.useRef(null)
      React.useEffect(() => {
        const listener = next => {
          setReview(next)
          setPosition(null)
          setDragging(false)
          drag.current = null
        }
        reviewListeners.add(listener)
        listener(activeReview)
        const closeOnExit = event => { if (!event.persisted) setActiveReview(null) }
        window.addEventListener('pagehide', closeOnExit)
        return () => {
          reviewListeners.delete(listener)
          window.removeEventListener('pagehide', closeOnExit)
          queueMicrotask(() => { if (!reviewListeners.size) setActiveReview(null) })
        }
      }, [])
      const startDrag = event => {
        if (event.button !== 0 || event.target.closest('button')) return
        const frame = event.currentTarget.parentElement.getBoundingClientRect()
        drag.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, left: frame.left, top: frame.top, width: frame.width, height: frame.height }
        event.currentTarget.setPointerCapture(event.pointerId)
        event.preventDefault()
        setPosition({ left: frame.left, top: frame.top })
        setDragging(true)
      }
      const moveDrag = event => {
        const start = drag.current
        if (!start || start.pointerId !== event.pointerId) return
        setPosition({
          left: Math.max(0, Math.min(start.left + event.clientX - start.clientX, window.innerWidth - start.width)),
          top: Math.max(0, Math.min(start.top + event.clientY - start.clientY, window.innerHeight - start.height)),
        })
      }
      const endDrag = event => {
        if (!drag.current || drag.current.pointerId !== event.pointerId) return
        drag.current = null
        setDragging(false)
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
      }
      return review ? createPortal(h('div', {
          'data-redline-dialog': true, role: 'dialog', 'aria-label': 'Redline Session 审阅',
          style: { position: 'fixed', inset: 0, zIndex: 2147483646, pointerEvents: 'none' },
        }, h('div', {
          style: { position: 'absolute', left: position ? position.left : '50%', top: position ? position.top : '50%', transform: position ? 'none' : 'translate(-50%, -50%)', width: 'min(1200px, 88vw)', height: 'min(850px, 88vh)', minWidth: 360, minHeight: 300, maxWidth: 'calc(100vw - 12px)', maxHeight: 'calc(100vh - 12px)', resize: 'both', pointerEvents: 'auto', display: 'flex', flexDirection: 'column', overflow: 'hidden', border: '1px solid #b9c1cc', borderRadius: 12, background: '#fff', color: '#1b2430', boxShadow: '0 24px 80px rgba(0,0,0,.35)' },
        }, [
          h('div', { key: 'toolbar', onPointerDown: startDrag, onPointerMove: moveDrag, onPointerUp: endDrag, onPointerCancel: endDrag, onLostPointerCapture: endDrag, style: { height: 42, minHeight: 42, padding: '0 12px', display: 'flex', alignItems: 'center', gap: 12, cursor: 'move', userSelect: 'none', touchAction: 'none', borderBottom: '1px solid #dce1e8' } }, [
            h('strong', { key: 'name', style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: review.path }, `🔴 Redline Session · ${review.path.replace(/^.*[\\/]/, '')}`),
            h('button', { key: 'close', type: 'button', 'aria-label': '关闭审阅', onClick: () => setActiveReview(null), style: { cursor: 'pointer', padding: '4px 10px', borderRadius: 6, border: '1px solid #b9c1cc', background: '#fff', color: '#1b2430' } }, '关闭'),
          ]),
          h('iframe', { key: 'page', title: `审阅 ${review.path}`, src: review.url, style: { width: '100%', flex: 1, border: 0, pointerEvents: dragging ? 'none' : 'auto', background: '#fff' } }),
        ])), document.body) : null
    }
    function apply(ctx) {
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'dsh-redline-session', order: 80,
      }, ReviewOverlay))
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail', id: 'dsh-redline-session', order: 80,
      }, ReviewCards))
    }
    return { inject, apply }
  },
})
