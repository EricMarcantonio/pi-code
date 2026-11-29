/**
 * A file-backed message bus shared by a session and every subagent it spawns.
 *
 * A subagent runs as a separate `pi` process, and nested agents run beneath it, so the
 * only state all of them can reach is the filesystem. Each member gets a directory under
 * the bus, senders write one JSON file per recipient, and a receiver reads the files it
 * has not consumed yet. Nothing here holds a lock: a message file appears by rename, so a
 * reader either sees a complete file or none.
 *
 * The bus is not a durable store. It lives in the OS temp directory for the life of a
 * session tree and is pruned by age, which matches what it carries: coordination between
 * agents that are running right now.
 */

import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { atomicWriteFile } from './atomic-write.ts'
import { sliceBytes } from './output-guard.ts'

/** One agent reachable on the bus. `id` is unique for the life of the bus; `name` is the
 * agent definition's name and may repeat (two scouts are two members). */
export interface BusMember {
  id: string
  name: string
  /** Subagent hops below the root session: 0 for the root, 1 for its children. */
  depth: number
  pid: number
  startedAt: number
}

/** One delivered message. `id` is its file name, stable across readers. */
export interface BusMessage {
  id: string
  from: string
  fromName: string
  to: string
  text: string
  at: number
}

const MEMBERS_DIR = 'members'
const INBOX_DIR = 'inbox'
const MESSAGE_SUFFIX = '.json'
/** A message is coordination, not an artifact: cap it so a runaway agent cannot fill a
 * peer's context (or the disk) in one send. */
export const MAX_MESSAGE_BYTES = 16 * 1024
/** Unread messages returned by one read, so a flood cannot land in one turn. */
export const MAX_UNREAD_PER_READ = 20
/** Buses older than this are pruned when a new one is created. */
export const BUS_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** A path segment that cannot escape the bus directory. Member ids are generated here,
 * but `to` targets and env values cross a process boundary, so every segment is checked. */
function safeSegment(value: string): string {
  const cleaned = value.replace(/[^\w.-]+/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..' || /^\.+$/.test(cleaned)) {
    throw new Error(`agent bus: unsafe id "${value}"`)
  }
  return cleaned
}

function membersDir(root: string): string {
  return path.join(root, MEMBERS_DIR)
}

function inboxDir(root: string): string {
  return path.join(root, INBOX_DIR)
}

/** Create (or adopt) a bus directory and its two subtrees. */
export function createAgentBus(root: string): string {
  // Owner-only: peer agents run as this user, but the bus lives in a shared temp directory
  // and message bodies are coordination, not public.
  fs.mkdirSync(membersDir(root), { recursive: true, mode: 0o700 })
  fs.mkdirSync(inboxDir(root), { recursive: true, mode: 0o700 })
  return root
}

/** A fresh bus id under `base`, pruned of buses older than `maxAgeMs` first. */
export function newAgentBusRoot(base: string, maxAgeMs: number = BUS_MAX_AGE_MS): string {
  fs.mkdirSync(base, { recursive: true, mode: 0o700 })
  pruneAgentBuses(base, maxAgeMs)
  const root = path.join(base, `${Date.now()}-${randomUUID().slice(0, 8)}`)
  return createAgentBus(root)
}

/** Remove bus directories under `base` whose last write is older than `maxAgeMs`.
 * Best effort: a directory that vanished between the listing and the removal is fine. */
export function pruneAgentBuses(base: string, maxAgeMs: number = BUS_MAX_AGE_MS): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(base, { withFileTypes: true })
  } catch {
    return
  }
  const cutoff = Date.now() - maxAgeMs
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(base, entry.name)
    try {
      if (fs.statSync(dir).mtimeMs >= cutoff) continue
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* another process is pruning it, or it is not ours */
    }
  }
}

/** Register a member so peers can address it. Re-registering the same id overwrites the
 * record, which is what a resumed run wants. */
export function joinAgentBus(root: string, member: Omit<BusMember, 'startedAt'> & { startedAt?: number }): BusMember {
  createAgentBus(root)
  const record: BusMember = { ...member, id: safeSegment(member.id), startedAt: member.startedAt ?? Date.now() }
  atomicWriteFile(path.join(membersDir(root), `${record.id}${MESSAGE_SUFFIX}`), JSON.stringify(record), { mode: 0o600 })
  fs.mkdirSync(path.join(inboxDir(root), record.id), { recursive: true, mode: 0o700 })
  return record
}

/** Drop a member and whatever is still unread for it. The root's `parent` member is
 * registered for the session's life and never left by a child. */
export function leaveAgentBus(root: string, id: string): void {
  const safe = safeSegment(id)
  try {
    fs.rmSync(path.join(membersDir(root), `${safe}${MESSAGE_SUFFIX}`), { force: true })
  } catch {
    /* already gone */
  }
  try {
    fs.rmSync(path.join(inboxDir(root), safe), { recursive: true, force: true })
  } catch {
    /* already gone */
  }
}

/** Every member currently registered, ordered by registration time. A member file that
 * is unreadable (a torn write from a killed process) is skipped, not fatal. */
export function listBusMembers(root: string): BusMember[] {
  let names: string[]
  try {
    names = fs.readdirSync(membersDir(root))
  } catch {
    return []
  }
  const members: BusMember[] = []
  for (const name of names) {
    if (!name.endsWith(MESSAGE_SUFFIX)) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(membersDir(root), name), 'utf-8')) as Partial<BusMember>
      if (typeof parsed.id !== 'string' || typeof parsed.name !== 'string') continue
      members.push({
        id: parsed.id,
        name: parsed.name,
        depth: typeof parsed.depth === 'number' ? parsed.depth : 0,
        pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
        startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
      })
    } catch {}
  }
  return members.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
}

/** The members a `to` target names. Accepts an exact id, an agent name, `parent`, or
 * `all` (everyone but the sender). Matching never becomes a path: only a registered
 * member's own id is used to reach an inbox. */
export function resolveBusRecipients(root: string, to: string, from: string): BusMember[] {
  const members = listBusMembers(root)
  const target = to.trim()
  if (!target) return []
  if (target.toLowerCase() === 'all' || target === '*') return members.filter((member) => member.id !== from)
  const byId = members.find((member) => member.id === target)
  if (byId) return [byId]
  const byName = members.filter((member) => member.name.toLowerCase() === target.toLowerCase() && member.id !== from)
  if (byName.length > 0) {
    // Several agents can share a name: the most recently started one is the peer a
    // caller who did not pass an id most likely means.
    return [byName[byName.length - 1]]
  }
  return []
}

/** Send one message to every recipient `to` resolves to, returning the copies written. */
export function sendBusMessage(root: string, message: { from: BusMember; to: string; text: string }): BusMessage[] {
  const recipients = resolveBusRecipients(root, message.to, message.from.id)
  if (recipients.length === 0) return []
  const text = Buffer.byteLength(message.text, 'utf-8') <= MAX_MESSAGE_BYTES ? message.text : `${sliceBytes(message.text, MAX_MESSAGE_BYTES)}\n\n[truncated: message exceeded ${MAX_MESSAGE_BYTES} bytes]`
  const at = Date.now()
  const delivered: BusMessage[] = []
  for (const recipient of recipients) {
    const id = `${String(at).padStart(13, '0')}-${randomUUID().slice(0, 8)}`
    const payload: BusMessage = { id, from: message.from.id, fromName: message.from.name, to: recipient.id, text, at }
    const dir = path.join(inboxDir(root), safeSegment(recipient.id))
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    atomicWriteFile(path.join(dir, `${id}${MESSAGE_SUFFIX}`), JSON.stringify(payload), { mode: 0o600 })
    delivered.push(payload)
  }
  return delivered
}

/** One stored message, or undefined for a file that is not a message. A torn write from a
 * killed sender is skipped instead of failing the read. */
function parseStoredMessage(fileName: string, recipient: string, raw: string): BusMessage | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<BusMessage>
    if (typeof parsed.from !== 'string' || typeof parsed.text !== 'string') return undefined
    return {
      id: fileName.slice(0, -MESSAGE_SUFFIX.length),
      from: parsed.from,
      fromName: typeof parsed.fromName === 'string' ? parsed.fromName : parsed.from,
      to: typeof parsed.to === 'string' ? parsed.to : recipient,
      text: parsed.text,
      at: typeof parsed.at === 'number' ? parsed.at : 0,
    }
  } catch {
    return undefined
  }
}

/** Messages for `id` not in `seen` yet, oldest first. Every file examined is added to
 * `seen`, including an unreadable one, so a corrupt file cannot be retried forever. */
export function readBusInbox(root: string, id: string, seen: Set<string>): BusMessage[] {
  const dir = path.join(inboxDir(root), safeSegment(id))
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const unread: BusMessage[] = []
  for (const name of names.sort()) {
    if (!name.endsWith(MESSAGE_SUFFIX) || seen.has(name)) continue
    seen.add(name)
    const message = parseStoredMessage(name, id, fs.readFileSync(path.join(dir, name), 'utf-8'))
    if (message) unread.push(message)
    if (unread.length >= MAX_UNREAD_PER_READ) break
  }
  return unread
}

/** Resolve once `id` has unread messages or the timeout elapses, whichever comes first.
 * An already-queued message returns on the first pass. `signal` ends the wait early. */
export function awaitBusMessage(root: string, id: string, seen: Set<string>, timeoutMs: number, signal?: AbortSignal): Promise<BusMessage[]> {
  const pollMs = 200
  const deadline = Date.now() + Math.max(0, timeoutMs)
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (messages: BusMessage[]): void => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(messages)
    }
    const onAbort = (): void => finish([])
    if (signal?.aborted) {
      finish([])
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const tick = (): void => {
      const messages = readBusInbox(root, id, seen)
      if (messages.length > 0 || Date.now() >= deadline) {
        finish(messages)
        return
      }
      timer = setTimeout(tick, Math.min(pollMs, Math.max(0, deadline - Date.now())))
    }
    tick()
  })
}
