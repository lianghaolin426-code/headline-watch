import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPage } from '../src/page.js';

// 2026-12-01：事件页拼接时少了一个 +，变成“字符串(…)”被当函数调用，点事件没反应。这里挡住这一类错误
test('page script parses and has no string-then-call slips', () => {
  const html = renderPage({});
  const scripts = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  assert.ok(scripts.length > 0);
  for (const s of scripts) {
    assert.doesNotThrow(() => new Function(s));
    assert.equal(/['"]\)\(/.test(s.replace(/\(['"]\)\(/g, '')) && /:''\)\(|:""\)\(/.test(s), false);
  }
});
