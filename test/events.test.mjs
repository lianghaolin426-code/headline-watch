import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { mergeStories, storyAlias, resolveAlias, _resetAlias } from '../src/events.js';
import { attachFullText, fullTextSelfTest } from '../src/fulltext.js';
import { deskPaste, deskState } from '../src/desk.js';
import { metaGet, metaSet } from '../src/dbguard.js';
import { claudeReset } from '../src/claude.js';

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  for (const s of ['ALTER TABLE items ADD COLUMN story TEXT', 'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT, updated INTEGER)']) {
    try {
      db.exec(s);
    } catch {}
  }
  const prep = (sql) => {
    let args = [];
    const s = { bind: (...a) => ((args = a), s), all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) };
    return s;
  };
  return { prepare: prep, batch: async (l) => Promise.all(l.map((x) => x.run())), raw: db };
}
const NOW = Date.UTC(2026, 10, 26, 9, 0);
const claude = (text, calls = []) => ({ messages: { create: async (req) => (calls.push(req), { stop_reason: 'end_turn', usage: { input_tokens: 2000, output_tokens: 300 }, content: [{ type: 'text', text }] }) } });

test('mergeStories folds reactions into the action, remembers aliases, and stays quiet when nothing is new', async () => {
  claudeReset();
  _resetAlias();
  const DB = d1();
  const ins = DB.raw.prepare('INSERT INTO items (id, source, title, body, url, ts, seen_at, score, topic, tickers, story) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const rows = [
    ['a', 'US unveils tariff plan on 14 partners', 8, 'Tariffs|关税', '美国公布对14个贸易伙伴的关税计划'],
    ['b', '美国公布新关税计划', 7, 'Tariffs|关税', '美国公布对14个贸易伙伴的关税计划'],
    ['c', 'Japan protests planned 15% US tariff', 6, 'Tariffs|关税', '日本抗议美国关税'],
    ['d', 'Singapore very disappointed by new US tariffs', 3, 'Tariffs|关税', '新加坡对美国新关税表示失望'],
    ['e', 'Singapore urges US to reconsider tariffs', 6, 'Tariffs|关税', '新加坡对美国新关税表示失望'],
    ['f', 'Nvidia halts chip deliveries', 10, 'Nvidia|英伟达', '英伟达暂停对东南亚芯片交付'],
  ];
  rows.forEach(([id, title, score, topic, story], k) => ins.run(id, 'CNBC', title, '', 'https://x/' + id, NOW - 3_600_000 + k * 1000, NOW, score, topic, '', story));
  const calls = [];
  const env = { DB, CLAUDE_CLIENT: claude('{"groups": [[1, 2, 3]]}', calls) };
  // 清单按最新消息排：新加坡(1) 日本(2) 关税计划(3) 英伟达... 先看一眼顺序再给答案
  const dry = await mergeStories(env, { now: NOW, dry: true });
  assert.equal(dry.list, 4);
  const order = dry.names.map((n) => n.replace(/ \(\d+\)$/, ''));
  const idx = (p) => order.findIndex((n) => n.startsWith(p)) + 1;
  env.CLAUDE_CLIENT = claude(JSON.stringify({ groups: [[idx('美国公布'), idx('日本'), idx('新加坡')]] }), calls);
  const r = await mergeStories(env, { now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.merges, [{ canon: '美国公布对14个贸易伙伴的关税计划', aliases: ['日本抗议美国关税', '新加坡对美国新关税表示失望'] }]);
  assert.equal(r.moved, 3); // 含 3 分的那条
  assert.equal(DB.raw.prepare("SELECT COUNT(*) AS n FROM items WHERE story = '美国公布对14个贸易伙伴的关税计划'").get().n, 5);
  assert.deepEqual(calls.at(-1).thinking, { type: 'adaptive' });
  const alias = await storyAlias(env, NOW);
  assert.equal(resolveAlias('日本抗议美国关税', alias), '美国公布对14个贸易伙伴的关税计划');
  // 没有新事件：不再调模型
  const n = calls.length;
  const again = await mergeStories(env, { now: NOW + 600_000 });
  assert.equal(again.fresh, 0);
  assert.equal(calls.length, n);
});

test('attachFullText reads listed sources once, stores them, skips unlisted ones; self-test records health', async () => {
  const DB = d1();
  const body = '<article>' + '<p>The company said on Thursday that it would raise output next year, citing demand.</p>'.repeat(8) + '</article>';
  let hits = 0;
  const fetcher = async (u) => {
    if (String(u).endsWith('/robots.txt')) return new Response('', { status: 200 });
    hits++;
    return String(u).includes('bad') ? new Response('no', { status: 403 }) : new Response(body, { status: 200 });
  };
  const srcs = () => [
    { n: 1, id: 'x1', source: 'CNBC', url: 'https://cnbc.example/a', k: 'h', body: '', score: 8 },
    { n: 2, id: 'x2', source: 'Nasdaq', url: 'https://nasdaq.example/a', k: 'h', body: '', score: 9 },
    { n: 3, id: 'x3', source: 'Argaam', url: 'https://arab.example/bad', k: 's', body: 'short', score: 7 },
    { n: 4, id: 'x4', source: 'BBC Business', url: 'https://bbc.example/a', k: 'f', body: 'already full', score: 7 },
  ];
  const env = { DB };
  const a = srcs();
  const r = await attachFullText(env, a, { fetcher, now: NOW });
  assert.deepEqual([r.got, r.fetched, r.failed], [1, 2, [{ source: 'Argaam', error: 'refused' }]]);
  assert.equal(a[0].k, 'f');
  assert.ok(a[0].full && a[0].body.startsWith('The company said'));
  assert.equal(a[1].k, 'h'); // Nasdaq 不在名单里
  assert.equal(hits, 2);
  // 第二次：存过的直接用，刚失败的不再试
  const b = srcs();
  const r2 = await attachFullText(env, b, { fetcher, now: NOW + 60_000 });
  assert.deepEqual([r2.got, r2.fetched], [1, 0]);
  assert.equal(hits, 2);
  // 自检：第 200 分钟试名单里第一个来源
  DB.raw.prepare('INSERT INTO items (id, source, title, body, url, ts, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('w1', '华尔街见闻文章', 't', '', 'https://w.example/bad', NOW, NOW);
  const day = Date.UTC(2026, 10, 27, 0, 0) + 200 * 60_000;
  const t = await fullTextSelfTest(env, { now: day, fetcher, metaGet, metaSet });
  assert.equal(t.source, '华尔街见闻文章');
  assert.equal(t.ok, false);
  assert.equal(t.fails, 1);
  assert.equal(await fullTextSelfTest(env, { now: day - 60_000, fetcher, metaGet, metaSet }), null);
});

test('deskPaste stores pasted text without calling the model', async () => {
  claudeReset();
  const DB = d1();
  const calls = [];
  const env = { DB, CLAUDE_CLIENT: claude('x', calls) };
  await deskState(env, { now: NOW }); // 没有表也不报错
  assert.equal((await deskPaste(env, { run: 1, rank: 1, paste: { label: 'FT', text: 'y'.repeat(300) }, now: NOW })).error, 'no_topic');
  DB.raw.prepare('INSERT INTO desk_runs (id, ts, slot, n, topics, usd, model) VALUES (1, ?, ?, 1, ?, 0, ?)').run(NOW, 'manual', JSON.stringify([{ rank: 1, title_zh: '甲', title_en: 'A', ids: [], stories: [] }]), 'm');
  assert.equal((await deskPaste(env, { run: 1, rank: 1, paste: { label: 'FT', text: 'short' }, now: NOW })).error, 'paste_short');
  const r = await deskPaste(env, { run: 1, rank: 1, paste: { label: 'FT 11-26', text: '正文'.repeat(200) }, now: NOW });
  assert.deepEqual(r, { ok: true, n: 1 });
  const st = await deskState(env, { now: NOW });
  assert.deepEqual(st.pasted[1], [{ label: 'FT 11-26', len: 400 }]);
  assert.equal(st.dossiers[1], undefined); // 只贴了全文，不算有档案
  assert.equal((await deskPaste(env, { run: 1, rank: 1, drop: 0, now: NOW })).n, 0);
  assert.equal(calls.length, 0);
});

test('snapTitle flags titles stuck on one moment of the price', async () => {
  const { snapTitle } = await import('../src/events.js');
  assert.equal(snapTitle('Cerebras盘前大涨15%'), true);
  assert.equal(snapTitle('Cerebras soars 19% premarket'), true);
  assert.equal(snapTitle('Cerebras联手英伟达股价大涨'), false);
  assert.equal(snapTitle('黄仁勋复任英伟达CEO'), false);
});

test('mergeStories files storyless items and small reactions into the big event, but never items the editor moved out', async () => {
  claudeReset();
  _resetAlias();
  const DB = d1();
  DB.raw.exec('CREATE TABLE IF NOT EXISTS ev_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ev INTEGER NOT NULL, name TEXT, act TEXT NOT NULL, note TEXT, snap TEXT)');
  const ins = DB.raw.prepare("INSERT INTO items (id, source, title, body, url, ts, seen_at, score, topic, tickers, story, score_by, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', ?)");
  const rows = [
    ['a', 'Warren Buffett dies at 96', 10, 'Berkshire|伯克希尔', '巴菲特去世，享年96岁', 'f'],
    ['b', '巴菲特去世 享年96岁', 9, 'Berkshire|伯克希尔', '巴菲特去世，享年96岁', 'f'],
    ['c', 'Tim Cook mourns Warren Buffett', 6, 'Apple|苹果', '苹果库克悼念巴菲特', 'f'],
    ['d', '奥巴马致敬巴菲特', 5.5, 'Politics|政治', null, 'f'],
    ['e', '巴菲特最赚钱的投资回顾', 5, 'Berkshire|伯克希尔', null, 'f'],
    ['f', 'Stocks wrap: Dow up as Buffett mourned', 6, 'Markets|市场', null, 'w'],
    ['g', 'Nvidia halts chip deliveries', 10, 'Nvidia|英伟达', '英伟达暂停对东南亚芯片交付', 'f'],
    ['h', 'Nvidia halts more chip shipments', 9, 'Nvidia|英伟达', '英伟达暂停对东南亚芯片交付', 'f'],
  ];
  rows.forEach(([id, title, score, topic, story, kind], k) => ins.run(id, 'CNBC', title, '', 'https://x/' + id, NOW - 3_600_000 + k * 1000, NOW, score, topic, '', story, kind));
  DB.raw.prepare("INSERT INTO ev_log (ts, ev, name, act, note) VALUES (?, 1, '巴菲特去世，享年96岁', 'move', 'e | 巴菲特去世，享年96岁')").run(NOW - 60_000);
  DB.raw.prepare('UPDATE items SET story = NULL WHERE id = ?').run('e');
  const env = { DB, CLAUDE_CLIENT: claude('{"groups": []}') };
  const dry = await mergeStories(env, { now: NOW, dry: true });
  // 汇总稿(f)和被移出的(e)不拿给模型；奥巴马那条(d)作为没名字的一行
  assert.equal(dry.loose, 1);
  const order = dry.names.map((n) => n.replace(/ \(\d+\)$/, ''));
  const idx = (p) => order.findIndex((n) => n.startsWith(p)) + 1;
  env.CLAUDE_CLIENT = claude(JSON.stringify({ groups: [[idx('巴菲特去世'), idx('苹果库克'), idx('~d')], [idx('~d'), idx('英伟达')]] }));
  const r = await mergeStories(env, { now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.filed, 1);
  assert.deepEqual(r.merges, [{ canon: '巴菲特去世，享年96岁', aliases: ['苹果库克悼念巴菲特'] }]);
  const st = (id) => DB.raw.prepare('SELECT story FROM items WHERE id = ?').get(id).story;
  assert.equal(st('c'), '巴菲特去世，享年96岁');
  assert.equal(st('d'), '巴菲特去世，享年96岁');
  assert.equal(st('e'), null);
  assert.equal(st('f'), null);
  // 同一条没名字的消息只给模型看一次
  const again = await mergeStories(env, { now: NOW + 600_000, dry: true });
  assert.ok(!again.loose);
});

test('mergeStories links developments of one affair into one board row, keeps them as separate events, and respects splits and the editor marks', async () => {
  claudeReset();
  _resetAlias();
  const DB = d1();
  DB.raw.exec("CREATE TABLE IF NOT EXISTS ev_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ev INTEGER NOT NULL, name TEXT, act TEXT NOT NULL, note TEXT, snap TEXT)");
  DB.raw.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'e', members TEXT, title TEXT, title_en TEXT, state TEXT NOT NULL DEFAULT 'new', state_ts INTEGER, note TEXT, seen INTEGER, created INTEGER, topic TEXT, gone INTEGER NOT NULL DEFAULT 0)");
  const ins = DB.raw.prepare("INSERT INTO items (id, source, title, body, url, ts, seen_at, score, topic, tickers, story, score_by, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', 'f')");
  const rows = [
    ['a', 'Nvidia files late 10-Q', 9, 'Nvidia|英伟达', 'NVDA', '英伟达提交迟交的季报'],
    ['b', 'Nvidia 10-Q filed after delay', 8, 'Nvidia|英伟达', 'NVDA', '英伟达提交迟交的季报'],
    ['c', 'Nvidia cuts Huang pay to $1', 8, 'Nvidia|英伟达', 'NVDA', '黄仁勋年薪降至1美元'],
    ['d', 'Nvidia discloses Hopper China sales', 7, 'Nvidia|英伟达', 'NVDA', '英伟达披露对华Hopper销售'],
    ['e', 'Fed raises rates', 9, 'Fed|美联储', '', '美联储加息25个基点'],
  ];
  rows.forEach(([id, title, score, topic, tk, story], k) => ins.run(id, 'CNBC', title, '', 'https://x/' + id, NOW - 3_600_000 + k * 1000, NOW, score, topic, tk, story));
  // 用户表过态的那件不收；拆开过的两件不连
  DB.raw.prepare("INSERT INTO events (name, kind, state, created) VALUES ('英伟达披露对华Hopper销售', 'e', 'follow', ?)").run(NOW);
  const env = { DB, CLAUDE_CLIENT: claude('{"groups": []}') };
  const dry = await mergeStories(env, { now: NOW, dry: true });
  const order = dry.names.map((n) => n.replace(/ \(\d+\)$/, ''));
  const idx = (p) => order.findIndex((n) => n.startsWith(p)) + 1;
  env.CLAUDE_CLIENT = claude(JSON.stringify({ groups: [], lines: [{ n: [idx('英伟达提交'), idx('黄仁勋年薪'), idx('英伟达披露'), idx('美联储')], zh: '英伟达季报风波', en: 'Nvidia filing saga' }] }));
  const r = await mergeStories(env, { now: NOW });
  assert.equal(r.linked, 1);
  const g = DB.raw.prepare("SELECT * FROM events WHERE name LIKE 'g:s:%'").get();
  assert.deepEqual(JSON.parse(g.members).sort(), ['英伟达提交迟交的季报', '黄仁勋年薪降至1美元'].sort());
  assert.equal(g.title, '英伟达季报风波');
  // 消息本身的事件名不变
  assert.equal(DB.raw.prepare("SELECT story FROM items WHERE id = 'c'").get().story, '黄仁勋年薪降至1美元');
  // 用户把这一行拆开后，下一轮不再连回去
  DB.raw.prepare('UPDATE events SET gone = 1 WHERE id = ?').run(g.id);
  DB.raw.prepare("INSERT INTO ev_log (ts, ev, name, act, note) VALUES (?, ?, ?, 'split', ?)").run(NOW + 1000, g.id, g.name, g.members);
  ins.run('f', 'CNBC', 'Huang pay cut draws criticism', '', 'https://x/f', NOW, NOW, 6, 'Nvidia|英伟达', 'NVDA', '黄仁勋降薪引批评');
  const dry2 = await mergeStories(env, { now: NOW + 700_000, dry: true });
  const o2 = dry2.names.map((n) => n.replace(/ \(\d+\)$/, ''));
  const i2 = (p) => o2.findIndex((n) => n.startsWith(p)) + 1;
  env.CLAUDE_CLIENT = claude(JSON.stringify({ groups: [], lines: [{ n: [i2('英伟达提交'), i2('黄仁勋年薪')], zh: '英伟达季报风波', en: 'x' }] }));
  const r2 = await mergeStories(env, { now: NOW + 700_000 });
  assert.equal(r2.linked, 0);
});

test('mergeStories extends an open storyline instead of starting a duplicate, and can fold two storylines into one', async () => {
  claudeReset();
  _resetAlias();
  const DB = d1();
  DB.raw.exec("CREATE TABLE IF NOT EXISTS ev_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ev INTEGER NOT NULL, name TEXT, act TEXT NOT NULL, note TEXT, snap TEXT)");
  DB.raw.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'e', members TEXT, title TEXT, title_en TEXT, state TEXT NOT NULL DEFAULT 'new', state_ts INTEGER, note TEXT, seen INTEGER, created INTEGER, topic TEXT, gone INTEGER NOT NULL DEFAULT 0)");
  const ins = DB.raw.prepare("INSERT INTO items (id, source, title, body, url, ts, seen_at, score, topic, tickers, story, score_by, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', 'f')");
  [['a', 'A1', 'S1'], ['b', 'A2', 'S2'], ['c', 'A3', 'S3'], ['d', 'A4', 'S4'], ['e', 'A5', 'S5']].forEach(([id, t, st], k) => ins.run(id, 'CNBC', 'Nvidia ' + t, '', 'https://x/' + id, NOW - 3_600_000 + k * 1000, NOW, 8, 'Nvidia|英伟达', 'NVDA', '英伟达' + st));
  DB.raw.prepare("INSERT INTO events (name, kind, members, title, state, created) VALUES ('g:s:1:0', 'g', ?, '英伟达旧主线一', 'new', ?)").run(JSON.stringify(['英伟达S1', '英伟达S2']), NOW - 1000);
  DB.raw.prepare("INSERT INTO events (name, kind, members, title, state, created) VALUES ('g:s:2:0', 'g', ?, '英伟达旧主线二', 'new', ?)").run(JSON.stringify(['英伟达S3', '英伟达S4']), NOW - 500);
  const calls = [];
  const env = { DB, CLAUDE_CLIENT: claude('{"groups": []}', calls) };
  const dry = await mergeStories(env, { now: NOW, dry: true });
  const order = dry.names.map((n) => n.replace(/ \(\d+\)$/, ''));
  const idx = (p) => order.findIndex((n) => n === p) + 1;
  assert.match(calls.at(-1).messages[0].content, /Open storylines:\nL1\. 英伟达旧主线二/);
  // 模型把两条旧主线并成 L1，并加进新的一件
  env.CLAUDE_CLIENT = claude(JSON.stringify({ groups: [], lines: [{ id: 'L1', n: [idx('英伟达S1'), idx('英伟达S2'), idx('英伟达S5')], zh: '英伟达调查风波', en: 'Nvidia probe' }] }));
  const r = await mergeStories(env, { now: NOW });
  assert.equal(r.linked, 1);
  const live = DB.raw.prepare("SELECT * FROM events WHERE kind = 'g' AND gone = 0").all();
  assert.equal(live.length, 1);
  assert.equal(live[0].title, '英伟达调查风波');
  assert.deepEqual(JSON.parse(live[0].members).sort(), ['英伟达S1', '英伟达S2', '英伟达S3', '英伟达S4', '英伟达S5'].sort());
});

test('storyline folding never shrinks a storyline the editor marked, and keeps the title of a marked row it extends', async () => {
  claudeReset();
  _resetAlias();
  const DB = d1();
  DB.raw.exec("CREATE TABLE IF NOT EXISTS ev_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ev INTEGER NOT NULL, name TEXT, act TEXT NOT NULL, note TEXT, snap TEXT)");
  DB.raw.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'e', members TEXT, title TEXT, title_en TEXT, state TEXT NOT NULL DEFAULT 'new', state_ts INTEGER, note TEXT, seen INTEGER, created INTEGER, topic TEXT, gone INTEGER NOT NULL DEFAULT 0)");
  const ins = DB.raw.prepare("INSERT INTO items (id, source, title, body, url, ts, seen_at, score, topic, tickers, story, score_by, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', 'f')");
  [['a', 'S1'], ['b', 'S2'], ['c', 'S3'], ['d', 'S4'], ['e', 'S5']].forEach(([id, st], k) => ins.run(id, 'CNBC', 'Nvidia ' + st, '', 'https://x/' + id, NOW - 3_600_000 + k * 1000, NOW, 8, 'Nvidia|英伟达', 'NVDA', '英伟达' + st));
  // 旧主线一：用户标了“关注”，选题会起过标题；旧主线二：用户标了“决定写”
  DB.raw.prepare("INSERT INTO events (name, kind, members, title, state, topic, created) VALUES ('g:s:1:0', 'g', ?, '选题会标题', 'follow', 'x', ?)").run(JSON.stringify(['英伟达S1', '英伟达S2']), NOW - 1000);
  DB.raw.prepare("INSERT INTO events (name, kind, members, title, state, created) VALUES ('g:s:2:0', 'g', ?, '英伟达旧主线二', 'write', ?)").run(JSON.stringify(['英伟达S3', '英伟达S4']), NOW - 500);
  const env = { DB, CLAUDE_CLIENT: claude('{"groups": []}') };
  const dry = await mergeStories(env, { now: NOW, dry: true });
  const order = dry.names.map((n) => n.replace(/ \(\d+\)$/, ''));
  const idx = (p) => order.findIndex((n) => n === p) + 1;
  // 模型想把旧主线二（L1）的两件并进旧主线一（L2），再加一件新的
  env.CLAUDE_CLIENT = claude(JSON.stringify({ groups: [], lines: [{ id: 'L2', n: [idx('英伟达S1'), idx('英伟达S3'), idx('英伟达S4'), idx('英伟达S5')], zh: '新标题', en: 'new' }] }));
  await mergeStories(env, { now: NOW });
  const one = DB.raw.prepare("SELECT * FROM events WHERE name = 'g:s:1:0'").get();
  const two = DB.raw.prepare("SELECT * FROM events WHERE name = 'g:s:2:0'").get();
  assert.equal(two.gone, 0);
  assert.deepEqual(JSON.parse(two.members).sort(), ['英伟达S3', '英伟达S4']);
  assert.deepEqual(JSON.parse(one.members).sort(), ['英伟达S1', '英伟达S2', '英伟达S5']);
  assert.equal(one.title, '选题会标题');
});
