/** Fired to open the Updates dialog from anywhere (the ⋯ menu, the update pill). */
export const OPEN_UPDATES_EVENT = 'freellmapi:open-updates'

export function openUpdates(): void {
  window.dispatchEvent(new Event(OPEN_UPDATES_EVENT))
}

export const RELEASES_URL = 'https://github.com/tashfeenahmed/freellmapi/releases/latest'

/** The Microsoft Store listing (product 9PBN6G8K2B7F in desktop/electron-builder.yml). */
export const STORE_URL = 'https://apps.microsoft.com/detail/9PBN6G8K2B7F'
