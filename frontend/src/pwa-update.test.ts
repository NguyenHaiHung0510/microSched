import { describe, expect, it, vi } from 'vitest'
import { hasInSessionDrafts, hasUnsavedFormChanges, registerInSessionDraft } from './draft-baselines'
import { hasUnsentFeedback, safeAutomaticUpdate } from './pwa-update'

const clean = {dirty: false, composing: false, mutating: false, admitting: 0, storageReady: true, sending: false}
describe('automatic update boundary', () => {
  it('allows an idle verified app while a durable unsent queue may remain', () => { expect(safeAutomaticUpdate(clean)).toBe(true) })
  it.each([
    {dirty: true}, {composing: true}, {mutating: true}, {admitting: 1}, {storageReady: false}, {sending: true},
  ])('defers without clearing user state: %j', change => { expect(safeAutomaticUpdate({...clean, ...change})).toBe(false) })

  it('guards reload and PWA updates even when the originating screen has unmounted', () => {
    const target = new EventTarget()
    vi.stubGlobal('window', target)
    vi.stubGlobal('document', { querySelector: () => null })
    const changed = vi.fn()
    target.addEventListener('microsched:drafts-changed', changed)
    const first = registerInSessionDraft(), second = registerInSessionDraft()
    const reloadAllowed = () => {
      const event = new Event('beforeunload', { cancelable: true })
      Object.defineProperty(event, 'returnValue', { writable: true, value: false })
      return target.dispatchEvent(event)
    }
    try {
      first()
      expect(reloadAllowed()).toBe(false)
      expect(hasUnsavedFormChanges()).toBe(false)
      expect(safeAutomaticUpdate({ ...clean, dirty: hasInSessionDrafts() })).toBe(false)
      second()
      expect(reloadAllowed()).toBe(true)
      expect(safeAutomaticUpdate({ ...clean, dirty: hasInSessionDrafts() })).toBe(true)
      expect(changed).toHaveBeenCalledTimes(4)
    } finally {
      first()
      second()
      vi.unstubAllGlobals()
    }
  })
})

describe('feedback owner after ACK', () => {
  it('keeps an unsent reason-only draft', () => expect(hasUnsentFeedback('', '', ['Khác'], false)).toBe(true))
  it('allows update after ACK with retained reason selection', () => expect(hasUnsentFeedback('', '', ['Khác'], true)).toBe(false))
  it('keeps newer prose despite an earlier ACK', () => expect(hasUnsentFeedback('bản mới', '', ['Khác'], true)).toBe(true))
})
