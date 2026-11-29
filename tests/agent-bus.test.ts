import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { awaitBusMessage, BUS_MAX_AGE_MS, createAgentBus, joinAgentBus, leaveAgentBus, listBusMembers, MAX_MESSAGE_BYTES, MAX_UNREAD_PER_READ, newAgentBusRoot, pruneAgentBuses, readBusInbox, resolveBusRecipients, sendBusMessage } from '../extensions/internal/agent-bus.ts'

const tempBase = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-test-'))

let base: string
let root: string

beforeEach(() => {
  base = tempBase()
  root = createAgentBus(path.join(base, 'bus'))
})

const join = (id: string, name = id, depth = 1) => joinAgentBus(root, { id, name, depth, pid: 1 })

describe('createAgentBus', () => {
  it('creates the members and inbox subtrees', () => {
    expect(fs.existsSync(path.join(root, 'members'))).toBe(true)
    expect(fs.existsSync(path.join(root, 'inbox'))).toBe(true)
  })

  it('names a new bus under the base and prunes old ones first', () => {
    const stale = createAgentBus(path.join(base, 'stale'))
    const old = Date.now() - BUS_MAX_AGE_MS - 60_000
    fs.utimesSync(stale, old / 1000, old / 1000)
    const fresh = newAgentBusRoot(base)
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
  })

  it('keeps a bus that is still young', () => {
    const young = createAgentBus(path.join(base, 'young'))
    pruneAgentBuses(base)
    expect(fs.existsSync(young)).toBe(true)
  })
})

describe('members', () => {
  it('lists members oldest first and skips an unreadable record', () => {
    joinAgentBus(root, { id: 'late', name: 'late', depth: 1, pid: 1, startedAt: 200 })
    joinAgentBus(root, { id: 'early', name: 'early', depth: 0, pid: 1, startedAt: 100 })
    fs.writeFileSync(path.join(root, 'members', 'torn.json'), '{not json')

    expect(listBusMembers(root).map((m) => m.id)).toEqual(['early', 'late'])
  })

  it('drops a member and its inbox on leave, keeping the peer inboxes', () => {
    join('a')
    join('b')
    sendBusMessage(root, { from: listBusMembers(root)[0], to: 'b', text: 'hi' })

    leaveAgentBus(root, 'b')

    expect(listBusMembers(root).map((m) => m.id)).toEqual(['a'])
    expect(fs.existsSync(path.join(root, 'inbox', 'b'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'inbox', 'a'))).toBe(true)
  })

  it('sanitizes an id so its record stays inside the bus directory', () => {
    const member = joinAgentBus(root, { id: '../escape', name: 'x', depth: 1, pid: 1 })
    expect(member.id).toBe('.._escape')
    expect(fs.existsSync(path.join(root, 'members', '.._escape.json'))).toBe(true)
  })

  it('rejects an id that sanitizes to a traversal segment', () => {
    expect(() => joinAgentBus(root, { id: '..', name: 'x', depth: 1, pid: 1 })).toThrow(/unsafe id/)
  })
})

describe('resolveBusRecipients', () => {
  const member = (id: string, name = id, startedAt = Date.now()) => joinAgentBus(root, { id, name, depth: 1, pid: 1, startedAt })

  it('matches an exact id', () => {
    member('scout-a')
    member('scout-b')
    expect(resolveBusRecipients(root, 'scout-b', 'parent').map((m) => m.id)).toEqual(['scout-b'])
  })

  it('matches an agent name to the most recently started one', () => {
    member('scout-old', 'scout', 1)
    member('scout-new', 'scout', 2)
    expect(resolveBusRecipients(root, 'scout', 'parent').map((m) => m.id)).toEqual(['scout-new'])
  })

  it('sends all to everyone but the sender', () => {
    member('parent', 'session')
    member('scout-a')
    member('scout-b')
    expect(resolveBusRecipients(root, 'all', 'parent').map((m) => m.id)).toEqual(['scout-a', 'scout-b'])
  })

  it('resolves nothing for an unknown target or an empty one', () => {
    member('scout-a')
    expect(resolveBusRecipients(root, 'nobody', 'parent')).toEqual([])
    expect(resolveBusRecipients(root, '   ', 'parent')).toEqual([])
  })
})

describe('send and read', () => {
  it('writes one file per recipient and reads it once', () => {
    const parent = joinAgentBus(root, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    join('scout-a')

    const delivered = sendBusMessage(root, { from: parent, to: 'scout-a', text: 'start with the parser' })
    expect(delivered).toHaveLength(1)
    expect(delivered[0].to).toBe('scout-a')

    const seen = new Set<string>()
    const first = readBusInbox(root, 'scout-a', seen)
    expect(first).toMatchObject([{ from: 'parent', fromName: 'session', to: 'scout-a', text: 'start with the parser' }])
    expect(readBusInbox(root, 'scout-a', seen)).toEqual([])
  })

  it('broadcasts to every member but the sender', () => {
    const parent = joinAgentBus(root, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    join('scout-a')
    join('scout-b')

    const delivered = sendBusMessage(root, { from: parent, to: 'all', text: 'stand down' })

    expect(delivered.map((m) => m.to).sort()).toEqual(['scout-a', 'scout-b'])
    expect(readBusInbox(root, 'parent', new Set())).toEqual([])
  })

  it('sends nothing to a target that is not on the bus', () => {
    const parent = joinAgentBus(root, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    expect(sendBusMessage(root, { from: parent, to: 'ghost', text: 'x' })).toEqual([])
  })

  it('caps a message at the byte budget and says so', () => {
    const parent = joinAgentBus(root, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    join('scout-a')

    sendBusMessage(root, { from: parent, to: 'scout-a', text: 'x'.repeat(MAX_MESSAGE_BYTES * 2) })
    const [message] = readBusInbox(root, 'scout-a', new Set())

    expect(Buffer.byteLength(message.text, 'utf-8')).toBeLessThan(MAX_MESSAGE_BYTES + 200)
    expect(message.text).toContain('[truncated: message exceeded')
  })

  it('stops one read at the per-turn cap and leaves the rest for the next', () => {
    const parent = joinAgentBus(root, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    join('scout-a')
    for (let i = 0; i < MAX_UNREAD_PER_READ + 5; i++) sendBusMessage(root, { from: parent, to: 'scout-a', text: `m${i}` })

    const seen = new Set<string>()
    expect(readBusInbox(root, 'scout-a', seen)).toHaveLength(MAX_UNREAD_PER_READ)
    expect(readBusInbox(root, 'scout-a', seen)).toHaveLength(5)
  })

  it('skips a torn message file without failing the read', () => {
    join('scout-a')
    fs.writeFileSync(path.join(root, 'inbox', 'scout-a', `${Date.now()}-broken.json`), '{nope')
    const parent = joinAgentBus(root, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    sendBusMessage(root, { from: parent, to: 'scout-a', text: 'real' })

    expect(readBusInbox(root, 'scout-a', new Set())).toMatchObject([{ text: 'real' }])
  })
})

describe('awaitBusMessage', () => {
  it('returns a queued message on the first pass', async () => {
    join('scout-a')
    const parent = joinAgentBus(root, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    sendBusMessage(root, { from: parent, to: 'scout-a', text: 'ready' })

    const messages = await awaitBusMessage(root, 'scout-a', new Set(), 1000)

    expect(messages.map((m) => m.text)).toEqual(['ready'])
  })

  it('returns a message that lands while waiting', async () => {
    join('scout-a')
    const parent = joinAgentBus(root, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    setTimeout(() => sendBusMessage(root, { from: parent, to: 'scout-a', text: 'later' }), 250)

    const messages = await awaitBusMessage(root, 'scout-a', new Set(), 3000)

    expect(messages.map((m) => m.text)).toEqual(['later'])
  })

  it('gives up at the timeout', async () => {
    join('scout-a')
    const started = Date.now()
    const messages = await awaitBusMessage(root, 'scout-a', new Set(), 300)
    expect(messages).toEqual([])
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
  })

  it('ends early when the signal aborts', async () => {
    join('scout-a')
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    expect(await awaitBusMessage(root, 'scout-a', new Set(), 5000, controller.signal)).toEqual([])
  })
})
