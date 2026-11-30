import { type Page, blocks, expect, md, test } from './helpers';

// Input methods are simulated two ways:
// - In Chromium, through the Chrome DevTools Protocol, the way an input method
//   drives the browser: the browser edits the DOM and sends its own events.
// - In every browser, by events: the test edits the DOM the way an input method
//   does and sends the events in the order each browser sends them.
// Input that only mobile keyboards send (input that cannot be cancelled,
// autocorrect replacements) is dispatched as events.
// What still needs a real device is listed in docs/ime-checklist.md.

test.beforeEach(async ({ page }) => {
  await page.goto('/?empty');
  await page.locator('#editor').click();
});

// IME input goes through a separate DevTools session, which is not ordered
// with Playwright's own keyboard events. Wait for a rendered frame before each
// step so earlier key presses have been handled, as they would be with a person typing.
async function frame(page: Page) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))));
}

async function compose(page: Page, steps: string[], commit: string) {
  const ime = await startComposing(page, steps);
  await ime.commit(commit);
}

/** Starts a composition and leaves it open, as while the user picks a candidate. */
async function startComposing(page: Page, steps: string[]) {
  const cdp = await page.context().newCDPSession(page);
  const update = async (text: string) => {
    await frame(page);
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await frame(page);
  };
  for (const text of steps) await update(text);
  return {
    update,
    commit: async (text: string) => {
      await frame(page);
      await cdp.send('Input.insertText', { text });
      await frame(page);
    },
    /** A key the input method consumes: keydown arrives with keyCode 229 and does nothing else. */
    imeKey: async (key: string) => {
      await frame(page);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: 229 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: 229 });
    },
  };
}

test.describe('input method through the DevTools Protocol', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium only');

  test('a composition is one undo step', async ({ page }) => {
    await page.keyboard.type('Say ');
    await compose(page, ['k', 'こ', 'こんにちは'], 'こんにちは');
    expect(await md(page)).toBe('Say こんにちは\n');
    await page.keyboard.type('!');
    await page.keyboard.press('Control+z');
    expect(await md(page)).toBe('Say こんにちは\n');
  });

  test('composition inside bold text keeps the mark', async ({ page }) => {
    await page.keyboard.press('Control+b');
    await page.keyboard.type('ab');
    await page.keyboard.press('ArrowLeft');
    await compose(page, ['한'], '한');
    expect(await md(page)).toBe('**a한b**\n');
  });

  for (const [start, end, notify] of [[3, 3, false], [0, 3, false], [3, 5, false], [3, 3, true], [0, 3, true], [3, 5, true]] as const) {
    test(`committing a Japanese clause selection ${start}:${end}, selectionchange ${notify ? 'before settle' : 'missing'}, leaves the caret after the word`, async ({ page }) => {
      await page.evaluate(({ start, end, notify }) => {
        if (notify) {
          const root = document.querySelector('#editor')!;
          root.addEventListener('compositionend', () => {
            const text = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode()!;
            document.getSelection()!.setBaseAndExtent(text, start, text, end);
            document.dispatchEvent(new Event('selectionchange'));
          });
          return;
        }
        let hold = false;
        window.addEventListener('compositionend', () => {
          hold = true;
          requestAnimationFrame(() => { hold = false; });
        }, true);
        document.addEventListener('selectionchange', (e) => { if (hold) e.stopImmediatePropagation(); }, true);
      }, { start, end, notify });
      const cdp = await page.context().newCDPSession(page);
      for (const text of ['き', 'きょう', 'きょうはいいてんき']) {
        await frame(page);
        await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      }
      await frame(page);
      await cdp.send('Input.imeSetComposition', { text: '今日はいい天気', selectionStart: start, selectionEnd: end });
      await frame(page);
      await cdp.send('Input.insertText', { text: '今日はいい天気' });
      await frame(page);
      await page.keyboard.type('X');
      expect(await md(page)).toBe('今日はいい天気X\n');
      await page.evaluate(() => (window as any).editor.setMarkdown((window as any).editor.getMarkdown()));
      expect(await md(page)).toBe('今日はいい天気X\n');
    });
  }

  test('composition over a selection spanning blocks', async ({ page }) => {
    await page.keyboard.type('one');
    await page.keyboard.press('Enter');
    await page.keyboard.type('two');
    await page.keyboard.press('Shift+ArrowUp');
    await compose(page, ['中'], '中');
    expect(await md(page)).toBe('one中\n');
    await expect(page.locator('#editor > *')).toHaveCount(1);
  });

  test('composition starting in an empty block', async ({ page }) => {
    await page.keyboard.press('Enter');
    await compose(page, ['ni', '你'], '你好');
    expect(await blocks(page)).toEqual(['p:', 'p:你好']);
  });

  // WebKit dispatches each composition input with the DOM selection spanning
  // the composed text, and collapses it to the caret only afterwards, on a
  // selectionchange the editor ignores while composing. When the word is the
  // block's whole text, the commit replaces the <p>, so nothing re-reads the
  // selection before the settle render, which once wrote the stale range back
  // to the DOM and selected the word (usememos/memos#6517).
  test('a DOM range during composition input never reaches the model (WebKit order)', async ({ page }) => {
    await page.evaluate(() => {
      (window as any).imeRanges = true;
      // A capturing listener on the document runs before the editor's own input handler.
      document.addEventListener(
        'input',
        (e) => {
          if (!(window as any).imeRanges || (e as InputEvent).inputType !== 'insertCompositionText') return;
          const text = document.querySelector('#editor > p')?.firstChild;
          if (!text) return;
          getSelection()!.setBaseAndExtent(text, 0, text, text.textContent!.length);
          setTimeout(() => getSelection()!.collapse(text, text.textContent!.length));
        },
        true,
      );
    });
    const ime = await startComposing(page, ['あ', 'あか', 'あかさ']);
    // The model never holds the range: the caret is at the end of the composed text.
    // This is the check that sees the bug. Chromium collapses the selection itself on
    // commit, and that selectionchange corrected the model before the settle render.
    expect(await page.evaluate(() => (window as any).editor.getSelection())).toMatchObject({
      anchor: { offset: 3 },
      focus: { offset: 3 },
    });
    // On commit, WebKit's selection is not readable at all (the text node is outside any block).
    await page.evaluate(() => ((window as any).imeRanges = false));
    await ime.commit('あかさ');
    await expect.poll(() => page.evaluate(() => getSelection()!.isCollapsed)).toBe(true);
    await expect(page.locator('.mbe-toolbar')).toBeHidden();
    await page.keyboard.type('x');
    expect(await md(page)).toBe('あかさx\n');
  });

  test('composition in a list item and in a table cell', async ({ page }) => {
    await page.keyboard.type('- ');
    await compose(page, ['に'], 'にほん');
    expect(await blocks(page)).toEqual(['ul0:にほん']);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/table');
    await page.keyboard.press('Enter');
    await compose(page, ['表'], '表');
    expect((await blocks(page))[1]).toBe('table:表||/||/||');
  });

  test('a full-width slash from a Japanese IME opens the slash menu', async ({ page }) => {
    await compose(page, ['／'], '／');
    await expect(page.locator('.mbe-slash-menu')).toBeVisible();
  });

  test('the model follows the composed text before the composition ends', async ({ page }) => {
    await page.evaluate(() => {
      (window as any).changes = 0;
      (window as any).editor.on('change', () => (window as any).changes++);
    });
    const ime = await startComposing(page, ['n', 'に', 'にほん']);
    expect(await md(page)).toBe('にほん\n');
    expect(await page.evaluate(() => (window as any).editor.isEmpty)).toBe(false);
    expect(await page.evaluate(() => (window as any).changes)).toBeGreaterThan(0);
    // The placeholder of the empty document does not cover the composed text.
    await expect(page.locator('#editor > p')).not.toHaveClass(/(^|\s)mbe-empty(\s|$)/);
    await ime.update('にほ');
    expect(await md(page)).toBe('にほ\n');
    await ime.commit('日本');
    expect(await md(page)).toBe('日本\n');
    await expect(page.locator('#editor')).toHaveText('日本');
    // Still one undo step, though the model changed on every update.
    await page.keyboard.press('Control+z');
    expect(await md(page)).toBe('');
  });

  test('saving while composing keeps the composed text', async ({ page }) => {
    // The playground's Save button keeps focus in the editor, so the composition does not end first.
    await page.goto('/');
    await page.evaluate(() => (window as any).editor.setMarkdown(''));
    await page.locator('#editor').click();
    await startComposing(page, ['ni', '你好']);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#saved pre')).toHaveText('你好\n');
  });

  test('composing in the middle of text keeps the text after the caret', async ({ page }) => {
    await page.keyboard.type('ab');
    await page.keyboard.press('ArrowLeft');
    const ime = await startComposing(page, ['ㅎ', '하', '한']);
    expect(await md(page)).toBe('a한b\n');
    await ime.commit('한');
    expect(await md(page)).toBe('a한b\n');
    await page.keyboard.type('c');
    expect(await md(page)).toBe('a한cb\n');
  });

  test('Korean: a syllable that takes the next consonant splits into two', async ({ page }) => {
    // 가, then ㄴ makes 간, then ㅏ commits 가 and starts 나 in one keystroke.
    const cdp = await page.context().newCDPSession(page);
    await frame(page);
    await cdp.send('Input.imeSetComposition', { text: '가', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.imeSetComposition', { text: '간', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '가' });
    await cdp.send('Input.imeSetComposition', { text: '나', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '나' });
    await frame(page);
    expect(await md(page)).toBe('가나\n');
    await expect(page.locator('#editor')).toHaveText('가나');
  });

  test('source mode keeps a space after the last committed Korean syllable', async ({ page }) => {
    await page.evaluate(() => (window as any).editor.setOptions({ mode: 'source' }));
    for (const syllable of '안녕하세') await compose(page, [syllable], syllable);
    const ime = await startComposing(page, ['ㅇ', '요']);
    await page.evaluate(() => {
      const root = document.getElementById('editor')!;
      root.addEventListener('compositionend', () => {
        // Deliver the next input in the same frame as Chromium's native commit.
        root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: ' ', bubbles: true, cancelable: true }));
      }, { once: true });
    });
    await ime.commit('요');
    expect(await md(page)).toBe('안녕하세요 ');
    await page.keyboard.press('ControlOrMeta+z');
    expect(await md(page)).toBe('안녕하세요');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await page.keyboard.type('X');
    expect(await md(page)).toBe('안녕하세요 X');
  });

  test('marks chosen before composing apply to all of the composed text', async ({ page }) => {
    await page.keyboard.press('Control+b');
    // The input method replaces "k" with "か": the first composed character is replaced too.
    await compose(page, ['k', 'か', 'かん'], '漢');
    expect(await md(page)).toBe('**漢**\n');
    await expect(page.locator('#editor strong')).toHaveText('漢');
  });

  test('Enter that commits a composition does not split the block or pick a menu item', async ({ page }) => {
    await page.keyboard.type('abc');
    const ime = await startComposing(page, ['に']);
    await ime.imeKey('Enter');
    await ime.commit('に');
    // Safari sends the Enter keydown after compositionend, still with keyCode 229.
    await ime.imeKey('Enter');
    expect(await blocks(page)).toEqual(['p:abcに']);
    await page.keyboard.press('Enter');
    expect(await blocks(page)).toEqual(['p:abcに', 'p:']);

    await compose(page, ['／'], '／');
    await expect(page.locator('.mbe-slash-menu')).toBeVisible();
    await ime.imeKey('Enter');
    await expect(page.locator('.mbe-slash-menu')).toBeVisible();
    expect(await blocks(page)).toEqual(['p:abcに', 'p:／']);
  });

  test('an open suggestion menu filters by the composed text', async ({ page }) => {
    await page.keyboard.type('/');
    await expect(page.locator('.mbe-slash-menu')).toBeVisible();
    const ime = await startComposing(page, ['t', 'ta', 'tab']);
    await expect(page.locator('.mbe-slash-menu [role="option"]').first()).toHaveText(/Table/);
    await ime.commit('tab');
    await page.keyboard.press('Enter');
    expect((await blocks(page))[0]).toMatch(/^table:/);
  });

  test('composition in a heading, a quote and a code block', async ({ page }) => {
    await page.keyboard.type('## ');
    await compose(page, ['見'], '見出し');
    await page.keyboard.press('Enter');
    await page.keyboard.type('> ');
    await compose(page, ['引'], '引用');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('```');
    await page.keyboard.press('Enter');
    await page.keyboard.type('x = ');
    await compose(page, ['代'], '代码');
    expect(await blocks(page)).toEqual(['h2:見出し', 'quote:引用', 'code():x = 代码']);
  });

  test('the formatting toolbar hides while composing', async ({ page }) => {
    await page.keyboard.type('hello');
    await page.keyboard.press('Shift+Home');
    await expect(page.locator('.mbe-toolbar')).toBeVisible();
    const ime = await startComposing(page, ['こ']);
    await expect(page.locator('.mbe-toolbar')).toBeHidden();
    await ime.commit('こ');
    expect(await md(page)).toBe('こ\n');
  });

  test('a widget added while composing does not end the composition', async ({ page }) => {
    await page.keyboard.type('a');
    const ime = await startComposing(page, ['に']);
    // An upload placeholder appears, as when a paste finishes in the background.
    await page.evaluate(() => (window as any).editor.addWidget({ at: 'end', render: (el: HTMLElement) => (el.textContent = 'Uploading') }));
    await ime.update('にほ');
    await ime.commit('日本');
    expect(await md(page)).toBe('a日本\n');
    await expect(page.locator('.mbe-widget')).toHaveText('Uploading');
  });

  test('Enter from a keyboard that sends keyCode 229 picks the open menu item', async ({ page }) => {
    await page.keyboard.type('/tab');
    await expect(page.locator('.mbe-slash-menu')).toBeVisible();
    // Android keyboards: keydown has keyCode 229, then beforeinput insertParagraph.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Unidentified', windowsVirtualKeyCode: 229 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: '\r' });
    await frame(page);
    expect(await blocks(page)).toEqual([expect.stringMatching(/^table:/)]);
  });

  test.describe('the tag popup', () => {
    const tagMenu = (page: Page) => page.locator('.mbe-suggestion-menu:not(.mbe-slash-menu)');
    const labels = (page: Page) => tagMenu(page).locator('.mbe-menu-label');

    test('composed text in a token opens the popup and filters it', async ({ page }) => {
      await page.evaluate(() => (window as any).editor.setMarkdown('see #'));
      await page.keyboard.press('End');
      await expect(tagMenu(page)).toBeHidden();
      const ime = await startComposing(page, ['w', 'wo']);
      await expect(labels(page)).toHaveText(['#work', '#work/meeting', '#work/planning']);
      await ime.commit('wo');
      await expect(labels(page)).toHaveText(['#work', '#work/meeting', '#work/planning']);
    });

    test('a reading that matches nothing keeps the list until it is converted', async ({ page }) => {
      await page.keyboard.type('a #');
      await expect(labels(page)).toHaveCount(7);
      const ime = await startComposing(page, ['r', 'ri', 'riji']);
      // "riji" matches no tag, but the list stays while composing.
      await expect(tagMenu(page)).toBeVisible();
      await ime.commit('日记');
      await expect(labels(page)).toHaveText(['#日记']);
      await page.keyboard.press('Enter');
      expect(await md(page)).toBe('a #日记\n');
    });

    test('a full-width ＃ opens the popup and a pick writes #', async ({ page }) => {
      await page.keyboard.type('a ');
      await compose(page, ['＃'], '＃');
      await expect(labels(page)).toHaveCount(7);
      await page.keyboard.type('re');
      await expect(labels(page)).toHaveText(['#reading']);
      await page.keyboard.press('Enter');
      expect(await md(page)).toBe('a #reading\n');
    });

    test('the Enter that commits a composition does not pick, and the block is not re-rendered while composing', async ({ page }) => {
      await page.keyboard.type('a #');
      await expect(tagMenu(page)).toBeVisible();
      await page.evaluate(() => ((window as any).composedBlock = document.querySelector('#editor [data-block-id]')));
      const ime = await startComposing(page, ['w', 'wo']);
      await expect(labels(page)).toHaveText(['#work', '#work/meeting', '#work/planning']);
      expect(await page.evaluate(() => (window as any).composedBlock === document.querySelector('#editor [data-block-id]'))).toBe(true);
      await ime.imeKey('Enter');
      await ime.commit('wo');
      await expect(tagMenu(page)).toBeVisible();
      expect(await md(page)).toBe('a #wo\n');
    });

    test('a click on an item while composing commits the composed text once, then picks', async ({ page }) => {
      await page.keyboard.type('a #');
      await startComposing(page, ['w', 'wo']);
      await expect(labels(page)).toHaveText(['#work', '#work/meeting', '#work/planning']);
      await tagMenu(page).locator('.mbe-menu-item', { hasText: '#work/planning' }).click();
      await frame(page);
      expect(await md(page)).toBe('a #work/planning\n');
      await page.keyboard.type('x');
      expect(await md(page)).toBe('a #work/planning x\n');
    });
  });

  test('React: a controlled value follows the composition without breaking it', async ({ page }) => {
    await page.goto('/react.html?demo=api');
    const root = page.locator('#controlled .mbe-root');
    await root.click();
    await page.keyboard.press('End');
    // Each update reaches onChange, and the parent passes it back as `value`.
    const ime = await startComposing(page, ['n', 'に', 'にほ']);
    await expect(page.locator('#value')).toHaveText('startにほ\n');
    await ime.update('にほん');
    await ime.commit('日本');
    await expect(root).toHaveText('start日本');
    await expect(page.locator('#value')).toHaveText('start日本\n');
  });
});

// Composition by events, in each browser's order

/** Chromium and Safari send the last input, then compositionend. Firefox sends compositionend first. */
type Order = 'end last' | 'end first';

/**
 * Installs `window.ime` in the page: start, update and commit a composition.
 * The DOM is edited at the selection as an input method does. With `end
 * first`, compositionend comes before the committed text is written.
 */
async function installIme(page: Page) {
  await page.evaluate(() => {
    let node: Text;
    let start = 0;
    let length = 0;
    const target = () => node.parentElement ?? document.getElementById('editor')!;
    const write = (text: string, isComposing: boolean) => {
      target().dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: false, inputType: 'insertCompositionText', data: text, isComposing }));
      node.replaceData(start, length, text);
      length = text.length;
      getSelection()!.collapse(node, start + length);
      target().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: text, isComposing }));
    };
    (window as any).ime = {
      start() {
        const sel = getSelection()!;
        (sel.focusNode as Node).parentElement!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
        // The editor may have deleted a selection: start where the caret is now.
        const at = getSelection()!;
        if (at.focusNode!.nodeType === Node.TEXT_NODE) {
          node = at.focusNode as Text;
          start = at.focusOffset;
        } else {
          node = document.createTextNode('');
          at.focusNode!.insertBefore(node, at.focusNode!.childNodes[at.focusOffset] ?? null);
          start = 0;
        }
        length = 0;
      },
      update(text: string) {
        target().dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: text }));
        write(text, true);
      },
      commit(text: string, order: string) {
        if (order === 'end first') {
          target().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: text }));
          write(text, false);
        } else {
          this.update(text);
          target().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: text }));
        }
      },
      compose(steps: string[], text: string, order: string) {
        this.start();
        for (const step of steps) this.update(step);
        this.commit(text, order);
      },
    };
  });
}

const ime = {
  start: (page: Page) => page.evaluate(() => (window as any).ime.start()),
  update: (page: Page, text: string) => page.evaluate((text) => (window as any).ime.update(text), text),
  commit: async (page: Page, text: string, order: Order) => {
    await page.evaluate(({ text, order }) => (window as any).ime.commit(text, order), { text, order });
    await frame(page);
  },
  compose: async (page: Page, steps: string[], text: string, order: Order) => {
    await page.evaluate(({ steps, text, order }) => (window as any).ime.compose(steps, text, order), { steps, text, order });
    await frame(page);
  },
};

test('composition keys stay with the IME in the editor and the link input', async ({ page }) => {
  await installIme(page);
  await page.keyboard.type('/');
  await expect(page.locator('.mbe-slash-menu')).toBeVisible();
  await ime.start(page);
  const root = page.locator('#editor');
  for (const key of ['ArrowDown', 'Tab', 'Enter', 'Escape']) {
    expect(await root.evaluate((el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })), key)).toBe(true);
  }
  await expect(page.locator('.mbe-slash-menu')).toBeVisible();
  await ime.commit(page, '', 'end last');
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.locator('.mbe-popover-input');
  await expect(input).toBeFocused();
  for (const key of ['Enter', 'Escape']) {
    for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
      expect(await input.evaluate((el, init) => el.dispatchEvent(new KeyboardEvent('keydown', init)), { key, ...flags, cancelable: true, bubbles: true })).toBe(true);
      await expect(input).toBeFocused();
    }
  }
  await input.press('Escape');
  await expect(input).toBeHidden();
});

test('the confirming Enter leaves the menu open and an immediate second Enter picks the item', async ({ page }) => {
  await installIme(page);
  await page.keyboard.type('/');
  await expect(page.locator('.mbe-slash-menu')).toBeVisible();
  const handled = await page.evaluate(() => {
    (window as any).ime.compose(['ta'], 'tab', 'end last');
    const root = document.getElementById('editor')!;
    const press = (keyCode: number) => !root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode, bubbles: true, cancelable: true }));
    return [press(229), press(13)];
  });
  expect(handled).toEqual([false, true]);
  expect(await blocks(page)).toEqual([expect.stringMatching(/^table:/)]);
});

test('the code language input keeps its DOM and focus during composition', async ({ page }) => {
  await page.evaluate(() => (window as any).editor.setMarkdown('```js\nlet x\n```'));
  const input = page.locator('.mbe-code-lang');
  await input.focus();
  expect(await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: '中', inputType: 'insertCompositionText', isComposing: true }));
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: '中', inputType: 'insertCompositionText' }));
    return document.activeElement === el && el.isConnected;
  })).toBe(true);
  await expect(input).toBeFocused();
});

test('pasting during composition keeps the word and the following text', async ({ page }) => {
  await installIme(page);
  await page.keyboard.type('ab');
  await page.keyboard.press('ArrowLeft');
  await ime.start(page);
  await ime.update(page, '한');
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', '中');
    document.getElementById('editor')!.dispatchEvent((window as any).clipboardEvent('paste', data));
  });
  await frame(page);
  await page.keyboard.type('!');
  expect(await md(page)).toBe('a한中!b\n');
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+z');
  expect(await md(page)).toBe('a한b\n');
});

test('updating presentation options keeps the composing DOM attached until commit', async ({ page }) => {
  await installIme(page);
  await ime.start(page);
  await ime.update(page, 'kan');
  expect(await page.evaluate(() => {
    const node = getSelection()!.focusNode!;
    (window as any).editor.setOptions({ theme: { classes: { paragraph: 'custom-paragraph' } }, resolveUrl: (url: string) => url });
    return node.isConnected && getSelection()!.focusNode === node;
  })).toBe(true);
  await ime.commit(page, '漢', 'end last');
  await expect(page.locator('#editor p')).toHaveClass(/custom-paragraph/);
  await page.keyboard.type('!');
  expect(await md(page)).toBe('漢!\n');
});

test('an editor command finishes the composition before changing its block or undoing it', async ({ page }) => {
  await installIme(page);
  await ime.start(page);
  await ime.update(page, '한');
  await page.evaluate(() => (window as any).editor.commands.toggleHeading({ level: 2 }));
  expect(await blocks(page)).toEqual(['h2:한']);
  expect(await page.evaluate(() => (window as any).editor.isComposing)).toBe(false);
  await ime.start(page);
  await ime.update(page, '字');
  await page.evaluate(() => (window as any).editor.commands.undo());
  expect(await blocks(page)).toEqual(['h2:한']);
  await page.keyboard.type('!');
  expect(await blocks(page)).toEqual(['h2:한!']);
});

test('a formatting command uses the mode requested during composition', async ({ page }) => {
  await installIme(page);
  await ime.start(page);
  await ime.update(page, '字');
  await page.evaluate(() => {
    const editor = (window as any).editor;
    editor.setOptions({ mode: 'source' });
    editor.commands.toggleHeading({ level: 2 });
  });
  expect(await md(page)).toContain('## 字');
  await expect(page.locator('#editor .mbe-source')).toHaveCount(1);
});

test('switching to read-only while composing keeps the word and releases the editing host', async ({ page }) => {
  await installIme(page);
  await ime.start(page);
  await ime.update(page, '한');
  await page.evaluate(() => (window as any).editor.setOptions({ editable: false }));
  expect(await page.evaluate(() => (window as any).editor.isComposing)).toBe(false);
  await expect(page.locator('#editor')).toHaveAttribute('contenteditable', 'false');
  expect(await md(page)).toBe('한\n');
  await page.evaluate(() => (window as any).editor.setOptions({ editable: true }));
  await page.locator('#editor').click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  expect(await md(page)).toBe('한!\n');
});

test('typing before the settle frame does not replace the last IME clause', async ({ page }) => {
  await installIme(page);
  await page.evaluate(() => {
    (window as any).ime.compose(['日本語'], '日本語', 'end last');
    const root = document.querySelector('#editor')!;
    const text = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode()!;
    getSelection()!.setBaseAndExtent(text, 0, text, 2);
    document.dispatchEvent(new Event('selectionchange'));
    root.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'X' }));
    const input = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'X' });
    Object.defineProperty(input, 'getTargetRanges', { value: () => [new StaticRange({ startContainer: text, startOffset: 0, endContainer: text, endOffset: 2 })] });
    root.dispatchEvent(input);
  });
  await frame(page);
  expect(await md(page)).toBe('日本語X\n');
});

for (const inputType of ['insertText', 'insertReplacementText'] as const) {
  test(`${inputType} autocorrect before the settle frame keeps its target range`, async ({ page }) => {
    await installIme(page);
    await page.evaluate((inputType) => {
      (window as any).ime.compose(['teh'], 'teh', 'end last');
      const root = document.querySelector('#editor')!;
      const text = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode()!;
      const input = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType, data: 'the' });
      Object.defineProperty(input, 'getTargetRanges', { value: () => [new StaticRange({ startContainer: text, startOffset: 0, endContainer: text, endOffset: 3 })] });
      root.dispatchEvent(input);
    }, inputType);
    await frame(page);
    expect(await md(page)).toBe('the\n');
    await page.keyboard.type('!');
    expect(await md(page)).toBe('the!\n');
  });
}

for (const move of ['caret key', 'pointer'] as const) {
  test(`a ${move} move before the settle frame keeps the chosen caret`, async ({ page }) => {
    await installIme(page);
    await page.evaluate((move) => {
      (window as any).ime.compose(['日本語'], '日本語', 'end last');
      const root = document.querySelector('#editor')!;
      const text = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode()!;
      getSelection()!.setBaseAndExtent(text, 0, text, 2);
      document.dispatchEvent(new Event('selectionchange'));
      if (move === 'caret key') root.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' }));
      else {
        root.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        root.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      }
      getSelection()!.collapse(text, 2);
      document.dispatchEvent(new Event('selectionchange'));
      if (move === 'caret key') root.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'ArrowLeft' }));
      else document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    }, move);
    await frame(page);
    await page.keyboard.type('X');
    expect(await md(page)).toBe('日本X語\n');
  });
}

// Android keyboards keep the word being typed in a composition. A tap moves the
// caret first; the keyboard then finishes the word, and the browser sends only
// compositionend. The composition's own block holds the tap in source mode,
// where the document is one block, and in rich mode for a tap in the same paragraph.
for (const { mode, markdown, tapIn, expected } of [
  { mode: 'source', markdown: 'alpha\n\nbeta ', tapIn: 'alpha', expected: 'alXpha\n\nbeta gamma' },
  { mode: 'rich', markdown: 'alpha beta', tapIn: 'alpha', expected: 'alXpha betagamma' },
]) {
  test(`a tap while composing moves the caret when the keyboard finishes the word (${mode})`, async ({ page }) => {
    await installIme(page);
    await page.evaluate(({ mode, markdown, tapIn }) => {
      const editor = (window as any).editor;
      editor.setOptions({ mode });
      editor.setMarkdown(markdown);
      editor.commands.focus('end');
      const ime = (window as any).ime;
      ime.start();
      ime.update('gam');
      ime.update('gamma');
      const root = document.getElementById('editor')!;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let text: Text | null = null;
      while (walker.nextNode()) {
        if ((walker.currentNode as Text).data.includes(tapIn)) {
          text = walker.currentNode as Text;
          break;
        }
      }
      text!.parentElement!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
      getSelection()!.collapse(text!, text!.data.indexOf(tapIn) + 2);
      document.dispatchEvent(new Event('selectionchange'));
      text!.parentElement!.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }));
      root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'gamma' }));
    }, { mode, markdown, tapIn });
    await frame(page);
    await page.keyboard.type('X');
    expect(await md(page)).toBe(expected);
  });
}

/** Adds `window.tap(el, select)`: a touch press on `el`, with `select` moving the selection in between as the browser does. */
async function installTap(page: Page) {
  await page.evaluate(() => {
    (window as any).tap = (el: Element, select: () => void) => {
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
      select();
      document.dispatchEvent(new Event('selectionchange'));
      el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }));
    };
  });
}

test('a tap while composing reports the caret move and opens no popup where it lands', async ({ page }) => {
  await installIme(page);
  await installTap(page);
  const moves = await page.evaluate(() => {
    const editor = (window as any).editor;
    editor.setMarkdown('#work buy');
    editor.commands.focus('end');
    const ime = (window as any).ime;
    ime.start();
    ime.update('milk');
    let moves = 0;
    editor.on('selectionChange', () => moves++);
    const root = document.getElementById('editor')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let text = walker.nextNode() as Text;
    while (!text.data.includes('work')) text = walker.nextNode() as Text;
    // The caret lands inside the tag, where typing would open the tag popup.
    (window as any).tap(text.parentElement, () => getSelection()!.collapse(text, text.data.indexOf('work') + 2));
    root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'milk' }));
    return moves;
  });
  expect(moves).toBe(1);
  await frame(page);
  await expect(page.locator('.mbe-suggestion-menu')).toBeHidden();
  await page.keyboard.type('X');
  expect(await md(page)).toBe('#woXrk buymilk');
});

test('a word selected by a press while composing stays selected when the keyboard finishes the word', async ({ page }) => {
  await installIme(page);
  await installTap(page);
  await page.evaluate(() => {
    const editor = (window as any).editor;
    editor.setOptions({ mode: 'source' });
    editor.setMarkdown('alpha\n\nbeta ');
    editor.commands.focus('end');
    const ime = (window as any).ime;
    ime.start();
    ime.update('gamma');
    const root = document.getElementById('editor')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let text = walker.nextNode() as Text;
    while (!text.data.includes('alpha')) text = walker.nextNode() as Text;
    const at = text.data.indexOf('alpha');
    // A long press or a double tap selects the word under it.
    (window as any).tap(text.parentElement, () => getSelection()!.setBaseAndExtent(text, at, text, at + 5));
    root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'gamma' }));
  });
  await frame(page);
  await page.keyboard.type('X');
  expect(await md(page)).toBe('X\n\nbeta gamma');
});

// A desktop input method takes a click on the underlined text to pick a clause
// and keeps composing. The commit then leaves the caret after the word, even
// when the input method left the DOM caret on a clause.
test('a press that keeps the word composing leaves the caret after the committed word', async ({ page }) => {
  await installIme(page);
  await installTap(page);
  await page.evaluate(() => {
    const editor = (window as any).editor;
    editor.setMarkdown('alpha beta');
    editor.commands.focus('end');
    const ime = (window as any).ime;
    ime.start();
    ime.update('gam');
    const text = getSelection()!.focusNode as Text;
    (window as any).tap(text.parentElement, () => getSelection()!.collapse(text, text.data.indexOf('gam') + 1));
    ime.update('gamma');
    getSelection()!.collapse(text, text.data.indexOf('gamma') + 2);
    document.getElementById('editor')!.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'gamma' }));
  });
  await frame(page);
  await page.keyboard.type('X');
  expect(await md(page)).toBe('alpha betagammaX');
});

// An Android keyboard keeps the word at the caret in a composition, also a word
// that was already there. Besides composing it does three things with no input
// event, no key and no pointer: it finishes the word as it is (only
// compositionend), moves the caret (the space bar's cursor control), and makes
// the word at the caret the composition (only compositionstart, with the word).
// The browser's selection is where the user is through all of it.
test.describe('a keyboard that composes the word at the caret (Android)', () => {
  /** Adds `window.keyboard`, and loads `markdown` with the caret at its end. */
  async function installKeyboard(page: Page, markdown: string, mode = 'rich') {
    await installIme(page);
    await page.evaluate(({ markdown, mode }) => {
      const editor = (window as any).editor;
      editor.setOptions({ mode });
      editor.setMarkdown(markdown);
      editor.commands.focus('end');
      const root = document.getElementById('editor')!;
      const find = (word: string) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) if ((walker.currentNode as Text).data.includes(word)) return walker.currentNode as Text;
        throw new Error(`no text "${word}"`);
      };
      (window as any).keyboard = {
        find,
        /** The composition ends as it is. */
        finish: (data = '') => root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data })),
        /** The caret goes `at` characters into `word`. */
        caret: (word: string, at: number) => getSelection()!.collapse(find(word), find(word).data.indexOf(word) + at),
        /** A word of the text becomes the composition. */
        region: (word: string) => {
          root.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: word }));
          root.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: word }));
        },
      };
    }, { markdown, mode });
  }

  /** The caret's offset in its block, in the model and as the browser has it. */
  const carets = (page: Page) =>
    page.evaluate(() => {
      const editor = (window as any).editor;
      const sel = getSelection()!;
      const block = (sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode!.parentElement)!.closest('[data-block-id]')!;
      const range = document.createRange();
      range.selectNodeContents(block);
      range.setEnd(sel.focusNode!, sel.focusOffset);
      return { model: editor.getSelection().focus.offset, dom: range.toString().length, collapsed: sel.isCollapsed };
    });

  for (const mode of ['rich', 'source']) {
    test(`a caret the keyboard moves after it finished the word stays there (${mode})`, async ({ page }) => {
      await installKeyboard(page, 'alpha beta', mode);
      await page.evaluate(() => {
        (window as any).ime.start();
        (window as any).ime.update('gamma');
      });
      await frame(page);
      // The move follows in the same frame, before the composed block is rendered again.
      await page.evaluate(() => {
        (window as any).keyboard.finish('gamma');
        (window as any).keyboard.caret('alpha', 3);
      });
      await frame(page);
      expect(await carets(page)).toEqual({ model: 3, dom: 3, collapsed: true });
      await page.keyboard.type('X');
      expect(await md(page)).toBe('alpXha betagamma');
    });
  }

  test('every step of a caret move is kept while the keyboard composes each word it passes', async ({ page }) => {
    await installKeyboard(page, 'alpha beta');
    for (const at of [3, 2, 1]) {
      await page.evaluate(() => (window as any).keyboard.region('beta'));
      await frame(page);
      await page.evaluate((at) => {
        (window as any).keyboard.finish('beta');
        (window as any).keyboard.caret('beta', at);
      }, at);
      await frame(page);
      expect(await carets(page)).toEqual({ model: 6 + at, dom: 6 + at, collapsed: true });
    }
    await page.keyboard.type('X');
    expect(await md(page)).toBe('alpha bXeta');
  });

  test('a caret moved to where no word is stays there, and the text it left is not rendered again', async ({ page }) => {
    await installKeyboard(page, 'alpha beta');
    await page.evaluate(() => {
      const keyboard = (window as any).keyboard;
      (window as any).node = keyboard.find('alpha');
      keyboard.caret('beta', 2);
    });
    await frame(page);
    await page.evaluate(() => (window as any).keyboard.region('beta'));
    await frame(page);
    await page.evaluate(() => {
      (window as any).keyboard.finish('beta');
      (window as any).keyboard.caret('alpha', 5);
    });
    await frame(page);
    expect(await carets(page)).toEqual({ model: 5, dom: 5, collapsed: true });
    // Nothing was composed: replacing the text under the keyboard would restart it.
    expect(await page.evaluate(() => (window as any).node.isConnected)).toBe(true);
  });

  test('a suggestion that replaces the word at the caret leaves the caret after it', async ({ page }) => {
    await installKeyboard(page, 'helo world');
    await page.evaluate(() => (window as any).keyboard.caret('helo', 2));
    await frame(page);
    await page.evaluate(() => (window as any).keyboard.region('helo'));
    await frame(page);
    await page.evaluate(() => {
      const root = document.getElementById('editor')!;
      const text = (window as any).keyboard.find('helo') as Text;
      root.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: false, inputType: 'insertCompositionText', data: 'hello', isComposing: true }));
      text.replaceData(0, 4, 'hello');
      getSelection()!.collapse(text, 5);
      root.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: 'hello', isComposing: true }));
      root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'hello' }));
    });
    await frame(page);
    expect(await carets(page)).toEqual({ model: 5, dom: 5, collapsed: true });
    await page.keyboard.type('X');
    expect(await md(page)).toBe('helloX world');
  });

  test('a tap in another block keeps its caret when the keyboard finishes the word before the selection change is reported', async ({ page }) => {
    await installKeyboard(page, 'alpha\n\nbeta');
    await page.evaluate(() => {
      (window as any).ime.start();
      (window as any).ime.update('x');
    });
    await frame(page);
    await page.evaluate(() => {
      const keyboard = (window as any).keyboard;
      keyboard.find('alpha').parentElement!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
      keyboard.caret('alpha', 2);
      keyboard.finish('x');
    });
    await frame(page);
    expect(await carets(page)).toEqual({ model: 2, dom: 2, collapsed: true });
    await page.keyboard.type('X');
    expect(await md(page)).toBe('alXpha\n\nbetax');
  });

  test('a command while composing edits where the keyboard moved the caret', async ({ page }) => {
    await installKeyboard(page, 'alpha beta');
    await page.evaluate(() => {
      (window as any).ime.start();
      (window as any).ime.update('gamma');
    });
    await frame(page);
    await page.evaluate(() => {
      (window as any).keyboard.caret('gamma', 2);
      (window as any).editor.commands.insertText('X');
    });
    expect(await md(page)).toBe('alpha betagaXmma');
  });

  /** Composes `word` at the caret and leaves it composing, with its input in a task that is over. */
  async function composeWord(page: Page, word: string) {
    await page.evaluate((word) => {
      (window as any).ime.start();
      (window as any).ime.update(word);
    }, word);
    await frame(page);
  }

  // Some keyboards move the caret inside the word they compose without finishing it first.
  test('a caret the keyboard moved inside the word stays there when the word is finished', async ({ page }) => {
    await installKeyboard(page, 'alpha beta');
    await composeWord(page, 'gamma');
    await page.evaluate(() => (window as any).keyboard.caret('gamma', 2));
    await frame(page);
    await page.evaluate(() => (window as any).keyboard.finish('gamma'));
    await frame(page);
    expect(await carets(page)).toEqual({ model: 12, dom: 12, collapsed: true });
    await page.keyboard.type('X');
    expect(await md(page)).toBe('alpha betagaXmma');
  });

  // The key arrives before the move's selectionchange and before the composed block is rendered again.
  for (const { inputType, data, expected } of [
    { inputType: 'insertText', data: 'X', expected: ['p:alpXha betagamma'] },
    { inputType: 'deleteContentBackward', data: null, expected: ['p:alha betagamma'] },
    { inputType: 'insertParagraph', data: null, expected: ['p:alp', 'p:ha betagamma'] },
  ]) {
    test(`${inputType} right after the keyboard moved the caret edits at the caret`, async ({ page }) => {
      await installKeyboard(page, 'alpha beta');
      await composeWord(page, 'gamma');
      await page.evaluate(({ inputType, data }) => {
        const keyboard = (window as any).keyboard;
        keyboard.finish('gamma');
        keyboard.caret('alpha', 3);
        document.getElementById('editor')!.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType, data }));
      }, { inputType, data });
      await frame(page);
      expect(await blocks(page)).toEqual(expected);
    });
  }

  test('the next word is composed where the caret went', async ({ page }) => {
    await installKeyboard(page, 'alpha beta');
    await composeWord(page, 'gamma');
    await page.evaluate(() => {
      (window as any).keyboard.finish('gamma');
      (window as any).keyboard.caret('alpha', 2);
    });
    await frame(page);
    await page.evaluate(() => (window as any).ime.compose(['z', 'ze'], 'zed', 'end last'));
    await frame(page);
    await page.keyboard.type('X');
    expect(await md(page)).toBe('alzedXpha betagamma');
  });

  test('composing the words the caret passes changes nothing and reports each move once', async ({ page }) => {
    await installKeyboard(page, 'alpha beta');
    await frame(page);
    await page.evaluate(() => {
      const counts = { change: 0, selectionChange: 0 };
      (window as any).counts = counts;
      (window as any).editor.on('change', () => counts.change++);
      (window as any).editor.on('selectionChange', () => counts.selectionChange++);
    });
    for (const at of [3, 2]) {
      await page.evaluate(() => (window as any).keyboard.region('beta'));
      await frame(page);
      await page.evaluate((at) => {
        (window as any).keyboard.finish('beta');
        (window as any).keyboard.caret('beta', at);
      }, at);
      await frame(page);
    }
    expect(await page.evaluate(() => (window as any).counts)).toEqual({ change: 0, selectionChange: 2 });
    expect(await md(page)).toBe('alpha beta');
    // Nothing to undo: no composition recorded a step.
    await page.keyboard.press('ControlOrMeta+z');
    expect(await md(page)).toBe('alpha beta');
  });

  test('no popup opens where the keyboard moved the caret after a word', async ({ page }) => {
    await installKeyboard(page, '#work buy');
    await composeWord(page, 'milk');
    await page.evaluate(() => {
      (window as any).keyboard.finish('milk');
      // Inside the tag, where typing would open the tag popup.
      (window as any).keyboard.caret('work', 2);
    });
    await frame(page);
    await expect(page.locator('.mbe-suggestion-menu')).toBeHidden();
    await page.keyboard.type('X');
    expect(await md(page)).toBe('#woXrk buymilk');
  });

  test('a caret the keyboard moves in a table cell stays there', async ({ page }) => {
    await installKeyboard(page, '| alpha beta | b |\n| --- | --- |\n| c | d |\n');
    await page.evaluate(() => {
      const pos = { block: 0, offset: 10, cell: { row: 0, col: 0 } };
      (window as any).editor.setSelection({ anchor: pos, focus: pos });
      (window as any).keyboard.region('beta');
    });
    await frame(page);
    await page.evaluate(() => {
      (window as any).keyboard.finish('beta');
      (window as any).keyboard.caret('alpha', 2);
    });
    await frame(page);
    expect(await page.evaluate(() => (window as any).editor.getSelection().focus)).toMatchObject({ offset: 2, cell: { row: 0, col: 0 } });
    await page.keyboard.type('X');
    expect(await md(page)).toContain('| alXpha beta | b |');
  });

  // The word is found around the caret, not at its first occurrence in the text.
  test('a suggestion that replaces the second of two equal words leaves the caret after it', async ({ page }) => {
    await installKeyboard(page, 'helo helo');
    await page.evaluate(() => {
      const text = (window as any).keyboard.find('helo') as Text;
      getSelection()!.collapse(text, 7);
    });
    await frame(page);
    await page.evaluate(() => (window as any).keyboard.region('helo'));
    await frame(page);
    await page.evaluate(() => {
      const root = document.getElementById('editor')!;
      const text = (window as any).keyboard.find('helo') as Text;
      root.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: false, inputType: 'insertCompositionText', data: 'hello', isComposing: true }));
      text.replaceData(5, 4, 'hello');
      getSelection()!.collapse(text, 10);
      root.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: 'hello', isComposing: true }));
      root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'hello' }));
    });
    await frame(page);
    await page.keyboard.type('X');
    expect(await md(page)).toBe('helo helloX');
  });

  // Select all from the browser's own menu: the selection is there before the keyboard finishes the word.
  test('text the browser selected while a word was composed stays selected when the keyboard finishes it', async ({ page }) => {
    await installKeyboard(page, 'alpha beta');
    await composeWord(page, 'gamma');
    await page.evaluate(() => {
      const text = (window as any).keyboard.find('alpha') as Text;
      getSelection()!.setBaseAndExtent(text, 0, text, text.length);
      (window as any).keyboard.finish('gamma');
    });
    await frame(page);
    expect(await page.evaluate(() => getSelection()!.toString())).toBe('alpha betagamma');
    await page.keyboard.type('X');
    expect(await md(page)).toBe('X');
  });

  test('a word finished with the selection outside the editor keeps its text and the caret after it', async ({ page }) => {
    await installKeyboard(page, 'alpha beta');
    await composeWord(page, 'gamma');
    await page.evaluate(() => {
      getSelection()!.removeAllRanges();
      (window as any).keyboard.finish('gamma');
    });
    await frame(page);
    expect(await md(page)).toBe('alpha betagamma');
    expect(await page.evaluate(() => (window as any).editor.getSelection().focus.offset)).toBe(15);
  });

  // Chromium ends a composition itself the way it does for a keyboard that
  // finishes the word: compositionend alone, with no input, and the selection
  // left where it is. Taking focus away makes it do that here.
  test.describe('in Chromium, which ends the composition itself', () => {
    test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium only');

    const finishWord = (page: Page) =>
      page.evaluate(() => {
        const root = document.getElementById('editor')!;
        root.blur();
        root.focus();
      });

    /** A point on the character `at` of the text that holds `word`. */
    const pointIn = (page: Page, word: string, at: number) =>
      page.evaluate(({ word, at }) => {
        const text = (window as any).keyboard.find(word) as Text;
        const range = document.createRange();
        range.setStart(text, at);
        range.setEnd(text, at + 1);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + 1, y: rect.top + rect.height / 2 };
      }, { word, at });

    test('a click in the composed paragraph puts the caret there once the word is finished', async ({ page }) => {
      await installKeyboard(page, 'alpha beta');
      await startComposing(page, ['gam', 'gamma']);
      const point = await pointIn(page, 'alpha', 2);
      await page.mouse.click(point.x, point.y);
      await finishWord(page);
      await frame(page);
      expect(await carets(page)).toEqual({ model: 2, dom: 2, collapsed: true });
      await page.keyboard.type('X');
      expect(await md(page)).toBe('alXpha betagamma');
    });

    test('a caret moved inside the composed word with no press stays there once the word is finished', async ({ page }) => {
      await installKeyboard(page, 'alpha beta');
      await startComposing(page, ['gam', 'gamma']);
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await finishWord(page);
      await frame(page);
      expect(await carets(page)).toEqual({ model: 13, dom: 13, collapsed: true });
      await page.keyboard.type('X');
      expect(await md(page)).toBe('alpha betagamXma');
    });

    test('a word finished with nothing moved leaves the caret after it', async ({ page }) => {
      await installKeyboard(page, 'alpha beta');
      await startComposing(page, ['gam', 'gamma']);
      await finishWord(page);
      await frame(page);
      expect(await carets(page)).toEqual({ model: 15, dom: 15, collapsed: true });
      await page.keyboard.type('X');
      expect(await md(page)).toBe('alpha betagammaX');
    });

    // The editor ends the composition for a press outside the composed paragraph.
    test('a click in another paragraph puts the caret there', async ({ page }) => {
      await installKeyboard(page, 'alpha\n\nbeta');
      await startComposing(page, ['gam', 'gamma']);
      const point = await pointIn(page, 'alpha', 2);
      await page.mouse.click(point.x, point.y);
      await frame(page);
      expect(await carets(page)).toEqual({ model: 2, dom: 2, collapsed: true });
      await page.keyboard.type('X');
      expect(await blocks(page)).toEqual(['p:alXpha', 'p:betagamma']);
    });
  });

  for (const order of ['end last', 'end first'] as const) {
    test(`a caret moved after the input method committed the word stays there (compositionend ${order.slice(4)})`, async ({ page }) => {
      await installKeyboard(page, 'alpha beta');
      await page.evaluate(async (order) => {
        (window as any).ime.compose(['gam'], 'gamma', order);
        // The move is the keyboard's next call, in a task of its own.
        await new Promise((r) => setTimeout(r, 0));
        (window as any).keyboard.caret('alpha', 2);
      }, order);
      await frame(page);
      expect(await carets(page)).toEqual({ model: 2, dom: 2, collapsed: true });
      await page.keyboard.type('X');
      expect(await md(page)).toBe('alXpha betagamma');
    });
  }
});

test('leaving an unfinished table composition keeps later typing in saved Markdown', async ({ page }) => {
  await page.evaluate(() => {
    const editor = (window as any).editor;
    editor.setMarkdown('outside\n\n| Feature | State |\n| --- | --- |\n| task | open |\n');
    const pos = { block: 1, offset: 0, cell: { row: 0, col: 0 } };
    editor.setSelection({ anchor: pos, focus: pos });
  });
  await installIme(page);
  await ime.start(page);
  await ime.update(page, '漢');
  await page.locator('#editor > p').click();
  await page.keyboard.press('End');
  await page.keyboard.type('X');
  const saved = await md(page);
  expect(saved).toContain('outsideX');
  expect(saved).toContain('漢Feature');
  await page.keyboard.press('Control+z');
  expect(await md(page)).not.toContain('outsideX');
  await page.keyboard.press('Control+Shift+z');
  expect(await md(page)).toBe(saved);
  await page.evaluate((text) => (window as any).editor.setMarkdown(text), saved);
  expect(await md(page)).toBe(saved);
});

for (const [order, browsers] of [['end last', 'Chromium, Safari'], ['end first', 'Firefox']] as const) {
  test.describe(`composition events, compositionend ${order.slice(4)} (${browsers})`, () => {
    test.beforeEach(async ({ page }) => installIme(page));

    for (const { steps, word, before, after } of [
      { steps: ['안녕하세', '안녕하세요'], word: '안녕하세요', before: '', after: '' },
      { steps: ['にほんご'], word: '日本語', before: '# Heading\n\n本文', after: '' },
      { steps: ['shu', 'shurufa'], word: '输入法', before: '**中文', after: '**\n下一行' },
    ]) {
      test(`source mode inserts an immediate space after ${word}`, async ({ page }) => {
        await page.evaluate(({ steps, word, before, after, order }) => {
          const editor = (window as any).editor;
          editor.setOptions({ mode: 'source' });
          editor.setMarkdown(before + after);
          const pos = { blockId: editor.state.doc.blocks[0].id, offset: before.length };
          editor.setSelection({ anchor: pos, focus: pos });
          (window as any).ime.compose(steps, word, order);
          // The space arrives before the editor repaints the line the IME edited.
          const root = document.getElementById('editor')!;
          root.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
          root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: ' ', bubbles: true, cancelable: true }));
        }, { steps, word, before, after, order });
        await frame(page);
        expect(await md(page)).toBe(before + word + ' ' + after);
        await page.keyboard.type('X');
        expect(await md(page)).toBe(before + word + ' X' + after);
      });
    }

    for (const mode of ['source', 'rich']) {
      test(`reconversion keeps a backward selection in ${mode} mode and undoes in one step`, async ({ page }) => {
        const selected = await page.evaluate(({ mode, order }) => {
          const editor = (window as any).editor;
          editor.setOptions({ mode });
          editor.setMarkdown('前かな後');
          editor.setSelection({ anchor: { block: 0, offset: 3 }, focus: { block: 0, offset: 1 } });
          const selection = getSelection()!;
          const root = document.getElementById('editor')!;
          root.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'かな' }));
          const range = selection.getRangeAt(0);
          const reading = range.toString();
          range.deleteContents();
          const text = document.createTextNode('仮名');
          range.insertNode(text);
          selection.collapse(text, 2);
          const end = () => root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '仮名' }));
          if (order === 'end first') end();
          root.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: '仮名', isComposing: order === 'end last' }));
          if (order === 'end last') end();
          return reading;
        }, { mode, order });
        expect(selected).toBe('かな');
        await frame(page);
        await page.keyboard.type('!');
        expect((await md(page)).trimEnd()).toBe('前仮名!後');
        await page.keyboard.press('ControlOrMeta+z');
        await page.keyboard.press('ControlOrMeta+z');
        expect((await md(page)).trimEnd()).toBe('前かな後');
      });
    }

    test('a document replacement waits for the last IME input and keeps undo history when requested', async ({ page }) => {
      await ime.start(page);
      await ime.update(page, 'kanji');
      await page.evaluate(() => {
        const editor = (window as any).editor;
        editor.setMarkdown('first');
        editor.setMarkdown('outside', { history: 'keep' });
      });
      expect(await md(page)).toBe('kanji\n');
      await ime.commit(page, '漢字', order);
      expect(await md(page)).toBe('outside');
      await page.keyboard.press('ControlOrMeta+z');
      expect(await md(page)).toBe('漢字\n');
    });

    test('the first space after a deferred document replacement edits the new document', async ({ page }) => {
      await page.evaluate((order) => {
        const editor = (window as any).editor;
        editor.setOptions({ mode: 'source' });
        const ime = (window as any).ime;
        ime.start();
        ime.update('ni');
        editor.setMarkdown('旧');
        editor.setMarkdown('');
        ime.commit('你', order);
        document.getElementById('editor')!.dispatchEvent(new InputEvent('beforeinput', {
          bubbles: true, cancelable: true, inputType: 'insertText', data: ' ',
        }));
      }, order);
      await frame(page);
      expect(await md(page)).toBe(' ');
    });

    test('the model follows the composition, and it is one undo step', async ({ page }) => {
      await ime.start(page);
      await ime.update(page, 'k');
      await ime.update(page, 'か');
      expect(await md(page)).toBe('か\n');
      await expect(page.locator('#editor > p')).not.toHaveClass(/(^|\s)mbe-empty(\s|$)/);
      await ime.commit(page, '漢', order);
      expect(await md(page)).toBe('漢\n');
      await expect(page.locator('#editor')).toHaveText('漢');
      await page.keyboard.type('!');
      await page.keyboard.press('Control+z');
      expect(await md(page)).toBe('漢\n');
      await page.keyboard.press('Control+z');
      expect(await md(page)).toBe('');
    });

    test('in the middle of text, and inside bold text', async ({ page }) => {
      await page.keyboard.type('ab');
      await page.keyboard.press('ArrowLeft');
      await ime.compose(page, ['ㅎ', '한'], '한', order);
      await page.keyboard.type('c');
      expect(await md(page)).toBe('a한cb\n');
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Control+b');
      await page.keyboard.type('xy');
      await page.keyboard.press('ArrowLeft');
      await ime.compose(page, ['中'], '中', order);
      expect(await md(page)).toBe('a한cb\n\n**x中y**\n');
    });

    test('marks chosen before composing apply to all of the composed text', async ({ page }) => {
      await page.keyboard.press('Control+b');
      await ime.compose(page, ['k', 'か'], '漢字', order);
      expect(await md(page)).toBe('**漢字**\n');
      await expect(page.locator('#editor strong')).toHaveText('漢字');
    });

    test('over a selection spanning blocks', async ({ page }) => {
      await page.keyboard.type('one');
      await page.keyboard.press('Enter');
      await page.keyboard.type('two');
      await page.keyboard.press('Shift+ArrowUp');
      await ime.compose(page, ['中'], '中', order);
      expect(await md(page)).toBe('one中\n');
      await page.keyboard.press('ControlOrMeta+z');
      expect(await md(page)).toBe('one\n\ntwo\n');
    });

    test('in a heading, a list item, a quote, a code block and a table cell', async ({ page }) => {
      await page.keyboard.type('## ');
      await ime.compose(page, ['見'], '見出し', order);
      await page.keyboard.press('Enter');
      await page.keyboard.type('- ');
      await ime.compose(page, ['に'], 'にほん', order);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.type('> ');
      await ime.compose(page, ['引'], '引用', order);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.type('```');
      await page.keyboard.press('Enter');
      await ime.compose(page, ['代'], '代码', order);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.type('/table');
      await page.keyboard.press('Enter');
      await ime.compose(page, ['表'], '表', order);
      expect(await blocks(page)).toEqual(['h2:見出し', 'ul0:にほん', 'quote:引用', 'code():代码', 'table:表||/||/||']);
    });

    test('Korean: two syllables in one keystroke', async ({ page }) => {
      // 간, then ㅏ commits 가 and starts 나 before the next frame.
      await page.evaluate((order) => {
        const ime = (window as any).ime;
        ime.start();
        ime.update('가');
        ime.update('간');
        ime.commit('가', order);
        ime.compose(['나'], '나', order);
      }, order);
      await frame(page);
      expect(await md(page)).toBe('가나\n');
      await expect(page.locator('#editor')).toHaveText('가나');
    });

    test('a full-width slash opens the slash menu', async ({ page }) => {
      await ime.compose(page, ['／'], '／', order);
      await expect(page.locator('.mbe-slash-menu')).toBeVisible();
    });
  });
}

// WebKit commits a composition by deleting the composed text and then inserting
// the committed text. When the composed text is the block's whole text, the
// delete removes the block's element, and the committed text lands in the
// root, outside every block: a text node for a paragraph, and for a heading
// `<span style="font-size: …"><b>` before the line break it left. Desktop Safari goes from the reading
// straight to this commit, so the word picked is only ever in that text node:
// the editor kept the reading and rendered it back (usememos/memos#6547).
test.describe('a composition that is the whole text of a block the browser removes on commit (WebKit order)', () => {
  /**
   * The delete step of the commit, then the committed text if there is any, then compositionend.
   * Returns where the browser's caret is right after: the block's index in the root and the
   * offset, or null outside every block. Read before anything else runs: a selectionchange for
   * a caret left outside the blocks would move the editor's caret to another block.
   */
  async function commitReplacingBlock(page: Page, text: string, styled = false) {
    const caret = await page.evaluate(({ text, styled }) => {
      const root = document.getElementById('editor')!;
      const send = (type: string, inputType: string, data: string | null) =>
        root.dispatchEvent(new InputEvent(type, { bubbles: true, cancelable: false, inputType, data, isComposing: true }));
      send('beforeinput', 'deleteCompositionText', null);
      const filler = document.createElement('br');
      getSelection()!.focusNode!.parentElement!.closest('#editor > *')!.replaceWith(filler);
      getSelection()!.collapse(root, Array.prototype.indexOf.call(root.childNodes, filler));
      send('input', 'deleteCompositionText', null);
      if (text) {
        send('beforeinput', 'insertFromComposition', text);
        const node = document.createTextNode(text);
        if (styled) {
          const span = document.createElement('span');
          span.style.fontSize = '20px';
          span.appendChild(document.createElement('b')).appendChild(node);
          filler.before(span);
        } else {
          filler.replaceWith(node);
        }
        getSelection()!.collapse(node, text.length);
        send('input', 'insertFromComposition', text);
      }
      root.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: text }));
      const { focusNode, focusOffset } = getSelection()!;
      const block = (focusNode instanceof Element ? focusNode : focusNode!.parentElement)!.closest('#editor > *');
      return block?.hasAttribute('data-block-id') ? [Array.prototype.indexOf.call(root.children, block), focusOffset] : null;
    }, { text, styled });
    await frame(page);
    return caret;
  }

  test.beforeEach(async ({ page }) => installIme(page));

  test('the committed word replaces the reading', async ({ page }) => {
    await ime.start(page);
    await ime.update(page, 'ce');
    await ime.update(page, "ce'shi");
    expect(await md(page)).toBe("ce'shi\n");
    expect(await commitReplacingBlock(page, '测试')).toEqual([0, 2]);
    expect(await md(page)).toBe('测试\n');
    expect(await blocks(page)).toEqual(['p:测试']);
    await expect(page.locator('#editor')).toHaveText('测试');
    // The caret is after the word, and the commit is one undo step.
    await page.keyboard.type('x');
    expect(await md(page)).toBe('测试x\n');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    expect(await md(page)).toBe('');
  });

  test('between other blocks, in a heading, and with a mark chosen before composing', async ({ page }) => {
    await page.keyboard.type('one');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('three');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.type('## ');
    await page.keyboard.press('Control+b');
    await ime.start(page);
    await ime.update(page, "ce'shi");
    // The caret goes back into the block at once, not to the block after it.
    expect(await commitReplacingBlock(page, '测试', true)).toEqual([1, 2]);
    expect(await md(page)).toBe('one\n\n## **测试**\n\nthree\n');
    await page.keyboard.type('x');
    expect(await md(page)).toBe('one\n\n## **测试x**\n\nthree\n');
  });

  test('a composition deleted without a commit leaves the block empty', async ({ page }) => {
    await page.keyboard.press('Enter');
    await page.keyboard.type('two');
    await page.keyboard.press('ArrowUp');
    await ime.start(page);
    await ime.update(page, 'ce');
    expect(await commitReplacingBlock(page, '')).toEqual([0, 0]);
    expect(await blocks(page)).toEqual(['p:', 'p:two']);
    await page.keyboard.type('x');
    expect(await blocks(page)).toEqual(['p:x', 'p:two']);
  });
});

// Mobile keyboards

/** Sends input the way an Android keyboard can: a beforeinput that cannot be cancelled, then the DOM change. */
async function uncancelableInsert(page: Page, text: string) {
  await page.evaluate((text) => {
    const root = document.getElementById('editor')!;
    root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: text, cancelable: false, bubbles: true }));
    const sel = getSelection()!;
    sel.getRangeAt(0).insertNode(document.createTextNode(text));
    sel.collapseToEnd();
    root.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true }));
  }, text);
  await frame(page);
}

test('input that cannot be cancelled is applied once, and shortcuts still work', async ({ page }) => {
  await page.keyboard.type('ab');
  await uncancelableInsert(page, 'x');
  expect(await md(page)).toBe('abx\n');
  await page.keyboard.press('Enter');
  await uncancelableInsert(page, '-');
  await uncancelableInsert(page, ' ');
  await page.keyboard.type('item');
  expect(await blocks(page)).toEqual(['p:abx', 'ul0:item']);
});

/**
 * An autocorrect replacement: `inputType` over the characters `from`–`to` of
 * the first block's text. Returns whether the editor handled it, or
 * 'unsupported' when the engine drops target ranges on events made by a script.
 */
async function replaceWord(page: Page, inputType: 'insertText' | 'insertReplacementText', from: number, to: number, text: string) {
  return page.evaluate(
    ({ inputType, from, to, text }) => {
      const p = document.querySelector('#editor > p')!;
      const node = p.firstChild as Text;
      const range = new StaticRange({ startContainer: node, startOffset: from, endContainer: node, endOffset: to });
      const init: InputEventInit = { inputType, cancelable: true, bubbles: true, targetRanges: [range] };
      if (inputType === 'insertText') init.data = text;
      else {
        init.dataTransfer = new DataTransfer();
        init.dataTransfer.setData('text/plain', text);
      }
      const event = new InputEvent('beforeinput', init);
      if (event.getTargetRanges().length === 0) return 'unsupported';
      return !document.getElementById('editor')!.dispatchEvent(event);
    },
    { inputType, from, to, text },
  );
}

test('autocorrect and word suggestions replace the word they cover', async ({ page }) => {
  await page.keyboard.type('I saw teh');
  // iOS and Android send the replacement with a target range over the word.
  const handled = await replaceWord(page, 'insertText', 6, 9, 'the');
  test.skip(handled === 'unsupported', 'This engine drops target ranges on events made by a script');
  expect(handled).toBe(true);
  expect(await md(page)).toBe('I saw the\n');
  await page.keyboard.type(' cta');
  expect(await replaceWord(page, 'insertReplacementText', 10, 13, 'cat')).toBe(true);
  expect(await md(page)).toBe('I saw the cat\n');
  await page.keyboard.type('!');
  expect(await md(page)).toBe('I saw the cat!\n');
});
