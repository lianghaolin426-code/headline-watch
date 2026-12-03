// D1 读取量守护：数每条查询读了多少行（meta.rows_read），按天记进 d1_reads 表；
// 快到免费额度（每天 500 万行）时自动放慢网页刷新、缓存更久、少做可有可无的后台活；
// D1 出错（比如额度用完被封）时不崩，网页用上次的缓存。
// 2026-11-24 出过一次事故：每 15 秒的轮询走了全表扫描，一天读超 500 万行，D1 被封到第二天 08:00（北京时间）。
// 以后改查询之前请先看 README 里“数据库读取量”一节。

export const DAILY_LIMIT = 5_000_000;
const SCHEMA_VERSION = 17;
// 写入额度：免费版每天 10 万行（索引的更新也算）。只统计和显示，不限流。
export const DAILY_WRITE_LIMIT = 100_000;

// 每个 Worker 实例（isolate）里的状态；实例随时可能被回收，所以只放可以丢的东西
const S = {
  pending: { web: 0, cron: 0 },
  writes: { web: 0, cron: 0 },
  queries: { web: 0, cron: 0 },
  lastFlush: 0,
  budget: null, // { at, rows }
  blockedUntil: 0,
  lastError: '',
  schemaOk: false,
  memo: new Map(), // key → { at, val }
};

const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/** D1 报“超出每日额度”之类的错 */
export function isQuotaError(e) {
  const m = String(e?.message || e || '');
  return /exceed|daily limit|free (plan|tier)|rows? read.*limit|limit.*rows? read|quota/i.test(m);
}

export function dbBlocked(now = Date.now()) {
  return S.blockedUntil > now;
}

/** 记一次 D1 错误；是额度错误就 10 分钟内不再碰数据库（最多到 UTC 零点重置） */
export function noteDbError(e, now = Date.now()) {
  S.lastError = String(e?.message || e).slice(0, 200);
  if (isQuotaError(e)) {
    const midnight = Math.ceil(now / 86_400_000) * 86_400_000;
    S.blockedUntil = Math.min(midnight + 60_000, now + 10 * 60_000);
  }
}

// 写入行数按语句分类累计（语句开头一段做标签），每 10 分钟并进 meta 表 'writes_sql:日期'，/api/status 的 d1.top_writes 显示前几名。
// 用来找出谁在吃写入额度（2026-12-01 写入到了 8.5 万行，接近每天 10 万行的上限）。
const WSQL = new Map();
let wsqlFlushed = 0;
const sqlLabel = (sql) => String(sql || '?').replace(/\s+/g, ' ').trim().slice(0, 70);
function noteSql(sql, n) {
  const k = sqlLabel(sql);
  WSQL.set(k, (WSQL.get(k) || 0) + n);
}
// 读取同理，记到 'reads_sql:日期'（d1.top_reads）。SELECT 开头多半一样，标签取开头一段 + FROM 之后一段才分得清
const RSQL = new Map();
const readLabel = (sql) => {
  const s = String(sql || '?').replace(/\s+/g, ' ').trim();
  const f = s.search(/ FROM /i);
  return f > 40 ? s.slice(0, 30) + '…' + s.slice(f, f + 80) : s.slice(0, 110);
};
function noteRead(sql, n) {
  const k = readLabel(sql);
  RSQL.set(k, (RSQL.get(k) || 0) + n);
}
async function mergeMeta(raw, key, map, now) {
  if (!map.size) return;
  const add = Object.fromEntries(map);
  map.clear();
  try {
    const row = (await raw.prepare('SELECT v FROM meta WHERE k = ?').bind(key).all()).results?.[0];
    const cur = row ? JSON.parse(row.v) : {};
    for (const [k, n] of Object.entries(add)) cur[k] = (cur[k] || 0) + n;
    await raw.prepare('INSERT INTO meta (k, v, updated) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated = excluded.updated').bind(key, JSON.stringify(cur), now).run();
  } catch {}
}
async function flushSql(raw, now) {
  if ((!WSQL.size && !RSQL.size) || now - wsqlFlushed < 10 * 60_000) return;
  wsqlFlushed = now;
  await mergeMeta(raw, 'writes_sql:' + today(now), WSQL, now);
  await mergeMeta(raw, 'reads_sql:' + today(now), RSQL, now);
}

/** 包一层 env.DB：每条查询的 rows_read 记到本实例的计数里 */
export function guard(env, kind) {
  if (!env.DB || env.DB.__guarded) return env;
  const raw = env.DB;
  const add = (meta, sql) => {
    S.pending[kind] += meta?.rows_read || 0;
    S.writes[kind] += meta?.rows_written || 0;
    S.queries[kind]++;
    if (meta?.rows_written) noteSql(sql, meta.rows_written);
    if (meta?.rows_read) noteRead(sql, meta.rows_read);
  };
  const wrap = (st, sql) => ({
    __st: st,
    __sql: sql,
    bind: (...a) => wrap(st.bind(...a), sql),
    async all() {
      try {
        const r = await st.all();
        add(r.meta, sql);
        return r;
      } catch (e) {
        noteDbError(e);
        throw e;
      }
    },
    async run() {
      try {
        const r = await st.run();
        add(r.meta, sql);
        return r;
      } catch (e) {
        noteDbError(e);
        throw e;
      }
    },
    async first(col) {
      const r = await this.all();
      const row = r.results?.[0] ?? null;
      return col ? (row ? row[col] ?? null : null) : row;
    },
    async raw() {
      const r = await this.all();
      return (r.results || []).map((x) => Object.values(x));
    },
  });
  const db = {
    __guarded: true,
    __raw: raw,
    prepare: (sql) => wrap(raw.prepare(sql), sql),
    async batch(list) {
      try {
        const r = await raw.batch(list.map((s) => s.__st || s));
        r.forEach((x, i) => add(x.meta, list[i]?.__sql));
        return r;
      } catch (e) {
        noteDbError(e);
        throw e;
      }
    },
    exec: (sql) => raw.exec(sql),
    dump: () => raw.dump?.(),
  };
  return { ...env, DB: db, __raw: raw };
}

const READS_TABLE = 'CREATE TABLE IF NOT EXISTS d1_reads (day TEXT NOT NULL, kind TEXT NOT NULL, rows INTEGER NOT NULL DEFAULT 0, queries INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind))';

/** 把本实例攒的读取行数写进 d1_reads（cron 每轮写一次；网页请求最多每分钟写一次） */
export async function flushReads(env, { force = false, now = Date.now() } = {}) {
  const raw = env.__raw || env.DB?.__raw || env.DB;
  if (!raw || dbBlocked(now)) return;
  if (!force && now - S.lastFlush < 60_000) return;
  const kinds = Object.keys(S.pending).filter((k) => S.pending[k] || S.queries[k] || S.writes[k]);
  if (!kinds.length) return;
  S.lastFlush = now;
  const day = today(now);
  const snap = kinds.map((k) => [k, S.pending[k], S.queries[k], S.writes[k]]);
  for (const k of kinds) (S.pending[k] = 0), (S.queries[k] = 0), (S.writes[k] = 0);
  const up = (k, rows, q, w) =>
    raw
      .prepare('INSERT INTO d1_reads (day, kind, rows, queries, writes) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day, kind) DO UPDATE SET rows = rows + excluded.rows, queries = queries + excluded.queries, writes = writes + excluded.writes')
      .bind(day, k, rows, q, w);
  try {
    await raw.batch(snap.map(([k, r, q, w]) => up(k, r, q, w)));
  } catch (e) {
    try {
      await raw.prepare(READS_TABLE).run();
      try {
        await raw.prepare('ALTER TABLE d1_reads ADD COLUMN writes INTEGER NOT NULL DEFAULT 0').run();
      } catch {}
      await raw.batch(snap.map(([k, r, q, w]) => up(k, r, q, w)));
    } catch (e2) {
      noteDbError(e2);
      for (const [k, r, q, w] of snap) (S.pending[k] += r), (S.queries[k] += q), (S.writes[k] += w); // 下次再记
      return;
    }
  }
  if (S.budget && S.budget.day === day) {
    S.budget.rows += snap.reduce((s, x) => s + x[1], 0);
    S.budget.writes = (S.budget.writes || 0) + snap.reduce((s, x) => s + x[3], 0);
  }
  await flushSql(raw, now);
}

/**
 * 今天用了多少读取额度，以及该用哪一档：
 * ok（< 40%）正常；slow（40–60%）网页 1 分钟刷新一次；save（60–85%）3 分钟一次、后台少做可选的活；
 * critical（≥ 85%）10 分钟一次、后台只抓取和打分。
 */
export async function budget(env, now = Date.now()) {
  const raw = env.__raw || env.DB?.__raw || env.DB;
  const day = today(now);
  if (!S.budget || S.budget.day !== day || now - S.budget.at > 60_000) {
    let rows = S.budget?.day === day ? S.budget.rows : 0;
    let writes = S.budget?.day === day ? S.budget.writes || 0 : 0;
    if (!dbBlocked(now)) {
      try {
        const r = await raw.prepare('SELECT SUM(rows) AS r, SUM(writes) AS w FROM d1_reads WHERE day = ?').bind(day).all();
        rows = r.results?.[0]?.r || 0;
        writes = r.results?.[0]?.w || 0;
      } catch {}
    }
    S.budget = { day, at: now, rows, writes };
  }
  const limit = Number(env.D1_DAILY_READ_LIMIT || DAILY_LIMIT);
  const rows = S.budget.rows + S.pending.web + S.pending.cron;
  const pct = rows / limit;
  const level = dbBlocked(now) ? 'blocked' : pct >= 0.85 ? 'critical' : pct >= 0.6 ? 'save' : pct >= 0.4 ? 'slow' : 'ok';
  // 写入额度（每天 10 万行）：快用完时，后台可选的活（翻译、简报、看板、事件合并等）少做或不做，把额度留给抓取和打分，
  // 免得当天新快讯存不进去。网页刷新只读不写，不受这一档影响。
  const writes = (S.budget.writes || 0) + S.writes.web + S.writes.cron;
  const wpct = writes / Number(env.D1_DAILY_WRITE_LIMIT || DAILY_WRITE_LIMIT);
  const wlevel = wpct >= 0.85 ? 'critical' : wpct >= 0.7 ? 'save' : 'ok';
  const rank = { ok: 0, slow: 1, save: 2, critical: 3, blocked: 4 };
  const jobLevel = rank[wlevel] > rank[level] ? wlevel : level;
  return { day, rows, limit, pct: Math.round(pct * 1000) / 10, level, writes, wpct: Math.round(wpct * 1000) / 10, wlevel, jobLevel };
}

/** 各档的网页刷新间隔（秒）和缓存倍数 */
export const LEVELS = {
  ok: { poll: 30, ttl: 1 },
  slow: { poll: 60, ttl: 3 },
  save: { poll: 180, ttl: 10 },
  critical: { poll: 600, ttl: 30 },
  blocked: { poll: 600, ttl: 1e6 },
};

/**
 * 本实例内存缓存 + Cloudflare 边缘缓存（workers.dev 上边缘缓存可能不生效，内存缓存照样有用）。
 * 数据库出错时，有旧数据就返回旧数据（标上 stale），没有就抛错。
 */
export async function cached(key, ttlMs, fn, { now = Date.now() } = {}) {
  const hit = S.memo.get(key);
  if (hit && now - hit.at < ttlMs) return hit.val;
  const edgeKey = new Request('https://hw-cache.invalid/' + encodeURIComponent(key));
  const edge = typeof caches !== 'undefined' ? caches.default : null;
  if (edge && !hit) {
    try {
      const r = await edge.match(edgeKey);
      if (r) {
        const at = Number(r.headers.get('X-At')) || 0;
        const val = await r.json();
        if (now - at < ttlMs) {
          S.memo.set(key, { at, val });
          return val;
        }
        if (!S.memo.has(key)) S.memo.set(key, { at, val }); // 过期的也留着当后备
      }
    } catch {}
  }
  if (dbBlocked(now)) {
    const old = S.memo.get(key);
    if (old) return { ...old.val, stale: true };
  }
  try {
    const val = await fn();
    S.memo.set(key, { at: now, val });
    if (S.memo.size > 200) S.memo.delete(S.memo.keys().next().value);
    if (edge) {
      try {
        await edge.put(edgeKey, new Response(JSON.stringify(val), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=172800', 'X-At': String(now) } }));
      } catch {}
    }
    return val;
  } catch (e) {
    noteDbError(e);
    const old = S.memo.get(key);
    if (old) return { ...old.val, stale: true };
    throw e;
  }
}

/** 网页“状态”里显示的读取量 */
export async function readsStatus(env, now = Date.now()) {
  const b = await budget(env, now);
  let days = [];
  if (!dbBlocked(now)) {
    try {
      days = (await (env.__raw || env.DB).prepare('SELECT day, kind, rows, queries, writes FROM d1_reads ORDER BY day DESC, kind LIMIT 14').all()).results;
    } catch {
      try {
        days = (await (env.__raw || env.DB).prepare('SELECT day, kind, rows, queries FROM d1_reads ORDER BY day DESC, kind LIMIT 14').all()).results;
      } catch {}
    }
  }
  // 写入量（今天，已记账的部分；最多差一分钟）
  const writes = days.filter((d) => d.day === b.day).reduce((n, d) => n + (d.writes || 0), 0);
  let top_writes = null;
  let top_reads = null;
  if (!dbBlocked(now)) {
    try {
      const rows = (await (env.__raw || env.DB).prepare('SELECT k, v FROM meta WHERE k IN (?, ?)').bind('writes_sql:' + b.day, 'reads_sql:' + b.day).all()).results || [];
      const top = (k) => {
        const row = rows.find((r) => r.k === k + b.day);
        return row ? Object.entries(JSON.parse(row.v)).sort((x, y) => y[1] - x[1]).slice(0, 15) : null;
      };
      top_writes = top('writes_sql:');
      top_reads = top('reads_sql:');
    } catch {}
  }
  return { ...b, top_writes, top_reads, writes, writes_limit: DAILY_WRITE_LIMIT, writes_pct: Math.round((writes / DAILY_WRITE_LIMIT) * 1000) / 10, blocked_until: S.blockedUntil || null, last_error: S.lastError || null, days };
}

/**
 * 自动建表、建索引（第一次跑新代码时做一次，之后每个实例只读一行确认版本）。
 * 建索引要把整张表读一遍（约 1–2 万行），只发生一次。
 */
export async function ensureSchema(env) {
  if (S.schemaOk) return;
  const raw = env.__raw || env.DB;
  let v = 0;
  try {
    v = Number((await raw.prepare("SELECT v FROM meta WHERE k = 'schema'").all()).results?.[0]?.v || 0);
  } catch {}
  if (v >= SCHEMA_VERSION) {
    S.schemaOk = true;
    return;
  }
  const stmts = [
    'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT, updated INTEGER)',
    READS_TABLE,
    'CREATE INDEX IF NOT EXISTS idx_items_dupof ON items (dup_of) WHERE dup_of IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS idx_items_src_ts ON items (source, ts)',
    'CREATE INDEX IF NOT EXISTS idx_items_tr ON items (ts) WHERE title_tr IS NULL AND score >= 6',
    'CREATE INDEX IF NOT EXISTS idx_items_brief ON items (ts) WHERE score >= 5 AND dup_of IS NULL',
    'CREATE INDEX IF NOT EXISTS related_ts ON related (ts)',
    'ALTER TABLE source_state ADD COLUMN last_ids TEXT',
    // v12：攒批打分的“待评分”条目单独建部分索引。以前每分钟按 seen_at 把最近 30 分钟/3 小时的快讯扫一遍找 score_by = 'wait'（一天约 50 万行读取）
    "CREATE INDEX IF NOT EXISTS idx_items_wait ON items (seen_at) WHERE score_by = 'wait'",
    'ALTER TABLE d1_reads ADD COLUMN writes INTEGER NOT NULL DEFAULT 0',
    // v13：每条 5 分以上的快讯归到一件具体的事（AI 打分时顺带给出），简报和网页按它归拢
    'ALTER TABLE items ADD COLUMN story TEXT',
    // v14：选题分（能不能当写稿的原料）、类型（f 事实 / v 观点 / d 数据 / w 综述）、观点是谁的；选题会按选题分找观点线索
    'ALTER TABLE items ADD COLUMN pick REAL',
    'ALTER TABLE items ADD COLUMN kind TEXT',
    'ALTER TABLE items ADD COLUMN who TEXT',
    'CREATE INDEX IF NOT EXISTS idx_items_pick ON items (ts) WHERE pick >= 6',
    // v15：吸睛度（标题本身有多抓眼球，0 到 3）；2 分以上的不管突发分高低都留给选题会
    'ALTER TABLE items ADD COLUMN hook INTEGER',
    'CREATE INDEX IF NOT EXISTS idx_items_hook ON items (ts) WHERE hook >= 2',
    // v16：标题向量每轮存成一行（k = 毫秒时间 x 1000 + 随机数，主键本身就是时间索引）。
    // 以前每条快讯一行、外加 ts 索引，写入和 6 小时后的删除各算 2 行，占了每天写入量的三成
    'CREATE TABLE IF NOT EXISTS vecpack (k INTEGER PRIMARY KEY, ids TEXT NOT NULL, zh TEXT NOT NULL, v BLOB NOT NULL)',
    // v17：按事件名找消息（并事件时搬消息、选题板和选题会按事件取材料）。以前没有索引，每次都把整个时间窗扫一遍，
    // 2026-12-03 实测光并事件这一条 5 小时就读了 5 万行。索引每天多花两三千行写入，省下的读取多得多
    'CREATE INDEX IF NOT EXISTS idx_items_story ON items (story, ts) WHERE story IS NOT NULL',
  ];
  for (const s of stmts) {
    try {
      await raw.prepare(s).run();
    } catch (e) {
      if (!/duplicate column|already exists|no such table/i.test(String(e?.message))) {
        noteDbError(e);
        throw e;
      }
    }
  }
  await raw.prepare("INSERT INTO meta (k, v, updated) VALUES ('schema', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated = excluded.updated").bind(String(SCHEMA_VERSION), Date.now()).run();
  S.schemaOk = true;
}

/** meta 表的小工具：存取一段 JSON */
// 刚写进数据库的设置直接放进缓存，本实例马上生效（其他实例等缓存到期）
export async function cacheSet(key, val, now = Date.now()) {
  S.memo.set(key, { at: now, val });
  const edge = typeof caches !== 'undefined' ? caches.default : null;
  if (!edge) return;
  try {
    await edge.put(new Request('https://hw-cache.invalid/' + encodeURIComponent(key)), new Response(JSON.stringify(val), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=172800', 'X-At': String(now) } }));
  } catch {}
}
export async function metaGet(env, k) {
  try {
    const r = (await env.DB.prepare('SELECT v, updated FROM meta WHERE k = ?').bind(k).all()).results?.[0];
    return r ? { v: JSON.parse(r.v), updated: r.updated } : null;
  } catch {
    return null;
  }
}
export async function metaSet(env, k, v, now = Date.now()) {
  await env.DB.prepare('INSERT INTO meta (k, v, updated) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated = excluded.updated').bind(k, JSON.stringify(v), now).run();
}

export function _state() {
  return S;
}
