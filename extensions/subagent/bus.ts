/**
 * The live agent bus: how a session and the subagents under it message each other.
 *
 * A child runs as its own `pi` process, so a message cannot be handed over in memory.
 * It goes through the file bus in internal/agent-bus.ts instead: the sender writes one
 * file per recipient, the recipient polls its inbox and has each message delivered as a
 * steering user message, which lands between tool calls of the turn it is running.
 *
 * Delivery is push, not pull: an agent does not have to ask for messages. `agent_message`
 * exists for the three things push cannot do — send, list peers, and wait for a reply —
 * and for draining what the poller has already seen.
 *
 * Membership rides in the environment, which is the one channel a grandchild inherits:
 * PI_CODE_AGENT_BUS_DIR, PI_CODE_AGENT_ID, PI_CODE_AGENT_NAME and PI_CODE_SUBAGENT_DEPTH.
 * A child whose toolset excludes `agent_message` is not given the bus at all: it could
 * receive messages it has no way to answer.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'

import { awaitBusMessage, type BusMember, type BusMessage, joinAgentBus, leaveAgentBus, listBusMembers, newAgentBusRoot, readBusInbox, sendBusMessage } from '../internal/agent-bus.ts'
import { sharedSlot } from '../internal/shared-slot.ts'
import type { AgentConfig } from './agents.ts'
import { MAX_SUBAGENT_DEPTH } from './limits.ts'

export const BUS_DIR_ENV = 'PI_CODE_AGENT_BUS_DIR'
export const AGENT_ID_ENV = 'PI_CODE_AGENT_ID'
export const AGENT_NAME_ENV = 'PI_CODE_AGENT_NAME'
export const AGENT_DEPTH_ENV = 'PI_CODE_SUBAGENT_DEPTH'
/** `off` disables the bus for a whole process tree. Set by the test suite, where a bus
 * would add a prompt section and spawn env to assertions about neither. */
export const BUS_ENV = 'PI_CODE_AGENT_BUS'
/** The root session's member id. It is a fixed name so a child can address its parent
 * without first listing the bus. */
export const ROOT_AGENT_ID = 'parent'
export const AGENT_MESSAGE_TOOL = 'agent_message'

/** One bus per process tree, under the OS temp directory, pruned by age. */
const BUS_BASE = path.join(os.tmpdir(), 'pi-code-agent-bus')
/** How often a member looks for new messages. Short enough to feel live, long enough
 * that a dozen members polling cost nothing. */
const POLL_INTERVAL_MS = 750
/** A single `wait` call cannot hold a child open longer than this. */
const MAX_WAIT_SECONDS = 120

const rootBus = sharedSlot<{ root: string }>('agent-bus-root')
const seenByMember = sharedSlot<Map<string, Set<string>>>('agent-bus-seen')

/** Whether the bus is on for this process. */
export function busEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BUS_ENV] !== 'off'
}

/** Subagent hops below the root session; 0 in the root itself. */
export function agentDepth(env: NodeJS.ProcessEnv = process.env): number {
  const depth = Number(env[AGENT_DEPTH_ENV] ?? '0')
  return Number.isFinite(depth) && depth > 0 ? Math.floor(depth) : 0
}

/** The bus this process belongs to, if it has one yet. */
export function currentBusRoot(): string | undefined {
  const root = process.env[BUS_DIR_ENV]
  return root && fs.existsSync(root) ? root : undefined
}

export function currentAgentId(): string {
  return process.env[AGENT_ID_ENV] || ROOT_AGENT_ID
}

export function currentAgentName(): string {
  return process.env[AGENT_NAME_ENV] || 'session'
}

/** Create this process's bus on first use; /new, /resume and /reload keep the same one so
 * a background child started earlier still has a parent to report to. */
export function ensureSessionBus(): string {
  const existing = rootBus.get()
  if (existing && fs.existsSync(existing.root)) return existing.root
  const root = newAgentBusRoot(BUS_BASE)
  rootBus.set({ root })
  return root
}

/** Whether a child spawned from this agent will have the `agent_message` tool. An
 * explicit allowlist that omits it (or a deny that names it) means no bus: the child
 * would receive messages it could never answer. */
export function childUsesBus(agent: AgentConfig): boolean {
  if (!busEnabled()) return false
  const fold = (name: string): string => name.toLowerCase().replaceAll('-', '_')
  const denied = (agent.disallowedTools ?? []).map(fold)
  if (denied.includes(AGENT_MESSAGE_TOOL) || denied.includes('*')) return false
  if (!agent.tools || agent.tools.length === 0) return true
  return agent.tools.map(fold).includes(AGENT_MESSAGE_TOOL)
}

/** Register this process on the bus at session start: the root as `parent`, a child
 * under the id its spawner already wrote into its environment. */
export function joinSessionBus(): { root: string; member: BusMember } | undefined {
  if (!busEnabled()) return undefined
  const root = process.env[BUS_DIR_ENV] ?? ensureSessionBus()
  process.env[BUS_DIR_ENV] = root
  process.env[AGENT_ID_ENV] ??= ROOT_AGENT_ID
  process.env[AGENT_NAME_ENV] ??= 'session'
  const id = currentAgentId()
  const existing = listBusMembers(root).find((member) => member.id === id)
  const member = joinAgentBus(root, {
    id,
    name: currentAgentName(),
    depth: agentDepth(),
    pid: process.pid,
    startedAt: existing?.startedAt,
  })
  return { root, member }
}

/** The env that makes a spawned child a member of this bus. Empty when the child has no
 * `agent_message` tool, and then it is not registered either. */
export function agentBusEnv(agent: AgentConfig, agentId: string): Record<string, string> {
  if (!agentId || !childUsesBus(agent)) return {}
  const root = process.env[BUS_DIR_ENV] ?? ensureSessionBus()
  const existing = listBusMembers(root).find((member) => member.id === agentId)
  joinAgentBus(root, { id: agentId, name: agent.name, depth: agentDepth() + 1, pid: 0, startedAt: existing?.startedAt })
  return {
    [BUS_DIR_ENV]: root,
    [AGENT_ID_ENV]: agentId,
    [AGENT_NAME_ENV]: agent.name,
  }
}

/** Remove a finished child from the bus; its inbox goes with it. */
export function leaveAgent(agentId: string): void {
  // A child has the dir in its env; the root that spawned it has it in the slot (and in
  // its env once session_start ran). Falling back to the slot keeps the member from
  // lingering when a session never reached session_start, as in a unit test.
  const root = currentBusRoot() ?? rootBus.get()?.root
  if (!root) return
  leaveAgentBus(root, agentId)
}

/** The prompt section that tells a child it is a member and how to reach its peers, or
 * an empty string when the bus does not apply to it. */
export function agentBusPromptSection(agent: AgentConfig, agentId: string): string {
  if (!agentId || !childUsesBus(agent)) return ''
  const root = process.env[BUS_DIR_ENV] ?? ensureSessionBus()
  const peers = listBusMembers(root).filter((member) => member.id !== agentId)
  const peerLines = peers.length > 0 ? peers.map((member) => `- ${member.id} (agent ${member.name}, depth ${member.depth})`).join('\n') : '- (none yet; use agent_message {members: true} once siblings start)'
  return [
    '## Agent bus',
    `You are \`${agentId}\` on a shared message bus with the session and any other running agents.`,
    'Peers you can reach right now:',
    peerLines,
    'Send with `agent_message` {to, text}. `to` is an agent id, an agent name, "parent" for the session that spawned you, or "all".',
    'Incoming messages arrive on their own as user messages between your tool calls, so you do not need to poll.',
    'If your next step depends on a peer, send your message and call `agent_message` {wait: 60} to hold the turn until a reply lands; the reply comes back from that call.',
    `You are ${agentDepth()} subagent level(s) below the session; agents may nest ${MAX_SUBAGENT_DEPTH} levels deep, so spawn a child only if the remaining budget covers what that child will need to do itself.`,
  ].join('\n')
}

/** Render one batch of incoming messages for delivery. */
export function formatIncoming(messages: BusMessage[]): string {
  const lines = messages.map((message) => `[agent message from ${message.from} (${message.fromName})] ${message.text}`)
  const senders = [...new Set(messages.map((message) => message.from))]
  lines.push(`Reply with agent_message {to: "${senders[0]}", text: "..."}.`)
  return lines.join('\n\n')
}

function seenFor(root: string, id: string): Set<string> {
  const slot = seenByMember.get() ?? new Map<string, Set<string>>()
  seenByMember.set(slot)
  const key = `${root}\n${id}`
  const existing = slot.get(key)
  if (existing) return existing
  const fresh = new Set<string>()
  slot.set(key, fresh)
  return fresh
}

/** Deliver each new message as a steering user message until the returned function is
 * called. Started at session start, so the root receives replies too. */
export function startAgentBusPoller(pi: ExtensionAPI): () => void {
  let stopped = false
  const timer = setInterval(() => {
    if (stopped) return
    const root = currentBusRoot()
    if (!root) return
    const id = currentAgentId()
    const messages = readBusInbox(root, id, seenFor(root, id))
    if (messages.length === 0) return
    try {
      // steer: delivered at the end of the current assistant turn, between tool calls,
      // so a peer's answer reaches the model while it is still working.
      pi.sendMessage({ customType: 'agent-message', content: formatIncoming(messages), display: true }, { deliverAs: 'steer', triggerTurn: true })
    } catch {
      // The session was replaced and this instance's pi throws. The messages were
      // already consumed; a new session has its own bus inbox, so they are lost with
      // the turn they belonged to.
    }
  }, POLL_INTERVAL_MS)
  // Never hold the process open: a child that finished its turn must still exit.
  timer.unref?.()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

export const AgentMessageParams = Type.Object({
  to: Type.Optional(Type.String({ description: 'Recipient: an agent id, an agent name, "parent", or "all".' })),
  text: Type.Optional(Type.String({ description: 'Message text. Required when sending.' })),
  wait: Type.Optional(Type.Number({ description: 'Seconds to block waiting for a reply after sending (max 120).' })),
  members: Type.Optional(Type.Boolean({ description: 'Set true to list the agents currently reachable on the bus.' })),
  inbox: Type.Optional(Type.Boolean({ description: 'Set true to drain messages that have not been delivered yet.' })),
})

export type AgentMessageParamsStatic = Static<typeof AgentMessageParams>

interface AgentMessageDetails {
  action: 'send' | 'wait' | 'members' | 'inbox'
  deliveredTo?: string[]
  messages?: Array<{ from: string; fromName: string; text: string }>
  error?: string
}

type AgentMessageResult = { content: Array<{ type: 'text'; text: string }>; details: AgentMessageDetails }

function textResult(text: string, details: AgentMessageDetails): AgentMessageResult {
  return { content: [{ type: 'text', text }], details }
}

function memberLine(member: BusMember): string {
  return `- ${member.id} (agent ${member.name}, depth ${member.depth})`
}

function memberListText(root: string, selfId: string): string {
  const members = listBusMembers(root)
  if (members.length === 0) return 'No agents are on the bus.'
  const lines = members.map((member) => (member.id === selfId ? `${memberLine(member)} [you]` : memberLine(member)))
  return `Agents on the bus:\n${lines.join('\n')}`
}

/** Resolve this process's membership, registering it if the bus record is missing (a
 * pruned bus, or a spawner that wrote the env but not the record). */
function selfMember(root: string): BusMember {
  const id = currentAgentId()
  const existing = listBusMembers(root).find((member) => member.id === id)
  return joinAgentBus(root, { id, name: currentAgentName(), depth: agentDepth(), pid: process.pid, startedAt: existing?.startedAt })
}

function messageDetails(message: BusMessage): { from: string; fromName: string; text: string } {
  return { from: message.from, fromName: message.fromName, text: message.text }
}

/** Send when the call carries text. A refusal is returned at once; a delivery is recorded
 * and the chain continues, so an accompanying wait can return the reply together with it. */
function sendPart(root: string, self: BusMember, params: AgentMessageParamsStatic, deliveredTo: string[]): AgentMessageResult | undefined {
  if (params.text === undefined) return undefined
  if (!params.to) return textResult('agent_message: `to` is required when sending text.', { action: 'send', error: 'missing-target' })
  const delivered = sendBusMessage(root, { from: self, to: params.to, text: params.text })
  if (delivered.length === 0) return textResult(`agent_message: no running agent matches "${params.to}".\n\n${memberListText(root, self.id)}`, { action: 'send', error: 'unknown-target' })
  deliveredTo.push(...delivered.map((message) => message.to))
  return undefined
}

/** Hold the turn for a reply after an optional send; undefined when no wait was asked. */
async function waitPart(root: string, self: BusMember, params: AgentMessageParamsStatic, deliveredTo: string[], signal?: AbortSignal): Promise<AgentMessageResult | undefined> {
  if (params.wait === undefined) return undefined
  const seconds = Math.min(MAX_WAIT_SECONDS, Math.max(1, params.wait))
  const messages = await awaitBusMessage(root, self.id, seenFor(root, self.id), seconds * 1000, signal)
  const sent = deliveredTo.length > 0 ? `Delivered to ${deliveredTo.join(', ')}.\n\n` : ''
  const body = messages.length > 0 ? formatIncoming(messages) : `No message arrived within ${seconds}s.`
  return textResult(`${sent}${body}`, { action: 'wait', deliveredTo, messages: messages.map(messageDetails) })
}

/** List peers when the call asks for members. */
function membersPart(root: string, self: BusMember, params: AgentMessageParamsStatic): AgentMessageResult | undefined {
  if (!params.members || params.text !== undefined) return undefined
  return textResult(memberListText(root, self.id), { action: 'members' })
}

/** The default action: drain what the poller has not delivered yet. */
function inboxPart(root: string, self: BusMember, params: AgentMessageParamsStatic): AgentMessageResult | undefined {
  if (params.text !== undefined) return undefined
  const messages = readBusInbox(root, self.id, seenFor(root, self.id))
  const body = messages.length > 0 ? formatIncoming(messages) : 'No undelivered messages.'
  return textResult(body, { action: 'inbox', messages: messages.map(messageDetails) })
}

/** One call, in the order the parameters imply: send, then wait, then list, then drain. */
async function handleAgentMessage(params: AgentMessageParamsStatic, signal?: AbortSignal): Promise<AgentMessageResult> {
  const root = currentBusRoot()
  if (!root) {
    return textResult('No agent bus is active in this session. Spawn a subagent first; the bus is created with the first child and lives for the session.', { action: 'members', error: 'no-bus' })
  }
  const self = selfMember(root)
  const deliveredTo: string[] = []
  return sendPart(root, self, params, deliveredTo) ?? (await waitPart(root, self, params, deliveredTo, signal)) ?? membersPart(root, self, params) ?? inboxPart(root, self, params) ?? textResult(`Delivered to ${deliveredTo.join(', ')}.`, { action: 'send', deliveredTo })
}

/** The `agent_message` tool. Registered in every session; in a session with no bus and
 * no agents it explains how one starts. */
export function registerAgentMessageTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: AGENT_MESSAGE_TOOL,
    label: 'Agent message',
    description:
      'Message another running agent on the shared bus. Agents you spawn with the subagent tool, and the agent that spawned you, are reachable while they run. Send with {to, text}; list peers with {members: true}; drain undelivered messages with {inbox: true}; hold the turn for a reply with {wait: seconds} (combine with to+text to send and wait in one call). Incoming messages are also delivered on their own between tool calls.',
    parameters: AgentMessageParams,

    async execute(_toolCallId, params, signal): Promise<AgentMessageResult> /* NOSONAR typescript:S7503 - pi types a tool execute as returning a Promise */ {
      return handleAgentMessage(params, signal)
    },
  })
}
