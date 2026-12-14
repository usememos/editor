import { blocks, expect, md, test } from './helpers';

test.beforeEach(async ({ page }) => {
  await page.goto('/?empty');
  await page.locator('#editor').click();
});

async function paste(page: import('@playwright/test').Page, data: Record<string, string>) {
  await page.evaluate((d) => {
    const dt = new DataTransfer();
    for (const [k, v] of Object.entries(d)) dt.setData(k, v);
    document.getElementById('editor')!.dispatchEvent((window as any).clipboardEvent('paste', dt));
  }, data);
}

test('closing image Markdown after pasting a URL embeds it, and Backspace restores the text', async ({ page }) => {
  const url = 'https://example.org/photo(2).png?size=large&v=1';
  await page.route(url, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }));
  await page.keyboard.type('![](');
  await paste(page, { 'text/plain': url });
  await expect(page.locator('#editor a')).toHaveAttribute('href', url);
  await page.keyboard.type(')');
  await expect(page.locator('#editor img')).toHaveAttribute('src', url);
  expect(await md(page)).toBe(`![](${url})\n`);
  await page.keyboard.press('Backspace');
  expect(await blocks(page)).toEqual([`p:![](${url})`]);
  await expect(page.locator('#editor a')).toHaveAttribute('href', url);
});

test('a bare image URL stays a link, and typed and pasted image Markdown respect the image policy', async ({ page }) => {
  const url = 'https://example.org/photo.png';
  await page.evaluate(() => {
    (window as any).editor.setOptions({ resolveUrl: (url: string, kind: string) => (kind === 'image' ? null : url) });
  });
  await paste(page, { 'text/plain': url });
  await expect(page.locator('#editor a')).toHaveAttribute('href', url);
  await page.keyboard.type(' ');
  const source = `![chart](${url})`;
  await page.keyboard.type(source);
  await page.keyboard.type(' ');
  await paste(page, { 'text/plain': source });
  await expect(page.locator('#editor .mbe-image-unavailable')).toHaveText(['chart', 'chart']);
  await expect(page.locator('#editor img')).toHaveCount(0);
  expect(await md(page)).toBe(`${url} ${source} ${source}\n`);
});

test('pasting Markdown inserts blocks', async ({ page }) => {
  await page.keyboard.type('ab');
  await page.keyboard.press('ArrowLeft');
  await paste(page, { 'text/plain': 'one\n\n## two\n\n**three**' });
  expect(await md(page)).toBe('aone\n\n## two\n\n**three**b\n');
  await page.keyboard.type('!');
  // "**three!**b" would not parse as bold (a closing "**" after punctuation must not touch a letter),
  // so the serializer writes the letter as a character reference.
  expect(await md(page)).toBe('aone\n\n## two\n\n**three!**&#98;\n');
  expect(await blocks(page)).toEqual(['p:aone', 'h2:two', 'p:three!b']);
});

test('pasting HTML from a web page', async ({ page }) => {
  await paste(page, {
    'text/plain': 'Title Some bold text one two',
    'text/html': '<h1>Title</h1><p>Some <b>bold</b> text</p><ul><li>one</li><li>two</li></ul>',
  });
  expect(await blocks(page)).toEqual(['h1:Title', 'p:Some bold text', 'ul0:one', 'ul0:two']);
  expect(await md(page)).toBe('# Title\n\nSome **bold** text\n\n- one\n- two\n');
});

test('pasting from Google Docs keeps bold set by styles, not the wrapper', async ({ page }) => {
  const html =
    '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1234"><p dir="ltr"><span style="font-weight:400">Hello </span><span style="font-weight:700">world</span></p></b>';
  await paste(page, { 'text/plain': 'Hello world', 'text/html': html });
  expect(await md(page)).toBe('Hello **world**\n');
});

test('pasting Markdown copied from a code editor reads the text as Markdown', async ({ page }) => {
  // VS Code writes the source as colored lines, with its own clipboard type.
  await paste(page, {
    'text/plain': '# Title\n\nSome **bold** text',
    'text/html':
      '<div style="font-family: Menlo, monospace;"><div><span style="color: #569cd6;font-weight: bold;"># Title</span></div><br><div><span>Some </span><span style="font-weight: bold;">**bold**</span><span> text</span></div></div>',
    'vscode-editor-data': '{"version":1,"mode":"markdown"}',
  });
  expect(await blocks(page)).toEqual(['h1:Title', 'p:Some bold text']);
  // A terminal or another editor: colored lines with no formatting.
  await page.keyboard.press('Enter');
  await paste(page, { 'text/plain': '- one\n- two', 'text/html': '<div><span style="color: #ccc">- one</span></div><div><span>- two</span></div>' });
  expect(await blocks(page)).toEqual(['h1:Title', 'p:Some bold text', 'ul0:one', 'ul0:two']);
});

test('a pasted URL with any scheme the URL policy allows becomes a link', async ({ page }) => {
  // The default policy drops obsidian: and slack:, so the URL stays text.
  await paste(page, { 'text/plain': 'obsidian://open?vault=x' });
  expect(await md(page)).toBe('obsidian://open?vault=x\n');
  await page.evaluate(() => {
    const { defaultResolveUrl } = (window as any).core;
    (window as any).editor.setOptions({
      resolveUrl: (url: string, kind: string) => (/^(obsidian|slack):/.test(url) ? url : defaultResolveUrl(url, kind)),
    });
  });
  await page.evaluate(() => (window as any).editor.setMarkdown(''));
  await page.locator('#editor').click();
  // On its own: a link that saves as an autolink and can be opened.
  await paste(page, { 'text/plain': ' obsidian://open?vault=x\n' });
  expect(await md(page)).toBe('<obsidian://open?vault=x>\n');
  await expect(page.locator('#editor a.mbe-link')).toHaveAttribute('href', 'obsidian://open?vault=x');
  // Over selected text: the text becomes the link's text.
  await page.keyboard.press('Enter');
  await page.keyboard.type('chat');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');
  await paste(page, { 'text/plain': 'slack://open' });
  expect(await md(page)).toBe('<obsidian://open?vault=x>\n\n[chat](slack://open)\n');
  // A scheme the policy still drops, and text that only looks like one, stay text.
  for (const text of ['javascript://alert(1)', 'note: obsidian://x']) {
    await page.evaluate(() => (window as any).editor.setMarkdown(''));
    await page.locator('#editor').click();
    await paste(page, { 'text/plain': text });
    expect(await md(page)).toBe(text + '\n');
    expect(await page.locator('#editor a.mbe-link').count()).toBe(0);
  }
});

for (const url of ['https://example.com/', 'obsidian://open?vault=notes']) {
  for (const [name, from, to] of [['caret', 3, 3], ['selection', 2, 5], ['whole span', 0, 7]] as const) {
    test(`pasting ${url} in inline code at ${name} keeps it literal`, async ({ page }) => {
      await page.evaluate(({ from, to }) => {
        const editor = (window as any).editor;
        editor.setOptions({ resolveUrl: (url: string) => url });
        editor.setMarkdown('`literal`\n');
        editor.setSelection({ anchor: { block: 0, offset: from }, focus: { block: 0, offset: to } });
      }, { from, to });
      await paste(page, { 'text/plain': url });
      const text = 'literal'.slice(0, from) + url + 'literal'.slice(to);
      expect(await md(page)).toBe('`' + text + '`\n');
      await expect(page.locator('#editor code')).toHaveText(text);
      await expect(page.locator('#editor a.mbe-link')).toHaveCount(0);
      await page.keyboard.press('ControlOrMeta+z');
      expect(await md(page)).toBe('`literal`\n');
    });
  }
}

for (const start of ['divider', 'paragraph end', 'empty paragraph', 'table cell'] as const) {
  test(`pasting from ${start} through inline code keeps the selected format`, async ({ page }) => {
    await page.evaluate((start) => {
      const editor = (window as any).editor;
      if (start === 'table cell') {
        editor.setMarkdown('| before | `literal` |\n| --- | --- |\n');
        editor.setSelection({
          anchor: { block: 0, cell: { row: 0, col: 0 }, offset: 6 },
          focus: { block: 0, cell: { row: 0, col: 1 }, offset: 7 },
        });
      } else {
        editor.setMarkdown((start === 'divider' ? '---' : 'before') + '\n\n`literal`\n');
        if (start === 'empty paragraph') {
          editor.setSelection({ anchor: { block: 0, offset: 0 }, focus: { block: 0, offset: 6 } });
          editor.commands.insertText('');
        }
        editor.setSelection({
          anchor: { block: 0, offset: start === 'paragraph end' ? 6 : 0 },
          focus: { block: 1, offset: 7 },
        });
      }
    }, start);
    await paste(page, { 'text/plain': 'https://example.com/' });
    await expect(page.locator('#editor code')).toHaveText('https://example.com/');
    await expect(page.locator('#editor a.mbe-link')).toHaveCount(0);
    expect(await md(page)).not.toContain('literal');
  });
}

test('pasting over an inline code span preserves the surrounding prose', async ({ page }) => {
  await page.evaluate(() => {
    const editor = (window as any).editor;
    editor.setMarkdown('before `literal` after\n');
    editor.setSelection({ anchor: { block: 0, offset: 7 }, focus: { block: 0, offset: 14 } });
  });
  await paste(page, { 'text/plain': 'https://example.com/' });
  expect(await md(page)).toBe('before `https://example.com/` after\n');
  await expect(page.locator('#editor code')).toHaveText('https://example.com/');
  await expect(page.locator('#editor a.mbe-link')).toHaveCount(0);
});

test('pasting rich content into inline code inserts its plain text', async ({ page }) => {
  await page.evaluate(() => {
    const editor = (window as any).editor;
    editor.setMarkdown('**`literal`**\n');
    editor.setSelection({ anchor: { block: 0, offset: 0 }, focus: { block: 0, offset: 7 } });
  });
  await paste(page, { 'text/plain': '**bold** https://example.com/', 'text/html': '<b>bold</b> <a href="https://example.com/">https://example.com/</a>' });
  expect(await md(page)).toBe('**`**bold** https://example.com/`**\n');
  await expect(page.locator('#editor strong code')).toHaveText('**bold** https://example.com/');
  await expect(page.locator('#editor a.mbe-link')).toHaveCount(0);
});

test('inline code paste follows the active mark toggle', async ({ page }) => {
  await page.evaluate(() => (window as any).editor.commands.toggleCode());
  await paste(page, { 'text/plain': 'https://example.com/' });
  expect(await md(page)).toBe('`https://example.com/`\n');
  await page.evaluate(() => (window as any).editor.commands.toggleCode());
  await paste(page, { 'text/plain': 'https://other.example/' });
  await expect(page.locator('#editor a.mbe-link')).toHaveAttribute('href', 'https://other.example/');
  await expect(page.locator('#editor code')).toHaveText('https://example.com/');
});

test('Ctrl+Shift+V pastes plain text without parsing Markdown', async ({ page }) => {
  // Simulate the keystroke without triggering the browser's own paste, then the paste event.
  await page.evaluate(() =>
    document.getElementById('editor')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, metaKey: true, shiftKey: true, bubbles: true })),
  );
  await paste(page, { 'text/plain': '# not a heading' });
  expect(await blocks(page)).toEqual(['p:# not a heading']);
});

test('copy then paste inside the editor round-trips through Markdown', async ({ page }) => {
  await page.keyboard.type('## Head');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- item');
  await page.keyboard.press('Control+a');
  const data = await page.evaluate(() => {
    const dt = new DataTransfer();
    document.getElementById('editor')!.dispatchEvent((window as any).clipboardEvent('copy', dt));
    return { 'text/plain': dt.getData('text/plain'), 'text/html': dt.getData('text/html') };
  });
  expect(data['text/plain']).toBe('## Head\n\n- item');
  expect(data['text/html']).toContain('<h2>');
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await paste(page, data);
  expect(await blocks(page)).toEqual(['h2:Head', 'ul0:item', 'h2:Head', 'ul0:item']);
});

test('undo after paste removes the whole paste', async ({ page }) => {
  await page.keyboard.type('x');
  await paste(page, { 'text/plain': 'a\n\nb\n\nc' });
  await page.keyboard.press('Control+z');
  expect(await blocks(page)).toEqual(['p:x']);
});

test('text selected inside a code block copies as code, and pastes as text into a paragraph', async ({ page }) => {
  await page.keyboard.type('```sh ');
  await page.keyboard.type('echo *hi*');
  for (let i = 0; i < 'echo *hi*'.length; i++) await page.keyboard.press('Shift+ArrowLeft');
  const data = await page.evaluate(() => {
    const dt = new DataTransfer();
    document.getElementById('editor')!.dispatchEvent((window as any).clipboardEvent('copy', dt));
    return { 'text/plain': dt.getData('text/plain'), 'text/html': dt.getData('text/html') };
  });
  // Raw text for a terminal; the escaped Markdown rides with the HTML for the editor.
  expect(data['text/plain']).toBe('echo *hi*');
  expect(data['text/html']).toContain(`data-mbe-markdown="${encodeURIComponent('echo \\*hi\\*')}"`);
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowDown'); // adds a paragraph below the code block that ends the document
  await paste(page, data);
  expect(await blocks(page)).toEqual(['code(sh):echo *hi*', 'p:echo *hi*']);
  // Into a code block it goes as code.
  await page.locator('#editor .mbe-code pre').click();
  await page.keyboard.press('End');
  await paste(page, data);
  expect(await blocks(page)).toEqual(['code(sh):echo *hi*echo *hi*', 'p:echo *hi*']);
});

test('a word selected in a heading copies as text, not as a heading', async ({ page }) => {
  await page.keyboard.type('## Big title');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  const data = await page.evaluate(() => {
    const dt = new DataTransfer();
    document.getElementById('editor')!.dispatchEvent((window as any).clipboardEvent('copy', dt));
    return { 'text/plain': dt.getData('text/plain'), 'text/html': dt.getData('text/html') };
  });
  expect(data['text/plain']).toBe('le');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await paste(page, data);
  expect(await blocks(page)).toEqual(['h2:Big title', 'p:le']);
});
