import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createAgentBus, joinAgentBus, listBusMembers, sendBusMessage } from '../extensions/internal/agent-bus.ts'
import type { AgentConfig } from '../extensions/subagent/agents.ts'
import { AGENT_DEPTH_ENV, AGENT_ID_ENV, AGENT_MESSAGE_TOOL, AGENT_NAME_ENV, agentBusEnv, agentBusPromptSection, BUS_DIR_ENV, BUS_ENV, childUsesBus, currentBusRoot, formatIncoming, joinSessionBus, leaveAgent, registerAgentMessageTool, startAgentBusPoller } from '../extensions/subagent/bus.ts'
import { childPromptBody } from '../extensions/subagent/child.ts'

type Execute = (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text: string }>; details: { action: string; error?: string; deliveredTo?: string[] } }>
type Tool = { name: string; execute: Execute; description: string }

const agent = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({ name: 'worker', description: 'does work', systemPrompt: 'You work.', source: 'user', filePath: '/agents/worker.md', ...overrides })

interface Harness {
  tool: Tool
  sent: Array<{ message: { customType: string; content: string }; options: Record<string, unknown> }>
}

/** A stub `pi` that captures the registered tool and delivered messages. */
const harness = (): Harness => {
  const tools = new Map<string, Tool>()
  const sent: Harness['sent'] = []
  const pi = {
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    sendMessage: (message: Harness['sent'][number]['message'], options: Record<string, unknown>) => sent.push({ message, options }),
  }
  registerAgentMessageTool(pi as never)
  const tool = tools.get(AGENT_MESSAGE_TOOL)
  if (!tool) throw new Error('agent_message was not registered')
  return { tool, sent }
}

let busDir: string

beforeEach(() => {
  busDir = createAgentBus(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-bus-test-')), 'bus'))
  process.env[BUS_ENV] = 'on'
  process.env[BUS_DIR_ENV] = busDir
  process.env[AGENT_ID_ENV] = 'parent'
  process.env[AGENT_NAME_ENV] = 'session'
  process.env[AGENT_DEPTH_ENV] = '0'
})

describe('bus membership', () => {
  it('is off when the switch says so, whatever the agent allows', () => {
    process.env[BUS_ENV] = 'off'
    expect(childUsesBus(agent())).toBe(false)
    expect(agentBusEnv(agent(), 'worker-1')).toEqual({})
    expect(agentBusPromptSection(agent(), 'worker-1')).toBe('')
  })

  it('registers a child one level below its spawner', () => {
    process.env[AGENT_DEPTH_ENV] = '2'
    const env = agentBusEnv(agent(), 'worker-abc')

    expect(env[BUS_DIR_ENV]).toBe(busDir)
    expect(env[AGENT_ID_ENV]).toBe('worker-abc')
    expect(env[AGENT_NAME_ENV]).toBe('worker')
    expect(listBusMembers(busDir).find((m) => m.id === 'worker-abc')).toMatchObject({ name: 'worker', depth: 3 })
  })

  it('leaves a bus member out when its toolset excludes agent_message', () => {
    const pinned = agent({ tools: ['read', 'bash'] })
    expect(childUsesBus(pinned)).toBe(false)
    expect(agentBusEnv(pinned, 'worker-abc')).toEqual({})
    expect(listBusMembers(busDir).some((m) => m.id === 'worker-abc')).toBe(false)

    expect(childUsesBus(agent({ tools: ['read', 'agent_message'] }))).toBe(true)
    expect(childUsesBus(agent({ disallowedTools: ['agent_message'] }))).toBe(false)
  })

  it('joins the session as parent and leaves a child on request', () => {
    const joined = joinSessionBus()

    expect(joined?.member).toMatchObject({ id: 'parent', name: 'session', depth: 0, pid: process.pid })
    agentBusEnv(agent(), 'worker-abc')
    leaveAgent('worker-abc')
    expect(listBusMembers(busDir).map((m) => m.id)).toEqual(['parent'])
  })

  it('takes the bus from the environment before creating one', () => {
    expect(currentBusRoot()).toBe(busDir)
  })
})

describe('bus prompt section', () => {
  it('names the child, its peers and the tool that reaches them', () => {
    joinAgentBus(busDir, { id: 'parent', name: 'session', depth: 0, pid: 1 })
    joinAgentBus(busDir, { id: 'reviewer-x', name: 'reviewer', depth: 1, pid: 1 })
    process.env[AGENT_DEPTH_ENV] = '1'

    const section = agentBusPromptSection(agent(), 'worker-abc')

    expect(section).toContain('You are `worker-abc`')
    expect(section).toContain('parent (agent session, depth 0)')
    expect(section).toContain('reviewer-x (agent reviewer, depth 1)')
    expect(section).toContain('agent_message')
    expect(section).toContain('1 subagent level(s) below the session')
  })

  it('is appended to the child system prompt after the agent body', () => {
    const body = childPromptBody(agent(), [], undefined, '## Agent bus\nYou are `worker-1`.')

    expect(body.startsWith('You work.')).toBe(true)
    expect(body).toContain('## Agent bus')
  })

  it('formats a delivery with the sender and the reply call', () => {
    const text = formatIncoming([{ id: 'm1', from: 'reviewer-x', fromName: 'reviewer', to: 'worker-abc', text: 'found it', at: 1 }])

    expect(text).toContain('[agent message from reviewer-x (reviewer)] found it')
    expect(text).toContain('agent_message {to: "reviewer-x", text: "..."}')
  })
})

describe('agent_message tool', () => {
  it('explains that no bus exists yet', async () => {
    delete process.env[BUS_DIR_ENV]
    const { tool } = harness()

    const result = await tool.execute('c1', { to: 'all', text: 'x' })

    expect(result.content[0].text).toContain('No agent bus is active')
    expect(result.details.error).toBe('no-bus')
  })

  it('delivers to a peer and lists who is reachable', async () => {
    joinSessionBus()
    joinAgentBus(busDir, { id: 'scout-a', name: 'scout', depth: 1, pid: 1 })
    const { tool } = harness()

    const sent = await tool.execute('c1', { to: 'scout-a', text: 'start with the parser' })
    expect(sent.content[0].text).toBe('Delivered to scout-a.')
    expect(sent.details.deliveredTo).toEqual(['scout-a'])

    const members = await tool.execute('c2', { members: true })
    expect(members.content[0].text).toContain('parent (agent session, depth 0) [you]')
    expect(members.content[0].text).toContain('scout-a (agent scout, depth 1)')
  })

  it('refuses an unknown target and names the peers', async () => {
    joinSessionBus()
    const { tool } = harness()

    const result = await tool.execute('c1', { to: 'ghost', text: 'x' })

    expect(result.content[0].text).toContain('no running agent matches "ghost"')
    expect(result.content[0].text).toContain('parent (agent session, depth 0) [you]')
    expect(result.details.error).toBe('unknown-target')
  })

  it('drains undelivered messages once', async () => {
    joinSessionBus()
    const peer = joinAgentBus(busDir, { id: 'scout-a', name: 'scout', depth: 1, pid: 1 })
    sendBusMessage(busDir, { from: peer, to: 'parent', text: 'done with the parser' })
    const { tool } = harness()

    const first = await tool.execute('c1', {})
    expect(first.content[0].text).toContain('[agent message from scout-a (scout)] done with the parser')

    const second = await tool.execute('c2', {})
    expect(second.content[0].text).toBe('No undelivered messages.')
  })

  it('sends and waits for the reply in one call', async () => {
    joinSessionBus()
    const peer = joinAgentBus(busDir, { id: 'scout-a', name: 'scout', depth: 1, pid: 1 })
    const { tool } = harness()

    setTimeout(() => sendBusMessage(busDir, { from: peer, to: 'parent', text: 'answer: 42' }), 250)
    const result = await tool.execute('c1', { to: 'scout-a', text: 'what is it?', wait: 5 })

    expect(result.content[0].text).toContain('Delivered to scout-a.')
    expect(result.content[0].text).toContain('answer: 42')
    expect(result.details.action).toBe('wait')
  })

  it('reports a wait that timed out', async () => {
    joinSessionBus()
    const { tool } = harness()

    const result = await tool.execute('c1', { wait: 1 })

    expect(result.content[0].text).toBe('No message arrived within 1s.')
  })
})

describe('bus poller', () => {
  it('delivers a new message as a steering turn', async () => {
    joinSessionBus()
    const peer = joinAgentBus(busDir, { id: 'scout-a', name: 'scout', depth: 1, pid: 1 })
    sendBusMessage(busDir, { from: peer, to: 'parent', text: 'ping' })
    const sendMessage = vi.fn()
    const stop = startAgentBusPoller({ sendMessage } as never)

    try {
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled(), { timeout: 3000 })
    } finally {
      stop()
    }

    const [message, options] = sendMessage.mock.calls[0]
    expect(message.customType).toBe('agent-message')
    expect(message.content).toContain('ping')
    expect(options).toMatchObject({ deliverAs: 'steer', triggerTurn: true })
  })

  it('stops delivering after it is stopped', async () => {
    joinSessionBus()
    const sendMessage = vi.fn()
    const stop = startAgentBusPoller({ sendMessage } as never)
    stop()
    const peer = joinAgentBus(busDir, { id: 'scout-a', name: 'scout', depth: 1, pid: 1 })
    sendBusMessage(busDir, { from: peer, to: 'parent', text: 'late' })

    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(sendMessage).not.toHaveBeenCalled()
  })
})
