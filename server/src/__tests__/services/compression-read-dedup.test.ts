import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@freellmapi/shared/types.js';
import { DEFAULT_COMPRESSION_CONFIG } from '../../services/compression/config.js';
import { compressRequest, _clearPrefixFreezeForTesting } from '../../services/compression/pipeline.js';
import type { CompressionConfig, CompressionMode } from '../../services/compression/types.js';

// #2244: dedup keeps the first copy of a block and marks later copies, and
// read-lifecycle stubs an earlier read of a path that is read again. Together
// they could leave no message that holds the file.

function config(mode: CompressionMode, patch: Partial<CompressionConfig> = {}): CompressionConfig {
  return {
    ...DEFAULT_COMPRESSION_CONFIG,
    prefixFreeze: false,
    ...patch,
    mode,
    engines: Object.fromEntries(
      Object.entries(DEFAULT_COMPRESSION_CONFIG.engines).map(([id, value]) => [id, { ...value }]),
    ),
  };
}

// Plain prose with no numbers, paths or "protected" words, so the fidelity
// gate has nothing to catch and only the engines decide what survives.
const PARA_A = 'The welcome screen shows a short greeting and a button that opens the main menu.\nIt keeps the layout simple so that a new person can find the next step quickly.\nThe colours follow the theme that the person picked in the settings page.';
const PARA_B = 'The main menu lists the saved projects in the order that they were last opened.\nEach row shows the project name and a small preview of the first page.\nA long press on a row opens a sheet with rename and delete actions.';
const PARA_C = 'The help page explains each part of the app in plain words with short examples.\nIt links back to the main menu at the bottom of every section of the guide.\nSearch on the help page matches words in the titles and in the text.';
const PARA_C2 = 'The help page now has a short video at the top that shows the basic flow.\nThe video plays without sound and has captions for each step of the flow.\nThe text sections below the video did not change in this version of the app.';
const FILE_V1 = [PARA_A, PARA_B, PARA_C].join('\n\n');
const FILE_V2 = [PARA_A, PARA_B, PARA_C2].join('\n\n');
const PATH = 'docs/guide.md';

let callId = 0;
function call(name: string, args: Record<string, unknown>): { assistant: ChatMessage; id: string } {
  callId += 1;
  const id = `call_${callId}`;
  return {
    id,
    assistant: {
      role: 'assistant',
      content: '',
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    },
  };
}
function toolTurn(name: string, args: Record<string, unknown>, result: string): ChatMessage[] {
  const { assistant, id } = call(name, args);
  return [assistant, { role: 'tool', tool_call_id: id, content: result }];
}
const user = (content: string): ChatMessage => ({ role: 'user', content });

function texts(messages: ChatMessage[]): string[] {
  return messages.map(message => (typeof message.content === 'string' ? message.content : ''));
}

/** Every paragraph of `content` is present verbatim in at least one message. */
function contentSurvives(messages: ChatMessage[], content: string): boolean {
  const all = texts(messages);
  return content.split(/\n{2,}/).every(paragraph => all.some(text => text.includes(paragraph)));
}

/** At least one message still holds the whole of `content`. */
function wholeCopySurvives(messages: ChatMessage[], content: string): boolean {
  return texts(messages).some(text => text.includes(content));
}

const MODES: CompressionMode[] = ['standard', 'aggressive'];

describe('dedup and read-lifecycle together (#2244)', () => {
  beforeEach(() => {
    _clearPrefixFreezeForTesting();
    callId = 0;
  });

  for (const mode of MODES) {
    describe(`${mode} mode`, () => {
      it('keeps the file when the same file is read twice with identical content', () => {
        const messages = [
          user('Look at the guide.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          user('Read it again please.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          user('Now summarise it.'),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(wholeCopySurvives(result.messages, FILE_V1)).toBe(true);
        // The earliest copy stays, so the request prefix the provider cached
        // on the earlier turn does not change; the later copy is the marker.
        expect(result.messages[2].content).toBe(FILE_V1);
        expect(String(result.messages[5].content)).toContain('[repeated from earlier in this conversation:');
      });

      it('keeps the file across three or more identical reads', () => {
        const messages = [
          user('Look at the guide.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          ...toolTurn('cat', { file: PATH }, FILE_V1),
          user('Summarise it.'),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(wholeCopySurvives(result.messages, FILE_V1)).toBe(true);
        expect(result.messages[2].content).toBe(FILE_V1);
      });

      it('keeps every part of the latest content when a re-read differs', () => {
        const messages = [
          user('Look at the guide.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          user('I changed it, read it again.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V2),
          user('Summarise it.'),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(contentSurvives(result.messages, FILE_V2)).toBe(true);
      });

      it('keeps the latest content after a read, an edit and a re-read', () => {
        const messages = [
          user('Fix the help section.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          ...toolTurn('edit', { path: PATH, old_string: 'x', new_string: 'y' }, 'The edit was applied.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V2),
          user('Summarise it.'),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(contentSurvives(result.messages, FILE_V2)).toBe(true);
      });

      it('keeps a write followed by an identical re-read', () => {
        const messages = [
          user('Write the guide.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          ...toolTurn('write_file', { path: PATH, content: FILE_V1 }, 'Wrote the file.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          user('Summarise it.'),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(wholeCopySurvives(result.messages, FILE_V1)).toBe(true);
      });

      it('does not drop one part of a file when another part of it is read', () => {
        const messages = [
          user('Look at the guide.'),
          ...toolTurn('Read', { file_path: PATH, offset: 1, limit: 3 }, PARA_A),
          ...toolTurn('Read', { file_path: PATH, offset: 5, limit: 3 }, PARA_B),
          user('Summarise both parts.'),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(wholeCopySurvives(result.messages, PARA_A)).toBe(true);
        expect(wholeCopySurvives(result.messages, PARA_B)).toBe(true);
      });

      it('still supersedes a partial read when a full read follows', () => {
        const messages = [
          user('Look at the guide.'),
          ...toolTurn('Read', { file_path: PATH, offset: 9, limit: 3 }, PARA_C),
          ...toolTurn('Read', { file_path: PATH }, FILE_V2),
          user('Summarise it.'),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(result.messages[2].content).toContain('[read superseded');
        expect(result.messages[4].content).toBe(FILE_V2);
      });

      it('keeps a block that is shared by two different files', () => {
        const other = 'notes/other.md';
        const messages = [
          user('Look at both files.'),
          ...toolTurn('read_file', { path: PATH }, FILE_V1),
          ...toolTurn('read_file', { path: other }, [PARA_A, PARA_C2].join('\n\n')),
          // A re-read of the first file with a change makes the first read
          // stale, but the other file still points to its copy of PARA_A.
          ...toolTurn('read_file', { path: PATH }, [PARA_B, PARA_C2].join('\n\n')),
          user('Compare them.'),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(contentSurvives(result.messages, [PARA_A, PARA_C2].join('\n\n'))).toBe(true);
        expect(contentSurvives(result.messages, [PARA_B, PARA_C2].join('\n\n'))).toBe(true);
      });

      it('keeps duplicated text that is not a file read', () => {
        const messages = [
          user(`Here is my draft:\n\n${FILE_V1}`),
          { role: 'assistant', content: 'Thanks, I read it.' } as ChatMessage,
          user(`Same draft again, please check it:\n\n${FILE_V1}`),
        ];
        const result = compressRequest(messages, { config: config(mode), recordStats: false });
        expect(contentSurvives(result.messages, FILE_V1)).toBe(true);
      });
    });
  }

  it('invariant: every path read and not modified later keeps its latest full content', () => {
    // A mixed session in standard and aggressive mode: repeated reads, a
    // changed re-read, partial reads, an edit and unrelated duplicates.
    const files: Record<string, string> = {};
    const modified = new Set<string>();
    const messages: ChatMessage[] = [user('Start the task.')];
    const read = (path: string, content: string, extra: Record<string, unknown> = {}) => {
      messages.push(...toolTurn('read_file', { path, ...extra }, content));
      if (Object.keys(extra).length === 0) {
        files[path] = content;
        modified.delete(path);
      }
    };
    read('a.md', FILE_V1);
    read('b.md', [PARA_B, PARA_C].join('\n\n'));
    read('a.md', FILE_V1);
    read('c.md', PARA_C2, { offset: 1, limit: 3 });
    read('c.md', PARA_A, { offset: 4, limit: 3 });
    messages.push(user(`Note:\n\n${PARA_B}`));
    read('b.md', [PARA_B, PARA_C2].join('\n\n'));
    messages.push(...toolTurn('edit', { path: 'd.md', old_string: 'a', new_string: 'b' }, 'Edited.'));
    read('d.md', FILE_V2);
    read('a.md', FILE_V1);
    messages.push(...toolTurn('write_file', { path: 'e.md', content: 'x' }, 'Wrote.'));
    read('e.md', FILE_V2);
    messages.push(...toolTurn('edit', { path: 'e.md', old_string: 'a', new_string: 'b' }, 'Edited.'));
    modified.add('e.md');
    messages.push(user('Summarise everything.'));

    for (const mode of MODES) {
      _clearPrefixFreezeForTesting();
      const result = compressRequest(messages, { config: config(mode), recordStats: false });
      for (const [path, content] of Object.entries(files)) {
        if (modified.has(path)) continue;
        expect(contentSurvives(result.messages, content), `${mode}: ${path}`).toBe(true);
      }
      // Partial reads of a path that was never fully read keep their parts.
      expect(contentSurvives(result.messages, PARA_C2), `${mode}: c.md part 1`).toBe(true);
      expect(contentSurvives(result.messages, PARA_A), `${mode}: c.md part 2`).toBe(true);
    }
  });

  it('treats a str_replace_editor view with a range as a partial read, not a write', () => {
    const messages = [
      user('Look at the guide.'),
      ...toolTurn('read_file', { path: PATH }, FILE_V1),
      ...toolTurn('str_replace_editor', { command: 'view', path: PATH, view_range: [1, 3] }, 'The welcome screen shows a short greeting.'),
      user('Summarise it.'),
    ];
    const result = compressRequest(messages, { config: config('standard'), recordStats: false });
    expect(result.messages[2].content).toBe(FILE_V1);
  });

  it('treats sed/head/tail shell reads as partial reads and cat as a full read', () => {
    const shell = (command: string, content: string) => toolTurn('bash', { command }, content);
    const messages = [
      user('Look at the guide.'),
      ...shell(`sed -n '1,3p' ${PATH}`, PARA_A),
      ...shell(`sed -n '5,7p' ${PATH}`, PARA_B),
      ...shell(`cat ${PATH}`, PARA_C),
      user('Summarise it.'),
    ];
    const result = compressRequest(messages, { config: config('standard'), recordStats: false });
    // Two different parts do not replace each other; the full cat replaces both.
    expect(result.messages[2].content).toContain('[read superseded');
    expect(result.messages[4].content).toContain('[read superseded');
    expect(result.messages[6].content).toBe(PARA_C);
    const partsOnly = compressRequest(messages.slice(0, 5), { config: config('standard'), recordStats: false });
    expect(partsOnly.messages[2].content).toBe(PARA_A);
    expect(partsOnly.messages[4].content).toBe(PARA_B);
  });
});

// Other pairs in MODE_ENGINES where a lossy engine runs after dedup and could
// rewrite the kept copy of a block that a later marker stands for.
describe('dedup and the other lossy engines (#2244)', () => {
  beforeEach(() => {
    _clearPrefixFreezeForTesting();
    callId = 0;
  });

  const letters = (n: number) => String(n).split('').map(d => 'abcdefghij'[Number(d)]).join('');

  it('toolfilter does not trim the kept copy of a block that a later result repeats', () => {
    const filler = (from: number) => Array.from({ length: 80 }, (_, i) => `entry ${letters(from + i)} of the plain listing`).join('\n');
    const long = [filler(0), PARA_C, filler(100)].join('\n\n');
    const messages = [
      user('Show me the listing.'),
      ...toolTurn('list_things', {}, long),
      ...toolTurn('read_file', { path: PATH }, PARA_C),
      user('What does the help paragraph say?'),
    ];
    const result = compressRequest(messages, { config: config('standard'), recordStats: false });
    expect(String(result.messages[4].content)).toContain('[repeated from earlier in this conversation:');
    expect(wholeCopySurvives(result.messages, PARA_C)).toBe(true);
  });

  it('aging does not condense an old message whose text a recent message repeats', () => {
    const messages: ChatMessage[] = [user(`Here is my draft:\n\n${FILE_V1}`)];
    for (let turn = 0; turn < 10; turn += 1) {
      messages.push({ role: 'assistant', content: `Reply ${letters(turn)}.` }, user(`Question ${letters(turn)}.`));
    }
    messages.push({ role: 'assistant', content: 'Noted.' }, user(`Same draft again, please check it:\n\n${FILE_V1}`));
    const result = compressRequest(messages, { config: config('aggressive'), recordStats: false });
    expect(String(result.messages.at(-1)!.content)).toContain('[repeated from earlier in this conversation:');
    expect(contentSurvives(result.messages, FILE_V1)).toBe(true);
  });

  it('relevance does not cut sentences from the kept copy of a repeated block', () => {
    // The long message is trimmed to the sentences that match the last
    // question. The short copy fits its budget and is left alone, so without
    // dedup the file text would survive there.
    const filler = Array.from({ length: 450 }, (_, i) => `Filler sentence ${letters(i)} talks about weather today.`).join(' ');
    const messages: ChatMessage[] = [
      user('Write notes.'),
      { role: 'assistant', content: `${filler}\n\n${FILE_V1}` },
      user('Show the guide part again.'),
      { role: 'assistant', content: FILE_V1 },
      user('Weather today?'),
    ];
    const result = compressRequest(messages, { config: config('aggressive'), recordStats: false });
    expect(String(result.messages[3].content)).toContain('[repeated from earlier in this conversation:');
    expect(contentSurvives(result.messages, FILE_V1)).toBe(true);
  });

  it('hard-budget does not drop lines from the kept copy of a repeated block', () => {
    const filler = Array.from({ length: 60 }, (_, i) => `entry ${letters(i)} of the plain listing`).join('\n');
    const messages: ChatMessage[] = [
      user('Show me the listing.'),
      ...toolTurn('list_things', {}, `${PARA_C}\n\n${filler}`),
      ...toolTurn('read_file', { path: PATH }, PARA_C),
      user('What does the help paragraph say?'),
    ];
    const result = compressRequest(messages, {
      config: config('aggressive'),
      recordStats: false,
      targetTokens: 300,
    });
    expect(result.stats.enginesApplied).toEqual(expect.arrayContaining(['dedup', 'hard-budget']));
    expect(wholeCopySurvives(result.messages, PARA_C)).toBe(true);
  });
});
