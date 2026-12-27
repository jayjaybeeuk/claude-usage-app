/** Guards against redundant network, IPC, timer and native-window work. */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { backend, bootApp, flush, futureIso, hold, sampleCodexUsage, sampleUsage, type Backend } from './backend'

const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement
const DAY = 24 * 60 * 60_000

function loggedIn(): Backend {
  const b = backend()
  b.state.credentials = { sessionKey: 'sk', organizationId: 'org-a' }
  b.state.usageData = sampleUsage()
  b.state.codexCredentials = { accessToken: 'tok' }
  b.state.codexUsageData = sampleCodexUsage()
  b.state.organizations = [{ id: 'org-a', name: 'A' }, { id: 'org-b', name: 'B' }]
  b.state.orgUsage = { 'org-b': { five_hour: { utilization: 7, resets_at: futureIso(3) } } }
  return b
}

describe('refresh cycle', () => {
  it('does not make Claude wait for Codex', async () => {
    const b = loggedIn()
    const release = hold(b, 'fetch_codex_usage')
    await bootApp()
    await flush(20)
    expect(el('sessionPercentage').textContent).toBe('42%')
    expect(b.callsFor('save_usage_history_entry')).toHaveLength(0)

    release()
    await flush(40)
    // The entry still pairs both services' figures from the same cycle
    expect(b.callsFor('save_usage_history_entry')).toMatchObject([{ entry: { session: 42, codexSession: 33 } }])
  })

  it('updates the tray once, with every source included', async () => {
    const b = loggedIn()
    await bootApp()
    await flush(60)
    expect(b.callsFor('update_tray_usage')).toMatchObject([
      { stats: { session: 42, codexSession: 33, orgs: [{ name: 'B', session: 7 }] } },
    ])
  })

  it('still refreshes Claude when Codex fails unexpectedly', async () => {
    const b = loggedIn()
    b.state.codexUsageError = 'boom'
    b.state.errors.get_cached_codex_usage = 'store unavailable'
    await bootApp()
    await flush(60)
    expect(el('sessionPercentage').textContent).toBe('42%')
    expect(b.callsFor('update_tray_usage')).toHaveLength(1)
  })

  it('does not record cached figures as new history while offline', async () => {
    const b = loggedIn()
    await bootApp()
    await flush(60)
    b.state.cachedUsage = { data: sampleUsage(), timestamp: Date.now() - 60_000 }
    b.state.usageError = 'Request timeout'
    b.emit('refresh-usage')
    await flush(60)
    expect(el('statusText').textContent).toContain('Offline')
    expect(b.callsFor('save_usage_history_entry')).toHaveLength(1)
  })

  it('only resizes the window when its height changes', async () => {
    const b = loggedIn()
    await bootApp()
    await flush(60)
    const before = b.callsFor('resize_window').length
    b.emit('refresh-usage')
    await flush(60)
    expect(b.callsFor('resize_window')).toHaveLength(before)

    const heights = b.callsFor('resize_window').map((c) => (c as { height: number }).height)
    heights.slice(1).forEach((height, i) => expect(height).not.toBe(heights[i]))
  })
})

describe('startup', () => {
  it('loads settings and credentials in parallel', async () => {
    const b = loggedIn()
    const release = hold(b, 'get_refresh_interval')
    await import('../app')
    await flush(10)
    for (const cmd of ['get_theme', 'get_background_hue', 'is_auto_start_supported', 'get_credentials']) {
      expect(b.callsFor(cmd), cmd).toHaveLength(1)
    }
    release()
    await flush(60)
    expect(el('mainContent').style.display).toBe('block')
  })

  it('loads nothing from other hosts', () => {
    const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf-8')
    const conf = fs.readFileSync(path.resolve(__dirname, '../../../src-tauri/tauri.conf.json'), 'utf-8')
    expect(html).not.toMatch(/<(link|script)[^>]+https?:/)
    expect(html + conf).not.toMatch(/googleapis|gstatic/)
  })
})

describe('usage history', () => {
  it('shares one 7-day request between charts drawn together', async () => {
    const b = loggedIn()
    b.state.history = [{ timestamp: Date.now() - 8 * DAY, session: 1, weekly: 1, sonnet: 0 }]
    await bootApp()
    await flush(60)
    el('graphToggleBtn').click()
    el('codexGraphToggleBtn').click()
    await flush(20)
    const reads = b.callsFor('get_usage_history') as Array<{ sinceTimestamp: number }>
    expect(reads).toHaveLength(1)
    expect(Math.abs(reads[0].sinceTimestamp - (Date.now() - 7 * DAY))).toBeLessThan(5_000)

    b.emit('refresh-usage')
    await flush(60)
    expect(reads).toHaveLength(2)
  })
})

describe('while hidden in the tray', () => {
  afterEach(() => vi.useRealTimers())

  async function bootWithFakeTimers(): Promise<Backend> {
    vi.useFakeTimers()
    const b = loggedIn()
    await import('../app')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(el('sessionTimeText').textContent).toBe('1h 59m')
    return b
  }

  it('pauses the countdowns and catches up when shown', async () => {
    const b = await bootWithFakeTimers()
    b.emit('window-visibility', false)
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    expect(el('sessionTimeText').textContent).toBe('1h 59m')
    expect(el('codexSessionTimeText').textContent).toBe('2h 59m')

    b.emit('window-visibility', true)
    expect(el('sessionTimeText').textContent).toBe('1h 56m')
    expect(el('codexSessionTimeText').textContent).toBe('2h 56m')
    expect(el('statusText').textContent).toBe('Refreshed 3 minutes ago')

    await vi.advanceTimersByTimeAsync(60_000)
    expect(el('sessionTimeText').textContent).toBe('1h 55m')
  })

  it('leaves no 1-second timer running, even after a background refresh', async () => {
    const b = await bootWithFakeTimers()
    b.emit('window-visibility', false)
    const before = b.callsFor('fetch_usage_data').length
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
    expect(b.callsFor('fetch_usage_data').length).toBe(before + 1) // tray stays current
    // auto-refresh interval + the wake-up for the next reset
    expect(vi.getTimerCount()).toBe(2)
  })

  it('still refreshes when a usage window resets', async () => {
    const b = loggedIn()
    vi.useFakeTimers()
    b.state.refreshInterval = 20
    b.state.usageData = { five_hour: { utilization: 99, resets_at: new Date(Date.now() + 60_000).toISOString() } }
    await import('../app')
    await vi.advanceTimersByTimeAsync(100)
    b.emit('window-visibility', false)
    const before = b.callsFor('fetch_usage_data').length
    b.state.usageData = sampleUsage()
    await vi.advanceTimersByTimeAsync(65_000)
    expect(b.callsFor('fetch_usage_data').length).toBe(before + 1)
    expect(b.callsFor('update_tray_usage').at(-1)).toMatchObject({ stats: { session: 42 } })
  })

  it('runs no ticker on the login screen', async () => {
    const b = await bootWithFakeTimers()
    b.emit('session-expired')
    expect(vi.getTimerCount()).toBe(0)
  })
})
