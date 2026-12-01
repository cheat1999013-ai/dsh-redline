// Reads the real DS Bot state and session logs to prove what a group turn can offer.
// Not part of the suite: it inspects this machine's live data.
import { readFile, readdir } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { lastPresentedFiles } from '../lib/index.js'

const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const state = JSON.parse(await readFile(join(home, 'bot', 'state.json'), 'utf8'))

// A session log is a concatenation of zstd frames; decompress each and join.
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function frames(buffer) {
  const cuts = []
  for (let at = 0; at + 4 <= buffer.length; at += 1) {
    if (buffer[at] === 0x28 && buffer[at + 1] === 0xb5 && buffer[at + 2] === 0x2f && buffer[at + 3] === 0xfd) cuts.push(at)
  }
  cuts.push(buffer.length)
  const parts = []
  for (let index = 0; index + 1 < cuts.length; index += 1) {
    try { parts.push(zstdDecompressSync(buffer.subarray(cuts[index], cuts[index + 1]))) } catch {}
  }
  return Buffer.concat(parts)
}

async function findLog(sessionId) {
  const root = join(home, 'sessions')
  let slugs = []
  try { slugs = await readdir(root) } catch { return undefined }
  for (const slug of slugs) {
    const candidate = join(root, slug, sessionId, 'session.v4.jsonl.zstd')
    try { await readFile(candidate); return candidate } catch {}
  }
  return undefined
}

async function eventsOf(sessionId) {
  const path = await findLog(sessionId)
  if (path === undefined) return []
  const text = frames(await readFile(path)).toString('utf8')
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch {}
  }
  return events
}

for (const room of Object.values(state.rooms ?? {})) {
  const members = Object.entries(room.sessions ?? {})
  if (!members.length) continue
  const report = []
  for (const [botId, sessionId] of members) {
    const files = lastPresentedFiles(await eventsOf(sessionId))
    if (files.length) report.push(`${state.bots?.[botId]?.name ?? botId} (${sessionId.slice(0, 15)}…): ${files.map(file => file.replace(/^.*[\\/]/, '')).join(', ')}`)
  }
  console.log(`${room.name} [room ${String(room.id).slice(0, 15)}… / session ${String(room.sessionId ?? '').slice(0, 15)}…] members=${members.length} delivering=${report.length}`)
  for (const line of report) console.log(`  - ${line}`)
}
