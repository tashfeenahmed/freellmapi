import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { appMenuTemplate, contextMenuTemplate, type ContextMenuInput, type MenuItemTemplate } from '../edit-menu.js';
import { devDockIconPath } from '../dock-icon.js';
import { NATIVE_LOCALES, nativeStrings } from '../i18n.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const mainSrc = fs.readFileSync(path.join(here, '../main.ts'), 'utf8');

// #2503: on a Mac the API key field had no right-click Paste. These are the
// menus that give it one, and the Edit menu that carries Cmd+V.

const flags = (over: Partial<ContextMenuInput['editFlags']> = {}): ContextMenuInput['editFlags'] => ({
  canCut: false, canCopy: false, canPaste: false, canSelectAll: false, ...over,
});
const roles = (items: MenuItemTemplate[] | null) => (items ?? []).map(i => i.role ?? i.type);

describe('application menu', () => {
  it('on macOS carries an Edit menu with every standard editing role', () => {
    const menu = appMenuTemplate('darwin', 'en')!;
    const edit = menu.find(m => m.label === 'Edit')!;
    expect(roles(edit.submenu!)).toEqual([
      'undo', 'redo', 'separator', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll',
    ]);
  });

  it('keeps the app, File, View and Window menus, so Cmd+Q, Cmd+W and Cmd+M still work', () => {
    expect(roles(appMenuTemplate('darwin', 'en'))).toEqual(['appMenu', 'fileMenu', undefined, 'viewMenu', 'windowMenu']);
  });

  it('leaves Windows and Linux on the hidden stock menu (#703)', () => {
    expect(appMenuTemplate('win32', 'en')).toBeNull();
    expect(appMenuTemplate('linux', 'en')).toBeNull();
  });

  it('follows the dashboard language', () => {
    const edit = appMenuTemplate('darwin', 'fr')!.find(m => m.submenu)!;
    expect(edit.label).toBe('Édition');
    expect(edit.submenu!.find(i => i.role === 'paste')!.label).toBe('Coller');
  });
});

describe('right-click menu', () => {
  it('offers Paste in an empty key field (a password input: no cut or copy)', () => {
    const menu = contextMenuTemplate({ isEditable: true, selectionText: '', editFlags: flags({ canPaste: true, canSelectAll: true }) }, 'en')!;
    expect(roles(menu)).toEqual(['cut', 'copy', 'paste', 'separator', 'selectAll']);
    expect(menu.map(i => i.label ?? '-')).toEqual(['Cut', 'Copy', 'Paste', '-', 'Select All']);
    expect(menu.find(i => i.role === 'paste')!.enabled).toBe(true);
    expect(menu.find(i => i.role === 'cut')!.enabled).toBe(false);
    expect(menu.find(i => i.role === 'copy')!.enabled).toBe(false);
  });

  it('enables each item exactly as Chromium reports it', () => {
    const menu = contextMenuTemplate({ isEditable: true, selectionText: 'abc', editFlags: flags({ canCut: true, canCopy: true }) }, 'en')!;
    expect(menu.filter(i => i.role).map(i => [i.role, i.enabled])).toEqual([
      ['cut', true], ['copy', true], ['paste', false], ['selectAll', false],
    ]);
  });

  it('offers Copy for selected text outside a field', () => {
    const menu = contextMenuTemplate({ isEditable: false, selectionText: 'gsk_live', editFlags: flags({ canCopy: true }) }, 'en');
    expect(roles(menu)).toEqual(['copy']);
  });

  it('shows no menu on plain page areas, as before', () => {
    expect(contextMenuTemplate({ isEditable: false, selectionText: '', editFlags: flags() }, 'en')).toBeNull();
    expect(contextMenuTemplate({ isEditable: false, selectionText: '  \n', editFlags: flags() }, 'en')).toBeNull();
  });

  it('is translated in every desktop locale', () => {
    const keys = ['menuEdit', 'menuUndo', 'menuRedo', 'menuCut', 'menuCopy', 'menuPaste', 'menuPasteAndMatchStyle', 'menuDelete', 'menuSelectAll'];
    for (const locale of NATIVE_LOCALES) {
      const own = nativeStrings(locale);
      for (const key of keys) expect(own[key], `${locale}.${key}`).toBeTruthy();
      if (locale !== 'en') expect(own.menuPaste, locale).not.toBe('Paste');
    }
  });
});

describe('main process wiring', () => {
  it('builds the right-click menu for every web contents, the popover included', () => {
    const created = mainSrc.slice(mainSrc.indexOf("app.on('web-contents-created'"));
    expect(created).toMatch(/contents\.on\('context-menu'[\s\S]*contextMenuTemplate\(params, locale\)/);
  });

  it('installs the app menu at startup and again when the language changes', () => {
    const ready = mainSrc.slice(mainSrc.indexOf('app.whenReady()'));
    expect(ready.slice(0, 200)).toContain('applyAppMenu();');
    const localeChanged = mainSrc.slice(mainSrc.indexOf("'freeapi:locale-changed'"));
    expect(localeChanged.slice(0, 400)).toContain('applyAppMenu();');
  });
});

describe('Dock icon in unpackaged runs', () => {
  it('points npm run dev at the FreeLLMAPI icon, and leaves packaged builds alone', () => {
    const icon = devDockIconPath(false, path.join(here, '../../build'));
    expect(icon).toBe(path.join(here, '../../assets/appicon_1024.png'));
    expect(fs.existsSync(icon!)).toBe(true);
    expect(devDockIconPath(true, '/Applications/FreeLLMAPI.app/Contents/Resources/app.asar/build')).toBeNull();
  });

  it('sets it before the Dock icon is shown', () => {
    const fn = mainSrc.slice(mainSrc.indexOf('function applyDockVisibility'));
    const setIcon = fn.indexOf('app.dock?.setIcon(devIcon)');
    expect(setIcon).toBeGreaterThan(0);
    expect(setIcon).toBeLessThan(fn.indexOf('app.dock?.show()'));
  });
});
