// @vitest-environment jsdom
//
// ChangeCredentialsModal used to be a bare div overlay: no dialog role, no
// Escape, no focus handling, and field errors not tied to their inputs. It now
// sits on the shared Dialog. App.tsx unmounts it on close (which also drops
// the typed passwords), so focus has to come back from that unmount.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { ChangeCredentialsModal } from './auth-gate'

let root: Root
let container: HTMLDivElement

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function render(node: React.ReactNode) {
  act(() => { root.render(<I18nProvider initialLocale="en">{node}</I18nProvider>) })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
})

describe('ChangeCredentialsModal', () => {
  it('is a labelled dialog that closes on Escape', async () => {
    const onClose = vi.fn()
    render(<ChangeCredentialsModal mode="password" onClose={onClose} />)
    await flush()

    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    const titleId = dialog.getAttribute('aria-labelledby')!
    expect(document.getElementById(titleId)?.textContent).toBe('Change password')

    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flush()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('stays open on a click outside, so typed passwords survive', async () => {
    const onClose = vi.fn()
    render(<ChangeCredentialsModal mode="password" onClose={onClose} />)
    await flush()

    const outside = document.querySelector('[data-slot="dialog-backdrop"]') ?? document.body
    act(() => {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        outside.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }))
      }
    })
    await flush()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('links each input to its error after an empty submit', async () => {
    render(<ChangeCredentialsModal mode="email" onClose={() => {}} />)
    await flush()

    act(() => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()

    for (const id of ['cred-current-password', 'cred-new-value']) {
      const input = document.getElementById(id)!
      expect(input.getAttribute('aria-invalid')).toBe('true')
      const errorId = input.getAttribute('aria-describedby')!
      expect(document.getElementById(errorId)?.getAttribute('role')).toBe('alert')
    }
  })

  it('returns focus to the opener when App unmounts it', async () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()

    render(<ChangeCredentialsModal mode="password" onClose={() => {}} />)
    await flush()
    expect(document.activeElement).not.toBe(opener)

    render(null)
    await flush()
    expect(document.activeElement).toBe(opener)
  })
})
