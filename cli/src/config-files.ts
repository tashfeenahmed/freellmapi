import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  applyEdits,
  modify,
  parse,
  type ParseError,
} from 'jsonc-parser';
import { Document, isMap, isSeq, parseDocument } from 'yaml';
import type { GeneratedFile, JsonArrayMerge } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value);
}

function mergeJsonArray(current: unknown[], next: unknown[], rule: JsonArrayMerge): unknown[] {
  if ('union' in rule) {
    return [...current, ...next.filter(item => !current.some(existing => JSON.stringify(existing) === JSON.stringify(item)))];
  }
  const owned = (item: unknown) => isRecord(item)
    && Object.entries(rule.ownedBy).every(([field, expected]) => item[field] === expected);
  return [...current.filter(item => !owned(item)), ...next];
}

function mergeJson(existing: string, value: Record<string, unknown>, arrays: Record<string, JsonArrayMerge> = {}): string {
  let rendered = existing.trim() ? existing : '{}\n';
  const errors: ParseError[] = [];
  const parsed = parse(rendered, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length || !isRecord(parsed)) {
    throw new Error('Existing JSON/JSONC cannot be parsed safely');
  }

  const formattingOptions = {
    insertSpaces: true,
    tabSize: 2,
    eol: '\n',
  };
  const applyPatch = (
    base: Record<string, unknown>,
    patch: Record<string, unknown>,
    parentPath: (string | number)[] = [],
  ) => {
    for (const [key, next] of Object.entries(patch)) {
      const current = base[key];
      const propertyPath = [...parentPath, key];
      if (isRecord(current) && isRecord(next)) {
        applyPatch(current, next, propertyPath);
        continue;
      }
      const arrayRule = arrays[propertyPath.join('.')];
      const items = arrayRule && 'oldKey' in arrayRule && arrayRule.oldKey && isRecord(current)
        ? current[arrayRule.oldKey]
        : current;
      const merged = arrayRule && Array.isArray(items) && Array.isArray(next)
        ? mergeJsonArray(items, next, arrayRule)
        : next;
      rendered = applyEdits(rendered, modify(
        rendered,
        propertyPath,
        merged,
        { formattingOptions },
      ));
    }
  };
  applyPatch(parsed, value);
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

// Structural YAML merge, the `mergeJson` rule applied to a YAML document:
// nested objects recurse, everything else (scalars, arrays) is replaced at
// that path, and an explicit `undefined` deletes the key (a generator's way
// to retire a sibling the new value makes stale). Editing the parsed
// Document rather than re-rendering from a plain object keeps the user's
// comments, key order, and quoting for every node the patch does not touch —
// a settings.yaml shared with other providers (DeepSeek Harness keeps every
// route under one `llm-pi-ai` key) must not lose its siblings just because
// ours changed.
function mergeYamlDocument(existing: string, value: Record<string, unknown>, entries = false): string {
  // Cordis patch files hold an ordered list of {id, config} overlays. Keep
  // unrelated entries (including insert/remove operations) in their order.
  const freshValue = entries ? Object.entries(value).map(([id, config]) => ({ id, config })) : value;
  if (!existing.trim()) {
    const fresh = new Document(JSON.parse(JSON.stringify(freshValue)));
    return fresh.toString({ lineWidth: 0 });
  }
  const doc: Document = parseDocument(existing);
  if (doc.errors.length) {
    throw new Error(`Existing YAML cannot be parsed safely: ${doc.errors[0].message}`);
  }
  if (doc.contents === null) doc.contents = doc.createNode(entries ? [] : {});
  if (entries ? !isSeq(doc.contents) : !isMap(doc.contents)) {
    throw new Error(entries ? 'Expected a YAML patch sequence' : 'Existing YAML is not a mapping at the top level');
  }
  const applyPatch = (patch: Record<string, unknown>, parentPath: (string | number)[] = []) => {
    for (const [key, next] of Object.entries(patch)) {
      const propertyPath = [...parentPath, key];
      if (next === undefined) {
        doc.deleteIn(propertyPath);
        continue;
      }
      const current = doc.getIn(propertyPath, true);
      if (isRecord(next) && isMap(current)) {
        applyPatch(next, propertyPath);
        continue;
      }
      doc.setIn(propertyPath, next);
    }
  };
  if (entries && isSeq(doc.contents)) {
    for (const [id, config] of Object.entries(value)) {
      const index = doc.contents.items.map(item => isMap(item) ? item.get('id') : undefined).lastIndexOf(id);
      if (index < 0) doc.add(JSON.parse(JSON.stringify({ id, config })));
      else applyPatch({ config }, [index]);
    }
  } else {
    applyPatch(value);
  }
  const rendered = doc.toString({ lineWidth: 0 });
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

function markerPattern(): RegExp {
  return new RegExp(
    `^[ \\t]*(?:#|//) freellmapi:start[\\s\\S]*?^[ \\t]*(?:#|//) freellmapi:end\\s*`,
    'm',
  );
}

function mergeMarked(existing: string, generated: string): string {
  const start = generated.match(/^[ \t]*(?:#|\/\/) freellmapi:start$/m)?.[0];
  const end = generated.match(/^[ \t]*(?:#|\/\/) freellmapi:end$/m)?.[0];
  if (!start || !end) return generated;
  const marked = markerPattern();
  if (marked.test(existing)) {
    return existing.replace(marked, `${generated.trimEnd()}\n`);
  }
  const separator = existing.length && !existing.endsWith('\n') ? '\n' : '';
  return `${existing}${separator}${existing.trim() ? '\n' : ''}${generated}`;
}

function topLevelYamlKey(line: string): string | undefined {
  return line.match(/^([A-Za-z0-9_-]+):(?:\s|$)/)?.[1];
}

function generatedYamlKeys(generated: string): Set<string> {
  return new Set(generated.split(/\r?\n/)
    .map(topLevelYamlKey)
    .filter((key): key is string => Boolean(key)));
}

function removeYamlKeys(existing: string, keys: Set<string>): string {
  const lines = existing.split(/\r?\n/);
  const output: string[] = [];
  for (let index = 0; index < lines.length;) {
    const key = topLevelYamlKey(lines[index]);
    if (!key || !keys.has(key)) {
      output.push(lines[index]);
      index += 1;
      continue;
    }
    index += 1;
    while (index < lines.length && !topLevelYamlKey(lines[index])) index += 1;
  }
  return output.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function continueModelLines(generated: string): string[] {
  const lines = generated.split(/\r?\n/);
  const modelsIndex = lines.findIndex(line => line === 'models:');
  const endIndex = lines.findIndex(
    (line, index) => index > modelsIndex && line === '# freellmapi:end',
  );
  return lines.slice(modelsIndex + 1, endIndex < 0 ? undefined : endIndex);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function continueEntryName(generated: string): string {
  const line = generated.split(/\r?\n/).find(candidate => /^name:/.test(candidate));
  if (!line) return 'FreeLLMAPI';
  const value = line.slice('name:'.length).trim();
  try {
    return JSON.parse(value) as string;
  } catch {
    return value.replace(/^["'](.*)["']$/, '$1');
  }
}

function mergeContinueYaml(existing: string, generated: string): string {
  const generatedLines = generated.split(/\r?\n/);
  const missingHeader = ['name', 'version', 'schema']
    .filter(key => !existing.split(/\r?\n/).some(line => topLevelYamlKey(line) === key))
    .map(key => generatedLines.find(line => topLevelYamlKey(line) === key)!)
    .filter(Boolean);
  let lines = existing.split(/\r?\n/);
  const modelsIndex = lines.findIndex(line => topLevelYamlKey(line) === 'models');
  const modelLines = continueModelLines(generated);

  if (modelsIndex < 0) {
    const prefix = missingHeader.length ? `${missingHeader.join('\n')}\n` : '';
    const separator = existing.trim() ? '\n\n' : '';
    return `${prefix}${existing.trimEnd()}${separator}models:\n${modelLines.join('\n')}\n`;
  }

  // An empty flow list cannot take block entries after it.
  lines[modelsIndex] = lines[modelsIndex].replace(/^models:\s*\[\s*\]/, 'models:');
  // A flow list with entries cannot either, and rewriting it would touch the user's own models.
  if (/^models:\s*\[/.test(lines[modelsIndex])) {
    throw new Error('Existing models list is written inline as [...]; put each model on its own "- name:" line and run setup again');
  }

  let modelsEnd = modelsIndex + 1;
  while (modelsEnd < lines.length && !topLevelYamlKey(lines[modelsEnd])) modelsEnd += 1;
  // Entries must sit where the user's own list items do: flush with the key,
  // or indented by another width. The generated block is indented two spaces.
  const itemIndent = lines
    .slice(modelsIndex + 1, modelsEnd)
    .map(line => /^(\s*)-\s/.exec(line)?.[1].length)
    .find(indent => indent !== undefined) ?? 2;
  const entryLines = modelLines.map(line => (
    itemIndent < 2 ? line.slice(2 - itemIndent) : ' '.repeat(itemIndent - 2) + line
  ));
  // The generated entry's own name decides which existing entry to replace,
  // so a named profile's re-run updates its entry without touching the
  // default one (both may be quoted).
  const entryName = escapeRegExp(continueEntryName(generated));
  const entryStart = lines.findIndex(
    (line, index) => index > modelsIndex
      && index < modelsEnd
      && new RegExp(`^\\s{${itemIndent}}-\\s+name:\\s+["']?${entryName}["']?\\s*$`).test(line),
  );
  if (entryStart >= 0) {
    const nextItem = new RegExp(`^\\s{${itemIndent}}-\\s+`);
    let entryEnd = entryStart + 1;
    while (
      entryEnd < modelsEnd
      && !nextItem.test(lines[entryEnd])
      && !topLevelYamlKey(lines[entryEnd])
    ) {
      entryEnd += 1;
    }
    lines.splice(entryStart, entryEnd - entryStart, ...entryLines);
  } else {
    lines.splice(modelsEnd, 0, ...entryLines);
  }
  if (missingHeader.length) lines = [...missingHeader, ...lines];
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

function mergeYaml(existing: string, generated: string): string {
  // Continue's block: the default entry is `name: FreeLLMAPI`, a named
  // profile's is `name: "FreeLLMAPI (<profile>)"`.
  if (/^name: (?:FreeLLMAPI|"FreeLLMAPI \(.+\)")$/m.test(generated) && /^models:$/m.test(generated)) {
    const withoutOldBlock = existing.replace(markerPattern(), '').trimEnd();
    return mergeContinueYaml(withoutOldBlock, generated);
  }
  if (!existing.trim()) return generated;
  if (/^# freellmapi:start$/m.test(existing)) return mergeMarked(existing, generated);
  const withoutConflicts = removeYamlKeys(existing, generatedYamlKeys(generated));
  return mergeMarked(withoutConflicts, generated);
}

export function tomlTableHeader(line: string): string | undefined {
  return line.match(/^\s*\[([^[\]]+)\]\s*(?:#.*)?$/)?.[1].trim();
}

function tomlArrayHeader(line: string): string | undefined {
  return line.match(/^\s*\[\[([^[\]]+)\]\]\s*(?:#.*)?$/)?.[1].trim();
}

function isTomlHeader(line: string): boolean {
  return tomlTableHeader(line) !== undefined || tomlArrayHeader(line) !== undefined;
}

// An array-of-tables entry (`[[providers]]`) has no name of its own; the
// `name = "..."` key inside it is what tools use to tell entries apart.
function tomlEntryName(lines: string[]): string | undefined {
  for (const line of lines.slice(1)) {
    if (isTomlHeader(line)) break;
    const value = line.match(/^\s*name\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    if (value) return value[1] ?? value[2];
  }
  return undefined;
}

interface TomlScan {
  /** Brackets still open at the end of the line. */
  depth: number;
  /** The multi-line string delimiter still open at the end of the line. */
  quote: string;
  /** Where the trailing comment starts, or -1. */
  comment: number;
}

function scanTomlLine(line: string, depth = 0, quote = ''): TomlScan {
  for (let index = 0; index < line.length;) {
    const char = line[index];
    if (quote) {
      if (char === '\\' && quote[0] === '"') index += 2;
      else if (line.startsWith(quote, index)) {
        index += quote.length;
        // A multi-line string may end in one or two quotes of its own.
        if (quote.length === 3) while (line[index] === quote[0]) index += 1;
        quote = '';
      } else index += 1;
      continue;
    }
    if (char === '#') return { depth, quote, comment: index };
    if (char === '"' || char === "'") {
      quote = line.startsWith(char.repeat(3), index) ? char.repeat(3) : char;
      index += quote.length;
      continue;
    }
    if (char === '[' || char === '{') depth += 1;
    if (char === ']' || char === '}') depth -= 1;
    index += 1;
  }
  return { depth, quote: quote.length === 3 ? quote : '', comment: -1 };
}

// Groups lines into statements, so a value written over several lines (an
// array, a """ string) stays with its key.
export function tomlStatements(lines: string[]): string[][] {
  const statements: string[][] = [];
  let depth = 0;
  let quote = '';
  for (const line of lines) {
    if (depth > 0 || quote) statements[statements.length - 1].push(line);
    else statements.push([line]);
    ({ depth, quote } = scanTomlLine(line, depth, quote));
  }
  return statements;
}

// Splits a document into its root region and one block per header, each block
// running up to the next header.
export function tomlBlocks(lines: string[]): string[][] {
  const blocks: string[][] = [[]];
  for (const statement of tomlStatements(lines)) {
    if (isTomlHeader(statement[0])) blocks.push([]);
    blocks[blocks.length - 1].push(...statement);
  }
  return blocks;
}

export function tomlKey(line: string): string | undefined {
  return line.match(/^\s*(?:([A-Za-z0-9_-]+)|"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)')\s*=/)
    ?.slice(1).find(Boolean);
}

// Updates the keys we generate where they stand in the user's table, and adds
// the ones it lacks after its last key. Every other key and comment stays.
function mergeTomlTable(existing: string[], generated: string[]): string[] {
  const values = new Map(tomlStatements(generated.slice(1))
    .map(statement => [tomlKey(statement[0]), statement] as const)
    .filter((entry): entry is [string, string[]] => entry[0] !== undefined));
  const merged = [existing[0]];
  for (const statement of tomlStatements(existing.slice(1))) {
    const key = tomlKey(statement[0]);
    const next = key === undefined ? undefined : values.get(key);
    if (!key || !next) {
      merged.push(...statement);
      continue;
    }
    values.delete(key);
    const { comment } = statement.length === 1 ? scanTomlLine(statement[0]) : { comment: -1 };
    if (comment < 0) merged.push(...next);
    else merged.push(...next.slice(0, -1), `${next[next.length - 1]} ${statement[0].slice(comment)}`);
  }
  return [...merged, ...[...values.values()].flat()];
}

// Comments after a blank line at the end of a table introduce the next one.
function splitTomlTableEnd(block: string[]): { table: string[]; rest: string[] } {
  let end = block.length;
  while (end > 1 && /^\s*(?:#|$)/.test(block[end - 1])) end -= 1;
  const blank = block.findIndex((line, index) => index >= end && !line.trim());
  return blank < 0 ? { table: block, rest: [] } : { table: block.slice(0, blank), rest: block.slice(blank) };
}

function isTomlMarkerLine(line: string): boolean {
  return /^[ \t]*# freellmapi:(?:start|end)$/.test(line);
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
}

interface TomlSections {
  root: string[];
  tables: string[];
}

function splitTomlSections(generated: string): TomlSections {
  const lines = generated.split(/\r?\n/).filter(line => !isTomlMarkerLine(line));
  const firstTable = lines.findIndex(isTomlHeader);
  if (firstTable < 0) return { root: trimBlankEdges(lines), tables: [] };
  return {
    root: trimBlankEdges(lines.slice(0, firstTable)),
    tables: trimBlankEdges(lines.slice(firstTable)),
  };
}

// TOML keys written after a `[table]` header belong to that table, so
// generated root-level keys must be inserted BEFORE the first table header of
// the existing file, never appended after it. Generated tables are appended at
// the end, and only root keys that the generated ROOT REGION sets are removed
// from the existing root region. An existing `[[array]]` entry is replaced only
// when a generated entry of the same array carries the same `name` — together
// with the `[array.sub]` tables that belong to it — so the user's other entries
// in that array stay put. An existing `[table]` we also generate is merged key
// by key, so keys the user added to it survive (#2386).
function mergeToml(existing: string, generated: string): string {
  if (!existing.trim() || existing === generated) return generated;
  const { root: generatedRoot, tables: generatedTables } = splitTomlSections(generated);
  const rootKeys = new Set(generatedRoot
    .map(tomlKey)
    .filter((key): key is string => Boolean(key)));
  const generatedBlocks = tomlBlocks(generatedTables).filter(block => block.length);
  const tableIndexes = new Map(generatedBlocks
    .map((block, index) => [tomlTableHeader(block[0]), index] as const)
    .filter((entry): entry is [string, number] => Boolean(entry[0])));
  const arrayEntries = new Set(generatedBlocks
    .filter(block => tomlArrayHeader(block[0]))
    .map(block => `${tomlArrayHeader(block[0])}\0${tomlEntryName(block)}`));

  const kept: string[] = [];
  let droppedArray: string | undefined;
  const [existingRoot, ...existingBlocks] = tomlBlocks(
    existing.split(/\r?\n/).filter(line => !isTomlMarkerLine(line)),
  );
  // Comments right above the first table describe it, so our root keys must
  // not land between the two.
  const lastBlank = existingRoot.map(line => line.trim()).lastIndexOf('');
  const above = existingRoot.slice(lastBlank + 1);
  if (existingBlocks.length && lastBlank >= 0 && above.every(line => /^\s*#/.test(line))) {
    kept.push(...existingRoot.splice(lastBlank + 1));
  }
  const head = tomlStatements(existingRoot)
    .filter(statement => !rootKeys.has(tomlKey(statement[0]) ?? ''))
    .flat();
  for (const block of existingBlocks) {
    const table = tomlTableHeader(block[0]);
    const array = tomlArrayHeader(block[0]);
    const name = table ?? array ?? '';
    if (droppedArray && name.startsWith(`${droppedArray}.`)) continue;
    droppedArray = undefined;
    const index = table === undefined ? undefined : tableIndexes.get(table);
    if (index !== undefined) {
      const { table: current, rest } = splitTomlTableEnd(block);
      const next = generatedBlocks[index];
      generatedBlocks[index] = [...mergeTomlTable(current, trimBlankEdges(next)), ''];
      kept.push(...rest);
      continue;
    }
    if (array && arrayEntries.has(`${array}\0${tomlEntryName(block)}`)) {
      droppedArray = array;
      continue;
    }
    kept.push(...block);
  }

  const wrap = (lines: string[]): string[] => (lines.length
    ? ['# freellmapi:start', ...lines, '# freellmapi:end']
    : []);
  const sections = [head, wrap(generatedRoot), kept, wrap(trimBlankEdges(generatedBlocks.flat()))]
    .map(lines => trimBlankEdges(lines).join('\n').replace(/\n{3,}/g, '\n\n'))
    .filter(Boolean);
  return `${sections.join('\n\n')}\n`;
}

function mergeEnv(existing: string, generated: string): string {
  const replacements = new Map(
    generated.split(/\r?\n/)
      .filter(line => line && !line.startsWith('#') && line.includes('='))
      .map(line => [line.slice(0, line.indexOf('=')), line]),
  );
  // An absent or empty file has no lines: splitting '' yields [''] and that
  // empty line survived as a blank first line in every freshly written .env.
  // Trailing blank lines go too, or an appended key lands after a gap.
  const lines = existing.trim() ? existing.replace(/(?:\r?\n)+$/, '').split(/\r?\n/) : [];
  const seen = new Set<string>();
  const output = lines.map(line => {
    const separator = line.indexOf('=');
    if (separator < 1 || line.trimStart().startsWith('#')) return line;
    const key = line.slice(0, separator);
    const replacement = replacements.get(key);
    if (!replacement) return line;
    seen.add(key);
    return replacement;
  });
  for (const [key, line] of replacements) {
    if (!seen.has(key)) output.push(line);
  }
  return `${output.filter((line, index) => line || index < output.length - 1).join('\n')}\n`;
}

export function renderFile(file: GeneratedFile, existing = ''): string {
  if (file.format === 'text') return file.content ?? '';
  if (file.format === 'json') return mergeJson(existing, file.value ?? {}, file.arrays);
  if (file.format === 'env') return mergeEnv(existing, file.content ?? '');
  if (file.format === 'yaml-entries') return mergeYamlDocument(existing, file.value ?? {}, true);
  if (file.format === 'yaml') {
    return file.value
      ? mergeYamlDocument(existing, file.value)
      : mergeYaml(existing, file.content ?? '');
  }
  return mergeToml(existing, file.content ?? '');
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export interface ApplyResult {
  path: string;
  changed: boolean;
  backupPath?: string;
  rendered: string;
  previous: string;
}

interface PlannedWrite extends ApplyResult {
  file: GeneratedFile;
  exists: boolean;
}

function planGeneratedFile(file: GeneratedFile): PlannedWrite {
  const exists = fs.existsSync(file.path);
  const previous = exists ? fs.readFileSync(file.path, 'utf8') : '';
  const rendered = renderFile(file, previous);
  return {
    file,
    exists,
    path: file.path,
    changed: rendered !== previous,
    rendered,
    previous,
  };
}

interface StagedWrite {
  plan: PlannedWrite;
  destination: string;
  temporary: string;
  backup?: string;
}

// Stage every file before replacing any. A locked destination on Windows can
// still fail at rename time, so restore earlier writes in reverse order.
export function applyGeneratedFiles(files: GeneratedFile[], dryRun: boolean): ApplyResult[] {
  const plans = files.map(planGeneratedFile);
  const staged: StagedWrite[] = [];
  const committed: StagedWrite[] = [];
  try {
    for (const plan of plans) {
      if (dryRun || !plan.changed) continue;
      // Preserve symlinked dotfiles and the permission mode of existing files.
      const destination = plan.exists ? fs.realpathSync(plan.path) : plan.path;
      const mode = plan.file.sensitive ? 0o600 : plan.exists ? fs.statSync(destination).mode & 0o777 : 0o644;
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      const temporary = destination + '.freellmapi-' + randomUUID() + '.tmp';
      const write: StagedWrite = { plan, destination, temporary };
      staged.push(write);
      fs.writeFileSync(temporary, plan.rendered, { flag: 'wx', mode });
      if (plan.exists && plan.file.backup !== false) {
        const backup = plan.path + '.backup-' + timestamp() + '-' + randomUUID().slice(0, 8);
        fs.copyFileSync(destination, backup, fs.constants.COPYFILE_EXCL);
        write.backup = backup;
        if (plan.file.sensitive) fs.chmodSync(backup, 0o600);
      }
    }
    for (const write of staged) {
      const { plan, destination } = write;
      if (plan.exists ? fs.readFileSync(destination, 'utf8') !== plan.previous : fs.existsSync(destination)) {
        throw new Error('Configuration changed during setup: ' + plan.path);
      }
      fs.renameSync(write.temporary, destination);
      committed.push(write);
      plan.backupPath = write.backup;
    }
    return plans.map(({ file: _file, exists: _exists, ...result }) => result);
  } catch (error) {
    for (const { plan, destination, temporary, backup } of committed.reverse()) {
      // Leave a concurrent external edit intact, along with the recovery backup.
      if (fs.readFileSync(destination, 'utf8') !== plan.rendered) continue;
      if (backup) {
        fs.copyFileSync(backup, temporary);
        fs.renameSync(temporary, destination);
      } else if (plan.exists) {
        fs.writeFileSync(destination, plan.previous);
      } else {
        fs.unlinkSync(destination);
      }
    }
    throw error;
  } finally {
    for (const { temporary } of staged) fs.rmSync(temporary, { force: true });
  }
}

export function applyGeneratedFile(file: GeneratedFile, dryRun: boolean): ApplyResult {
  return applyGeneratedFiles([file], dryRun)[0];
}

export function printDryRunDiff(result: ApplyResult): string {
  const oldLines = result.previous.split(/\r?\n/);
  const newLines = result.rendered.split(/\r?\n/);
  const lines = [`--- ${result.path}`, `+++ ${result.path}`];
  if (!result.previous) {
    lines.push(...newLines.map(line => `+${line}`));
    return lines.join('\n');
  }
  const prefix = oldLines.findIndex((line, index) => line !== newLines[index]);
  const changedAt = prefix < 0 ? 0 : prefix;
  lines.push(`@@ line ${changedAt + 1} @@`);
  lines.push(...oldLines.slice(changedAt).map(line => `-${line}`));
  lines.push(...newLines.slice(changedAt).map(line => `+${line}`));
  return lines.join('\n');
}
