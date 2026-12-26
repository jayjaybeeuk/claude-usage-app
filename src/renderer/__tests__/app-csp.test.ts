/**
 * The page CSP (style-src without 'unsafe-inline') silently drops style="..."
 * attributes and <style> tags. happy-dom does not enforce CSP, so these tests
 * guard the markup itself and check that styles are applied from script.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { backend, bootApp, flush, futureIso, sampleUsage } from './backend'

const source = (file: string): string => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf-8')
const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement
const fillWidths = (id: string): string[] =>
  [...el(id).querySelectorAll<HTMLElement>('.progress-fill')].map((bar) => bar.style.width)

describe('styles under the content security policy', () => {
  it.each(['index.html', 'app.ts'])('%s has no inline styles', (file) => {
    expect(source(file)).not.toMatch(/\sstyle="|<style|createElement\('style'\)/)
  })

  it('sizes extra-row and additional-org bars from script', async () => {
    const b = backend()
    b.state.credentials = { sessionKey: 'sk', organizationId: 'org-a' }
    b.state.usageData = sampleUsage()
    b.state.organizations = [{ id: 'org-a', name: 'A' }, { id: 'org-b', name: 'B' }]
    b.state.orgUsage = {
      'org-b': {
        five_hour: { utilization: 12, resets_at: futureIso(3) },
        seven_day: { utilization: 130, resets_at: futureIso(48) },
      },
    }
    await bootApp()
    await flush(60)

    expect(fillWidths('extraOrgsSection')).toEqual(['12%', '100%'])
    expect(fillWidths('extraRows')).toEqual(['12%', '10%']) // opus, extra usage
  })

  it('starts with every optional panel hidden', async () => {
    await bootApp()
    for (const id of ['settingsOverlay', 'graphSection', 'pieSection', 'expandSection', 'mainContent']) {
      expect(el(id).style.display).toBe('none')
    }
    expect(document.querySelector('[data-initially-hidden]')).toBeNull()
  })
})
