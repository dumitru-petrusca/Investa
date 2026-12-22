import test from 'node:test';
import assert from 'node:assert/strict';

import { renderMarkdown } from '../src/markdown.js';

test('[R45] renders headings, emphasis, lists, tables, code blocks, and blockquotes', () => {
  const md = [
    '## Portfolio Review',
    '',
    'Your **AAPL** position is *up* `33.33%`.',
    '',
    '- Trim AAPL',
    '- Add VOO',
    '',
    '| Ticker | Weight |',
    '| --- | --- |',
    '| AAPL | 50.0% |',
    '',
    '> Not financial advice.',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.match(html, /<h2>Portfolio Review<\/h2>/);
  assert.match(html, /<strong>AAPL<\/strong>/);
  assert.match(html, /<em>up<\/em>/);
  assert.match(html, /<code>33\.33%<\/code>/);
  assert.match(html, /<ul><li>Trim AAPL<\/li><li>Add VOO<\/li><\/ul>/);
  assert.match(html, /<table><thead><tr><th>Ticker<\/th><th>Weight<\/th><\/tr><\/thead>/);
  assert.match(html, /<blockquote><p>Not financial advice\.<\/p><\/blockquote>/);
});

test('[R79] escapes raw HTML/scripts and blocks non-http(s) links while opening safe links in new tab', () => {
  const evil = [
    '<script>alert(1)</script><img src=x onerror=alert(2)>',
    '[click](javascript:alert(3))',
    '[data](data:text/html,<script>alert(4)</script>)',
    '[safe](https://example.com/a?x=1&y=2)',
  ].join('\n\n');

  const html = renderMarkdown(evil);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('javascript:'), false);
  assert.equal(html.includes('data:text/html'), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(
    html,
    /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">safe<\/a>/,
  );
});
