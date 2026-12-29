// The clipboard menus every window needs, kept free of Electron imports so the
// templates can be asserted on any host (like window-chrome.ts).
//
// Electron never shows a right-click menu by itself, so a user who right-clicks
// the API key field to paste got nothing at all (#2503). And on macOS the
// Cmd+X/C/V/A/Z shortcuts only work through the Edit menu's role accelerators;
// the app used to rely on Electron's stock menu for that, so we build the menu
// ourselves and keep the Edit roles in it on purpose.

import { dt, type NativeLocale } from './i18n.js';

// Structural subsets of Electron's MenuItemConstructorOptions and
// ContextMenuParams: what the templates use, nothing more.
export interface MenuItemTemplate {
  role?: string;
  label?: string;
  type?: 'separator';
  enabled?: boolean;
  submenu?: MenuItemTemplate[];
}

export interface ContextMenuInput {
  isEditable: boolean;
  selectionText: string;
  editFlags: {
    canCut: boolean;
    canCopy: boolean;
    canPaste: boolean;
    canSelectAll: boolean;
  };
}

const separator: MenuItemTemplate = { type: 'separator' };

/**
 * The application menu, or null where the platform keeps Electron's own.
 * Windows and Linux keep the stock menu: autoHideMenuBar hides it (#703) and
 * its accelerators already give Ctrl+C/V/X/A/Z there.
 */
export function appMenuTemplate(platform: NodeJS.Platform | string, locale: NativeLocale): MenuItemTemplate[] | null {
  if (platform !== 'darwin') return null;
  return [
    { role: 'appMenu' },
    { role: 'fileMenu' },
    {
      label: dt(locale, 'menuEdit'),
      submenu: [
        { role: 'undo', label: dt(locale, 'menuUndo') },
        { role: 'redo', label: dt(locale, 'menuRedo') },
        separator,
        { role: 'cut', label: dt(locale, 'menuCut') },
        { role: 'copy', label: dt(locale, 'menuCopy') },
        { role: 'paste', label: dt(locale, 'menuPaste') },
        { role: 'pasteAndMatchStyle', label: dt(locale, 'menuPasteAndMatchStyle') },
        { role: 'delete', label: dt(locale, 'menuDelete') },
        { role: 'selectAll', label: dt(locale, 'menuSelectAll') },
      ],
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
}

/**
 * The right-click menu for a point in a page, or null for no menu. Editable
 * fields get Cut, Copy, Paste and Select All, each enabled as Chromium reports
 * (a password field cannot be cut or copied, only pasted into). Selected text
 * outside a field gets Copy. Anywhere else stays as before: no menu.
 */
export function contextMenuTemplate(params: ContextMenuInput, locale: NativeLocale): MenuItemTemplate[] | null {
  const f = params.editFlags;
  if (params.isEditable) {
    return [
      { role: 'cut', label: dt(locale, 'menuCut'), enabled: f.canCut },
      { role: 'copy', label: dt(locale, 'menuCopy'), enabled: f.canCopy },
      { role: 'paste', label: dt(locale, 'menuPaste'), enabled: f.canPaste },
      separator,
      { role: 'selectAll', label: dt(locale, 'menuSelectAll'), enabled: f.canSelectAll },
    ];
  }
  if (params.selectionText.trim() !== '') {
    return [{ role: 'copy', label: dt(locale, 'menuCopy'), enabled: f.canCopy }];
  }
  return null;
}
