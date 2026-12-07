import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderElement, SessionContextBreakdown } from 'claude-code'

const SURFACES = ['terminal', 'desktop'] as const
// Stands in for whatever the engine draws there: '? for shortcuts', the mode pills.
const HINT = '? for shortcuts   \u23f5\u23f5 bypass permissions on'

type Fake = {
  /** Input tokens of the last response; undefined before the first one. */
  tokens: number | undefined
  /** The model's window, the status line's `context_window_size`. */
  modelWindow?: number
  /** The compaction window /context measures against; null for no breakdown. */
  compactionWindow?: number | null
}

/**
 * The engine's floor: nothing sits beneath the plugin unless the test puts it there.
 * Counts the breakdown reads, so a test can check the window is read once.
 */
function engine(on: On, fake: Fake): { breakdownReads: () => number } {
  const modelWindow = fake.modelWindow ?? 200000
  const compactionWindow = fake.compactionWindow === undefined ? modelWindow : fake.compactionWindow
  let reads = 0
  on('session.usage', ($, e) => {
    const percent = fake.tokens === undefined ? undefined : Math.round((fake.tokens / modelWindow) * 100)
    const breakdown =
      e?.breakdown && compactionWindow !== null
        ? ({ rawMaxTokens: compactionWindow, maxTokens: compactionWindow } as unknown as SessionContextBreakdown)
        : undefined
    if (e?.breakdown) reads += 1
    return {
      value: {
        startedAt: 0,
        context: { tokens: fake.tokens, window: modelWindow, percent, ...(breakdown ? { breakdown } : {}) },
        rateLimits: [],
      },
    }
  })
  // The band is the plugin's to draw; the floor answers with an empty one, so a
  // test that expects no band asserts on this rather than on a refusal.
  on('ui.render', () => ({ type: 'Box', children: [] }))
  on('session.start', () => ({ cwd: '/tmp' }))
  on('turn.complete', () => ({ text: '' }))
  return { breakdownReads: () => reads }
}

/** Every Text string in the drawing, in order, so a test reads the band as shown. */
function texts(node: RenderElement): string[] {
  const out: string[] = []
  const walk = (n: unknown): void => {
    if (n === null || n === undefined || typeof n === 'boolean') return
    if (typeof n === 'string' || typeof n === 'number') return void out.push(String(n))
    if (Array.isArray(n)) return void n.forEach(walk)
    const el = n as { children?: unknown }
    if (el.children !== undefined) walk(el.children)
  }
  walk(node)
  return out
}

type Harness = Engine

async function mountWith($: Harness, on: On, fake: Fake, surface: typeof SURFACES[number] = 'terminal') {
  const floor = engine(on, fake)
  await $.session.start({ cwd: '/tmp', surface: null, isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'context-bar',
    surface,
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: HINT },
  })
  return { ui, floor }
}

/** A band at `percent` of a 200k window that is also the compaction window. */
async function bandAt($: Harness, on: On, percent: number | undefined, surface: typeof SURFACES[number]) {
  const { ui } = await mountWith($, on, { tokens: percent === undefined ? undefined : percent * 2000 }, surface)
  return ui
}

for (const surface of SURFACES) {
  test(`draws the bar and the percentage on ${surface}`, async ($, on) => {
    const ui = await bandAt($, on, 42, surface)
    const shown = texts(await ui.drawn()).join('')

    expect(shown).toContain('ctx')
    expect(shown).toContain('42%')
    expect(shown).toContain('█')
    expect(shown).toContain('░')
  })

  test(`stays quiet below the warn threshold on ${surface}`, async ($, on) => {
    const ui = await bandAt($, on, 59, surface)

    expect(texts(await ui.drawn()).join('')).not.toContain('/compact')
  })

  test(`recommends /compact from 60 percent on ${surface}`, async ($, on) => {
    const ui = await bandAt($, on, 60, surface)
    const shown = texts(await ui.drawn()).join('')

    expect(shown).toContain('→ /compact')
    expect(shown).not.toContain('compact now')
  })

  test(`urges /compact above 80 percent on ${surface}`, async ($, on) => {
    const ui = await bandAt($, on, 88, surface)

    expect(texts(await ui.drawn()).join('')).toContain('→ /compact now')
  })

  test(`draws nothing before the window has a reading on ${surface}`, async ($, on) => {
    const ui = await bandAt($, on, undefined, surface)
    const shown = texts(await ui.drawn()).join('')

    expect(shown).not.toContain('ctx')
    expect(shown).not.toContain('%')
  })

  test(`keeps the engine's own hint line on ${surface}`, async ($, on) => {
    const ui = await bandAt($, on, 72, surface)
    const shown = texts(await ui.drawn()).join('')

    expect(shown).toContain(HINT)
    expect(shown.indexOf(HINT)).toBeLessThan(shown.indexOf('ctx'))
  })
}

test('a subagent turn does not resample the session window', async ($, on) => {
  let calls = 0
  on('session.usage', () => {
    calls += 1
    return { value: { startedAt: 0, context: { tokens: 84000, window: 200000, percent: 42 }, rateLimits: [] } }
  })
  on('session.start', () => ({ cwd: '/tmp' }))
  on('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/tmp', surface: null, isInteractive: true })
  const afterStart = calls

  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'sub-1', reason: 'answer' })

  expect(calls).toBe(afterStart)
})

test('measures against the compaction window, as /context does', async ($, on) => {
  // 218k tokens: 22% of a 1M model window, 55% of a 400k compaction window.
  const { ui } = await mountWith($, on, { tokens: 218000, modelWindow: 1000000, compactionWindow: 400000 })
  const shown = texts(await ui.drawn()).join('')

  expect(shown).toContain('55%')
  expect(shown).not.toContain('22%')
})

test('warns before auto-compact on a large model window', async ($, on) => {
  // 340k of a 1M model window is 34%, calm; of a 400k compaction window, 85%.
  const { ui } = await mountWith($, on, { tokens: 340000, modelWindow: 1000000, compactionWindow: 400000 })

  expect(texts(await ui.drawn()).join('')).toContain('→ /compact now')
})

test('falls back to the model window when there is no breakdown', async ($, on) => {
  const { ui } = await mountWith($, on, { tokens: 218000, modelWindow: 1000000, compactionWindow: null })

  expect(texts(await ui.drawn()).join('')).toContain('22%')
})

test('reads the compaction window once per model window', async ($, on) => {
  const { floor } = await mountWith($, on, { tokens: 100000, modelWindow: 1000000, compactionWindow: 400000 })
  const afterStart = floor.breakdownReads()

  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })

  expect(afterStart).toBe(1)
  expect(floor.breakdownReads()).toBe(1)
})
