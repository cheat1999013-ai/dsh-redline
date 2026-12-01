import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

const MAX_DOC = 1_000_000
const MAX_SIDECAR = 512_000
const MAX_ITEMS = 200
const locks = new Map()

export class StorageError extends Error {
  constructor(message, status = 400, revision) {
    super(message)
    this.status = status
    if (revision) this.currentRevision = revision
  }
}

async function documentPath(path) {
  if (typeof path !== 'string' || !path.trim() || path.length > 4096) throw new StorageError('Markdown path required')
  let resolved
  try { resolved = await realpath(path) } catch { throw new StorageError('Markdown file does not exist', 404) }
  if (!['.md', '.markdown'].includes(extname(resolved).toLowerCase())) throw new StorageError('Only .md and .markdown files are supported')
  const info = await stat(resolved)
  if (!info.isFile()) throw new StorageError('Markdown path is not a file', 404)
  if (info.size > MAX_DOC) throw new StorageError('Markdown document exceeds 1,000,000 bytes', 413)
  return resolved
}

async function limited(path, maximum, missing) {
  let handle
  try { handle = await open(path, 'r') } catch (error) {
    if (missing !== undefined && error.code === 'ENOENT') return missing
    throw error
  }
  try {
    const info = await handle.stat()
    if (info.size > maximum) throw new StorageError('Redline file exceeds its size limit', 413)
    const data = await handle.readFile()
    if (data.length > maximum) throw new StorageError('Redline file exceeds its size limit', 413)
    return data
  } finally { await handle.close() }
}

function decodeItems(data) {
  let parsed
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) }
  catch { throw new StorageError('Invalid annotation sidecar JSON', 422) }
  if (!Array.isArray(parsed) || parsed.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new StorageError('Annotation sidecar must be an array of objects', 422)
  }
  return parsed
}

const revisionOf = (document, sidecar) => createHash('sha256').update(document).update('\0').update(sidecar).digest('hex')
const sidecarOf = path => `${path}.redline.json`

export async function snapshot(path) {
  const resolved = await documentPath(path)
  const document = await limited(resolved, MAX_DOC)
  const sidecar = await limited(sidecarOf(resolved), MAX_SIDECAR, Buffer.from('[]'))
  const items = decodeItems(sidecar)
  return { path: resolved, content: new TextDecoder().decode(document), items, revision: revisionOf(document, sidecar) }
}

async function atomicWrite(path, bytes) {
  const name = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await open(name, 'wx')
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(name, path)
  } finally {
    if (handle) await handle.close()
    await unlink(name).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

async function withLock(path, work) {
  const previous = locks.get(path) ?? Promise.resolve()
  const job = previous.catch(() => {}).then(async () => {
    const lockPath = `${path}.dsh-lock`
    let handle
    for (let attempt = 0; attempt < 80; attempt++) {
      try { handle = await open(lockPath, 'wx'); break }
      catch (error) {
        if (error.code !== 'EEXIST') throw error
        if (attempt === 79) throw new StorageError('Annotation sidecar is busy', 503)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    try { return await work() }
    finally { await handle.close(); await unlink(lockPath) }
  })
  locks.set(path, job)
  try { return await job } finally { if (locks.get(path) === job) locks.delete(path) }
}

export async function saveAnnotations(path, items, expectedRevision) {
  if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) throw new StorageError('Expected revision required')
  if (!Array.isArray(items) || items.length > MAX_ITEMS || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new StorageError('Up to 200 annotation objects are supported', 413)
  }
  const bytes = Buffer.from(JSON.stringify(items, null, 2))
  if (bytes.length > MAX_SIDECAR) throw new StorageError('Annotation sidecar exceeds 512,000 bytes', 413)
  const resolved = await documentPath(path)
  const sidecar = sidecarOf(resolved)
  return withLock(sidecar, async () => {
    const original = await limited(resolved, MAX_DOC)
    const previous = await limited(sidecar, MAX_SIDECAR, Buffer.from('[]'))
    decodeItems(previous)
    const currentRevision = revisionOf(original, previous)
    if (currentRevision !== expectedRevision) throw new StorageError('Document or annotations changed; reload before saving', 409, currentRevision)
    if (!(await limited(resolved, MAX_DOC)).equals(original)) throw new StorageError('Document changed during save', 409)
    if (!(await limited(sidecar, MAX_SIDECAR, Buffer.from('[]'))).equals(previous)) throw new StorageError('Annotations changed during save', 409)
    await atomicWrite(sidecar, bytes)
    const after = await limited(resolved, MAX_DOC)
    if (!after.equals(original)) {
      await atomicWrite(sidecar, previous)
      throw new StorageError('Document changed during save', 409, revisionOf(after, previous))
    }
    if (!(await readFile(sidecar)).equals(bytes)) throw new StorageError('Could not verify annotations after save', 500)
    return { ok: true, count: items.length, revision: revisionOf(original, bytes) }
  })
}
