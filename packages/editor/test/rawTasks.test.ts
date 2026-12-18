// Task items inside a raw Markdown block: a list the model cannot hold, such
// as one with two paragraphs or a code block in an item, is kept as source
// and drawn by the block's view. Read-only with `taskToggle`, its boxes tick
// by editing that source.

import { Window } from 'happy-dom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Editor } from '../src/index';

describe('task items of a raw Markdown block', () => {
  const window = new Window();
  const saved: Record<string, unknown> = {};
  beforeAll(() => {
    for (const key of ['document', 'window', 'HTMLElement', 'HTMLImageElement', 'HTMLInputElement', 'Node', 'Range'] as const) {
      saved[key] = (globalThis as Record<string, unknown>)[key];
      (globalThis as Record<string, unknown>)[key] = key === 'window' ? window : (window as unknown as Record<string, unknown>)[key];
    }
  });
  afterAll(() => Object.assign(globalThis, saved));

  const create = (content: string, options: { editable?: boolean; taskToggle?: boolean } = {}) => {
    const element = window.document.createElement('div');
    window.document.body.appendChild(element);
    const editor = new Editor({ element: element as unknown as HTMLElement, content, editable: options.editable ?? false, taskToggle: options.taskToggle ?? true });
    const changes: string[] = [];
    editor.on('change', () => changes.push(editor.getMarkdown()));
    return { editor, changes };
  };
  const boxes = (editor: Editor) => Array.from(editor.root.querySelectorAll<HTMLInputElement>('.mbe-checkbox'));
  const press = (box: HTMLElement) => box.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);

  const paragraphs = '- [ ] call the bank\n\n  Ask about the limit.\n\n- [x] pay rent\n';

  it('ticks an item that holds a second paragraph, changing only its mark', () => {
    const { editor, changes } = create(paragraphs);
    expect(editor.root.querySelector('.mbe-view-markdown')).not.toBeNull();
    expect(boxes(editor).map((box) => [box.disabled, box.checked])).toEqual([
      [false, false],
      [false, true],
    ]);
    press(boxes(editor)[0]!);
    expect(changes).toEqual(['- [x] call the bank\n\n  Ask about the limit.\n\n- [x] pay rent\n']);
    expect(boxes(editor).map((box) => box.checked)).toEqual([true, true]);
    press(boxes(editor)[1]!);
    expect(editor.getMarkdown()).toBe('- [x] call the bank\n\n  Ask about the limit.\n\n- [ ] pay rent\n');
  });

  it.each([
    ['a code block', '- [ ] run the migration\n  ```sh\n  make migrate\n  ```\n- [ ] restart\n', 1, '- [ ] run the migration\n  ```sh\n  make migrate\n  ```\n- [x] restart\n'],
    ['a quote', '* [X] reply to Sam\n  > Can we move it?\n', 0, '* [ ] reply to Sam\n  > Can we move it?\n'],
    ['an ordered list', '1. [ ] one\n\n   more\n\n2. [ ] two\n', 1, '1. [ ] one\n\n   more\n\n2. [x] two\n'],
    ['a nested list after a paragraph', '- [ ] parent\n\n  note\n\n  - [ ] child\n  - [ ] other\n', 2, '- [ ] parent\n\n  note\n\n  - [ ] child\n  - [x] other\n'],
    ['a task like line in its code', '- [ ] real\n  ```\n  - [ ] not a task\n  ```\n- [ ] last\n', 1, '- [ ] real\n  ```\n  - [ ] not a task\n  ```\n- [x] last\n'],
  ])('ticks the right item of a list with %s', (_name, source, index, expected) => {
    const { editor } = create(source);
    press(boxes(editor)[index]!);
    expect(editor.getMarkdown()).toBe(expected);
  });

  it('ticks an item of a list the model cannot hold inside a quote', () => {
    const { editor } = create('> - [ ] one\n>\n>   more\n>\n> - [ ] two\n');
    press(boxes(editor)[1]!);
    expect(editor.getMarkdown()).toBe('> - [ ] one\n>\n>   more\n>\n> - [x] two\n');
  });

  it('names each box after its own item and makes it a tab stop', () => {
    const { editor } = create(paragraphs);
    expect(boxes(editor).map((box) => [box.getAttribute('aria-label'), box.tabIndex])).toEqual([
      ['call the bank', 0],
      ['pay rent', 0],
    ]);
  });

  it('leaves the boxes inert without taskToggle, and while editing', () => {
    const readOnly = create(paragraphs, { taskToggle: false });
    expect(boxes(readOnly.editor).every((box) => box.disabled)).toBe(true);
    press(boxes(readOnly.editor)[0]!);
    expect(readOnly.changes).toEqual([]);

    const editing = create(paragraphs, { editable: true });
    expect(boxes(editing.editor).every((box) => box.disabled)).toBe(true);
    editing.editor.setOptions({ editable: false });
    expect(boxes(editing.editor).every((box) => !box.disabled)).toBe(true);
    editing.editor.setOptions({ editable: true });
    expect(boxes(editing.editor).every((box) => box.disabled)).toBe(true);
  });

  it('still ticks an item that is a block of its own', () => {
    const { editor } = create('- [ ] plain\n- [ ] list\n');
    expect(editor.root.querySelector('.mbe-view-markdown')).toBeNull();
    press(boxes(editor)[1]!);
    expect(editor.getMarkdown()).toBe('- [ ] plain\n- [x] list\n');
  });
});
