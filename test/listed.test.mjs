import test from 'node:test';
import assert from 'node:assert/strict';
import { addListed } from '../src/listed.js';
import { eventCard } from '../src/board.js';

test('新上市公司按标题补代码，排在 AI 给的后面，不重复', () => {
  assert.equal(addListed('Anthropic(ANT.O)尾盘快速拉升', ''), 'ANT');
  assert.equal(addListed('SpaceX to use Bloom fuel cells', 'BE'), 'BE,SPCX');
  assert.equal(addListed('Tesla-SpaceX merger', 'TSLA,SPCX'), 'TSLA,SPCX');
  assert.equal(addListed('Nvidia up', 'NVDA'), 'NVDA');
});

test('事件卡片：AI 没给代码的 Anthropic 消息也能关联 ANT', () => {
  const now = Date.now();
  const items = [0, 1, 2, 3, 4].map((k) => ({ id: 'x' + k, source: 'Reuters', title: 'Anthropic research on lattice crypto ' + k, ts: now - k * 6e5, score: 6, tickers: '' }));
  assert.deepEqual(eventCard('Anthropic', items, items.map((i) => i.ts), now).tickers, ['ANT']);
});
