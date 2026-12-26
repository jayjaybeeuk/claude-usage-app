/** Responses that arrive after logout belong to the old login and are dropped. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { backend, bootApp, flush, sampleUsage, type Backend } from './backend'

const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement

/** Hold every call to `cmd` until the returned function is called. */
function hold(b: Backend, cmd: string): () => void {
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const invoke = b.invoke
  b.invoke = async (name, args) => {
    const result = invoke(name, args)
    if (name === cmd) {
      result.catch(() => {}) // observed after the gate opens
      await gate
    }
    return result
  }
  return release
}

async function bootLoggedIn(): Promise<Backend> {
  const b = backend()
  b.state.credentials = { sessionKey: 'sk', organizationId: 'org' }
  b.state.usageData = sampleUsage()
  await bootApp()
  await flush(40)
  expect(el('mainContent').style.display).toBe('block')
  return b
}

describe('logging out while a refresh is in flight', () => {
  afterEach(() => vi.useRealTimers())

  it.each([
    ['succeeds', null],
    ['fails', 'Request timeout'],
  ])('stays on the login screen when the refresh %s', async (_name, error) => {
    const b = await bootLoggedIn()
    b.state.cachedUsage = { data: sampleUsage(), timestamp: Date.now() }
    b.state.usageError = error
    const release = hold(b, 'fetch_usage_data')
    el('refreshBtn').click()
    await flush(10)

    el('logoutBtn').click()
    await flush(10)
    const trayUpdates = b.callsFor('update_tray_usage').length
    release()
    await flush(40)

    expect(el('loginContainer').style.display).not.toBe('none')
    expect(el('mainContent').style.display).toBe('none')
    expect(b.callsFor('update_tray_usage').length).toBe(trayUpdates)
  })

  it('stops the offline retry', async () => {
    vi.useFakeTimers()
    const b = backend()
    b.state.credentials = { sessionKey: 'sk', organizationId: 'org' }
    b.state.usageData = sampleUsage()
    b.state.cachedUsage = { data: sampleUsage(), timestamp: Date.now() }
    b.state.usageError = 'Request timeout'
    await import('../app')
    await vi.advanceTimersByTimeAsync(100)
    expect(el('statusText').textContent).toContain('Offline')

    el('logoutBtn').click()
    await vi.advanceTimersByTimeAsync(100)
    const before = b.callsFor('fetch_usage_data').length
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(b.callsFor('fetch_usage_data').length).toBe(before)
  })
})
