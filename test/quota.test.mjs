// 额度相关的行为：源没变化时不重复写 source_state、一直失败的源降频、向量缓存、简报版本号、待评分部分索引
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

// node 自带 SQLite 模拟 D1：带 RETURNING 的语句返回行，并统计每条语句读了多少行（用 EXPLAIN 不方便，这里只数返回行）
function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  db.exec('ALTER TABLE source_state ADD COLUMN last_ids TEXT');
  const log = [];
  const prep = (sql) => {
    let args = [];
    const s = {
      bind: (...a) => ((args = a), s),
      all: async () => {
        log.push(sql);
        return { results: db.prepare(sql).all(...args), meta: {} };
      },
      first: async () => db.prepare(sql).get(...args) || null,
      run: async () => {
        log.push(sql);
        if (/RETURNING/i.test(sql)) return { results: db.prepare(sql).all(...args), meta: {} };
        db.prepare(sql).run(...args);
        return { results: [], meta: {} };
      },
    };
    return s;
  };
  return { prepare: prep, batch: async (l) => Promise.all(l.map((x) => x.run())), raw: db, log };
}

const rss = (ids) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>x</title>${ids
    .map((i) => `<item><title>Headline number ${i} about markets</title><link>https://ex.com/${i}</link><guid>${i}</guid><pubDate>Sun, 22 Nov 2026 21:00:00 GMT</pubDate></item>`)
    .join('')}</channel></rss>`;

function envWith(db, sources) {
  return { DB: db, SOURCES: JSON.stringify(sources), AI_SCORING: 'false', TRANSLATE: 'false', BRIEFS: 'false', CROSS_LANGUAGE: 'false' };
}

test('source_state is written at most every 10 minutes; new items still come in once', async () => {
  const { runOnce } = await import('../src/index.js');
  const db = d1();
  let feed = ['a', 'b'];
  globalThis.fetch = async () => new Response(rss(feed), { status: 200 });
  const env = envWith(db, [{ type: 'rss', name: 'Feed', url: 'https://feed.test/rss' }]);
  const T = Date.UTC(2026, 10, 25, 1, 1);
  const writes = () => db.log.filter((s) => /INSERT INTO source_state/.test(s)).length;
  await runOnce(env, { now: T, notify: false });
  assert.equal(writes(), 1);
  await runOnce(env, { now: T + 60_000, notify: false }); // 一模一样
  await runOnce(env, { now: T + 120_000, notify: false });
  assert.equal(writes(), 1);
  feed = ['c', 'a', 'b']; // 有新条目：照常入库，但状态不急着写
  const r = await runOnce(env, { now: T + 180_000, notify: false });
  assert.equal(r.inserted, 1);
  assert.equal(writes(), 1);
  const items = () => db.log.filter((s) => /INSERT OR IGNORE INTO items/.test(s)).length;
  const before = items();
  await runOnce(env, { now: T + 240_000, notify: false }); // 本实例记得上一轮的 id，不再重复 INSERT
  assert.equal(items(), before);
  await runOnce(env, { now: T + 11 * 60_000, notify: false }); // 已过 10 分钟
  assert.equal(writes(), 2);
  const st = db.raw.prepare('SELECT * FROM source_state').get();
  assert.equal(st.last_ok, T + 11 * 60_000);
  assert.deepEqual(JSON.parse(st.last_ids).sort(), ['a', 'b', 'c'].map((x) => st.last_ids.match(new RegExp('"([^"]*' + x + ')"'))[1]).sort());
});

test('a source failing for over 30 minutes is retried every 10 minutes, and the same error is not rewritten', async () => {
  const { runOnce } = await import('../src/index.js');
  const db = d1();
  let calls = 0;
  globalThis.fetch = async () => (calls++, new Response('no', { status: 403 }));
  const env = envWith(db, [{ type: 'rss', name: 'Bad', url: 'https://bad.test/rss' }]);
  const T = Date.UTC(2026, 10, 25, 2, 0); // 分钟数是 10 的倍数
  globalThis.fetch = async () => new Response(rss(['y']), { status: 200 });
  await runOnce(env, { now: T - 60_000, notify: false }); // 先成功一次
  globalThis.fetch = async () => (calls++, new Response('no', { status: 403 }));
  const writes = () => db.log.filter((s) => /INSERT INTO source_state/.test(s)).length;
  await runOnce(env, { now: T, notify: false });
  await runOnce(env, { now: T + 60_000, notify: false });
  assert.equal(calls, 2);
  assert.equal(writes(), 2); // 成功一次 + 第一次报错；同样的错误不重复写
  calls = 0;
  for (let m = 31; m <= 40; m++) await runOnce(env, { now: T + m * 60_000, notify: false });
  assert.equal(calls, 1); // 只在第 40 分钟试了一次
  globalThis.fetch = async () => new Response(rss(['z']), { status: 200 });
  await runOnce(env, { now: T + 50 * 60_000, notify: false });
  calls = 0;
  globalThis.fetch = async () => (calls++, new Response(rss(['z']), { status: 200 }));
  await runOnce(env, { now: T + 51 * 60_000, notify: false });
  assert.equal(calls, 1); // 恢复后回到每分钟
});

test('vector cache: one row per batch, later reads only fetch new rows and still return the full window', async () => {
  const { recentVecs, saveVecs, _vecCache } = await import('../src/index.js');
  const V = _vecCache();
  V.rows.clear();
  V.from = Infinity;
  V.max = 0;
  const db = d1();
  const T = Date.UTC(2026, 10, 25, 3, 0);
  const env = { DB: db };
  const v = (n) => Int8Array.from([n, n, n]);
  await saveVecs(env, [{ id: 'old', zh: false, vec: v(1) }], T - 3 * 3_600_000);
  await saveVecs(env, [{ id: 'a', zh: true, vec: v(2) }, { id: 'b', zh: false, vec: v(3) }], T - 30 * 60_000);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM vecpack').get().n, 2); // 每批一行
  V.rows.clear();
  V.from = Infinity;
  V.max = 0;
  let rows = await recentVecs(env, T - 2 * 3_600_000, T);
  assert.deepEqual(rows.map((r) => r.id).sort(), ['a', 'b']);
  assert.deepEqual([...rows.find((r) => r.id === 'b').v], [3, 3, 3]);
  assert.equal(rows.find((r) => r.id === 'a').zh, 1);
  // 旧表里切换前的向量也读得到
  db.raw.prepare('INSERT INTO vecs (id, ts, zh, v) VALUES (?, ?, 0, ?)').run('legacy', T - 60 * 60_000, new Uint8Array([9, 9, 9]));
  V.from = Infinity;
  rows = await recentVecs(env, T - 2 * 3_600_000, T);
  assert.ok(rows.some((r) => r.id === 'legacy'));
  await saveVecs(env, [{ id: 'c', zh: false, vec: v(4) }], T + 30_000);
  const before = db.log.length;
  rows = await recentVecs(env, T + 60_000 - 2 * 3_600_000, T + 60_000);
  assert.ok(['a', 'b', 'c'].every((id) => rows.some((r) => r.id === id)));
  assert.equal(db.log.length - before, 1);
  rows = await recentVecs(env, T - 6 * 3_600_000, T + 120_000);
  assert.ok(rows.some((r) => r.id === 'old'));
});

test('briefs endpoint answers "same" when the client already has this version', async () => {
  const worker = (await import('../src/index.js')).default;
  const db = d1();
  db.raw.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT, updated INTEGER)');
  const now = Date.now();
  db.raw.prepare('INSERT INTO briefs (key, title, body, srcs, ids, n, created, updated, writes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)').run('$NVDA', 't', 'b', '[]', '[]', 3, now, now);
  const env = { DB: db };
  const get = async (q) => (await worker.fetch(new Request('https://x.test/api/briefs' + q), env, {})).json();
  const a = await get('');
  assert.equal(a.briefs.length, 1);
  assert.ok(a.v);
  const b = await get('?v=' + encodeURIComponent(a.v));
  assert.equal(b.same, 1);
  assert.equal(b.briefs, undefined);
});

test('waiting-for-score lookups can use the partial index', async () => {
  const { ensureSchema } = await import('../src/dbguard.js');
  const db = d1();
  await ensureSchema({ DB: db });
  const plan = (sql) => db.raw.prepare('EXPLAIN QUERY PLAN ' + sql).all(1, 2).map((r) => r.detail).join(' ');
  assert.match(plan("SELECT id FROM items WHERE score_by = 'wait' AND seen_at > ? ORDER BY seen_at LIMIT ?"), /idx_items_wait/);
  assert.match(plan("UPDATE items SET score_by = NULL WHERE seen_at > ? AND seen_at <= ? AND score_by = 'wait'"), /idx_items_wait/);
});

test('press-release filter: drops foreign-language copies and law-firm ads, keeps real English releases', async () => {
  const { isForeign, isPrJunk } = await import('../src/index.js');
  for (const t of [
    'Hisense refuerza su liderazgo en televisores de pantalla grande en el tercer trimestre de 2026',
    'Bitmine Immersion Technologies (BMNR) gibt bekannt, dass die ETH-Bestände 6,09 Millionen Token erreicht haben',
    'Clapp Finance lanceert Crypto Card met 0% transactiekosten en uitgaven via een kredietlijn',
    'SANY pokazuje przyszłość robotyki opartej od podstaw na AI podczas bauma CHINA 2026',
  ]) assert.ok(isForeign(t), t);
  for (const t of [
    'Sanofi to Acquire Insmed in Strategic Step that Strengthens Long-Term Future',
    'US Consumer Confidence Surged in November',
    'Fresh Thyme Market Teams Up with Colts All-Pro Jonathan Taylor to Help Shoppers "Live Like A Pro"',
    "Huawei Smart String Grid Forming ESS Platform Receives the Industry's First Highest-Level (L4) Grid-Forming Capability Certification from TÜV SÜD",
  ]) assert.ok(!isForeign(t) && !isPrJunk(t), t);
  assert.ok(isPrJunk('CDNL Stock Drop Notice: Cardinal Infrastructure 62% Stock Drop Leads to Securities Violations Investigation'));
  assert.ok(isPrJunk('SHAREHOLDER ALERT: Levi & Korsinsky, LLP Notifies Stockholders of an Investigation into the Fairness of the Sale'));
  assert.ok(isPrJunk('INVESTOR DEADLINE: Lennar Corporation (LEN) Investors with Substantial Losses May Seek to Lead Class Action'));
});

test('linkFocus keeps only items whose link is in the named sections', async () => {
  const { runOnce } = await import('../src/index.js');
  const db = d1();
  const item = (t, path) => `<item><title>${t}</title><link>https://www.arabnews.com/node/${path}</link><guid>${path}</guid><pubDate>Sun, 22 Nov 2026 21:00:00 GMT</pubDate></item>`;
  globalThis.fetch = async () =>
    new Response(`<?xml version="1.0"?><rss version="2.0"><channel><title>x</title>${item('Aramco signs $2 billion deal', '1/business-economy')}${item('Saudi stock market index rises', '2/saudi-arabia')}${item('Oil prices fall in Europe market', '3/world')}${item('Club signs striker for record fee', '4/sport')}</channel></rss>`, { status: 200 });
  const env = envWith(db, [{ type: 'rss', name: 'Arab News', url: 'https://www.arabnews.com/rss.xml', linkFocus: '/(saudi-arabia|ksa-today|business|economy)', focus: 'aramco|stock|oil|market' }]);
  const r = await runOnce(env, { now: Date.UTC(2026, 10, 25, 4, 0), notify: false });
  assert.equal(r.inserted, 2);
  const titles = db.raw.prepare('SELECT title FROM items').all().map((x) => x.title).sort();
  assert.deepEqual(titles, ['Aramco signs $2 billion deal', 'Saudi stock market index rises']);
});

test('a source with cool429 is left alone for that long after a 429', async () => {
  const { runOnce } = await import('../src/index.js');
  const db = d1();
  let calls = 0;
  globalThis.fetch = async () => (calls++, new Response('slow down', { status: 429 }));
  const env = envWith(db, [{ type: 'rss', name: 'Slow', url: 'https://slow.test/rss', cool429: 180 }]);
  const T = Date.UTC(2026, 10, 25, 6, 0);
  await runOnce(env, { now: T, notify: false });
  assert.equal(calls, 1);
  for (let m = 1; m < 180; m += 7) await runOnce(env, { now: T + m * 60_000, notify: false });
  assert.equal(calls, 1);
  await runOnce(env, { now: T + 181 * 60_000, notify: false });
  assert.equal(calls, 2);
});

test('lookups by story use the story index', async () => {
  const { ensureSchema, _state } = await import('../src/dbguard.js');
  _state().schemaOk = false; // 前面的用例已经跑过一次
  const db = d1();
  for (const c of ['story TEXT', 'pick REAL', 'kind TEXT', 'who TEXT', 'hook INTEGER']) try { db.raw.exec('ALTER TABLE items ADD COLUMN ' + c); } catch {}
  await ensureSchema({ DB: db });
  const plan = (sql, ...a) => db.raw.prepare('EXPLAIN QUERY PLAN ' + sql).all(...a).map((r) => r.detail).join(' ');
  assert.match(plan('SELECT id FROM items WHERE ts > ? AND story IN (?, ?) LIMIT 400', 1, 'a', 'b'), /idx_items_story/);
  assert.match(plan('SELECT id, title FROM items WHERE ts > ? AND dup_of IS NULL AND score >= 5 AND story IN (?, ?) ORDER BY ts DESC LIMIT 160', 1, 'a', 'b'), /idx_items_story/);
  // 最近一小时的新事件名要按时间走，不能被事件名索引劫持去扫整个索引
  assert.doesNotMatch(plan('SELECT DISTINCT story FROM items WHERE ts > ? AND score >= 5 AND dup_of IS NULL', 1), /idx_items_story/);
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.ok(!/SELECT DISTINCT story FROM items WHERE[^']*story IS NOT NULL/.test(src));
});

test('a source with cool403 is left alone for a day after a 403', async () => {
  const { runOnce } = await import('../src/index.js');
  const db = d1();
  let calls = 0;
  globalThis.fetch = async () => (calls++, new Response('no', { status: 403 }));
  const env = envWith(db, [{ type: 'rss', name: 'Shut', url: 'https://shut.test/rss', cool403: 1440 }]);
  const T = Date.UTC(2026, 10, 26, 6, 0);
  await runOnce(env, { now: T, notify: false });
  for (let h = 1; h < 24; h++) await runOnce(env, { now: T + h * 3_600_000, notify: false });
  assert.equal(calls, 1);
  await runOnce(env, { now: T + 24 * 3_600_000 + 60_000, notify: false });
  assert.equal(calls, 2);
});
