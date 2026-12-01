// Manual probe (not a test): reads ~/.dsh/bot/state.json and each member session's
// zstd JSONL log to show which member delivered which files in its latest turn.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const home = join(homedir(), '.dsh')
const state = JSON.parse(readFileSync(join(home, 'bot', 'state.json'), 'utf8'))
const rooms = Object.values(state.rooms ?? {})
const bots = state.bots ?? {}
const sessionsRoot = join(home, 'sessions')
const slugs = readdirSync(sessionsRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)

function logPath(sessionId) {
  for (const slug of slugs) {
    const file = join(sessionsRoot, slug, sessionId, 'session.v4.jsonl.zstd')
    if (existsSync(file)) return file
  }
  return null
}

function frames(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  let at = buffer.indexOf(magic)
  while (at !== -1) { starts.push(at); at = buffer.indexOf(magic, at + 4) }
  if (!starts.length) return buffer
  return Buffer.concat(starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    return zstdDecompressSync(buffer.subarray(start, end))
  }))
}

function events(sessionId) {
  const file = logPath(sessionId)
  if (!file) return null
  const text = frames(readFileSync(file)).toString('utf8')
  return text.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}

for (const room of rooms) {
  const members = Object.entries(room.sessions ?? {})
  console.log(`ROOM ${room.id} "${room.name}" members=${members.length}`)
  for (const [botId, sessionId] of members) {
    const list = events(sessionId)
    if (!list) { console.log(`  ${bots[botId]?.name ?? botId} ${sessionId} no-log`); continue }
    const presented = list.filter(e => String(e.type ?? '').includes('deliverables'))
    const kinds = [...new Set(presented.map(e => e.type))]
    const sample = presented.find(e => e.type === 'deliverables/presented')
    console.log(`  ${bots[botId]?.name ?? botId} ${sessionId} events=${list.length} deliverableEvents=${presented.length} kinds=${JSON.stringify(kinds)}`)
    if (sample) console.log(`    sample=${JSON.stringify(sample).slice(0, 400)}`)
  }
}
