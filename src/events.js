// 事件归并：把打分时被起了不同名字、其实是同一件事的“事件”并成一件。
// 打分是一条一条消息看的，同一件事的后续反应常被另起一个名字（“苹果下架 MiniMax”出现三种写法、
// 一份关税计划和各国的回应被拆成八件事）。这里每隔几分钟把还在进行的事件名放在一起看一遍：
// 一个动作，加上对它的回应、表态、它引起的行情，算同一件事；两个不同的动作仍然是两件事。
// 并掉的名字记在 meta 表（story_alias），之后打分再写出旧名字也会自动换成并入的那件。

import { claudeText, claudeUp } from './claude.js';
import { metaGet, metaSet } from './dbguard.js';

const H = 3_600_000;

export function mergeConfig(env) {
  return {
    on: env.EVENT_MERGE !== 'false',
    everyMin: Number(env.EVENT_MERGE_EVERY_MIN || 10), // 每隔几分钟看一遍
    windowH: Number(env.EVENT_MERGE_WINDOW_HOURS || 36), // 只看这段时间里有消息的事件
    maxList: Number(env.EVENT_MERGE_MAX || 90), // 一次最多给模型看多少件事
    file: env.EVENT_FILE !== 'false', // 顺带把没归进事件的消息挂到已有事件上（2026-12-03 试行一周）
    maxLoose: Number(env.EVENT_FILE_MAX || 40), // 一次最多带多少条没名字的消息
    lines: env.EVENT_LINES !== 'false', // 同一条主线的几个进展在事件榜上收成一行（2026-12-11 试行一周）
  };
}

export const MERGE_SYSTEM = `You tidy the event list of a financial news desk. Each numbered line is one event as named by an earlier step: name | topic | tickers | number of reports | time of first report (Beijing) | one sample headline.
The earlier step looked at one headline at a time, so the same event often got several names, and some headlines got no event at all: those lines are named "(no event)" and have one report. Find the lines that are the same event and should be one.

Same event (merge):
- the same action or announcement worded differently (Apple pulls MiniMax's chatbot / Apple removes MiniMax AI app over child safety);
- an action and the direct responses to it within about a day: official statements, protests or retaliation threats by the parties it targets, a defence of it, comments on it, and the market move it caused (a new US tariff plan, Japan's protest, Singapore's disappointment, China's response and "stocks fall on the tariff plan" are one event; a CEO's reinstatement and a politician defending that reinstatement are one event);
- later re-reports and added detail about the same thing (Musk says every American child gets two SpaceX shares / Musk says SpaceX shares will be transferred to US children);
- small reaction lines (1 to 3 reports) around one big event: tributes, comments by public figures or executives, look-backs written because of it, and market moves the reports put down to it (Warren Buffett dies / Tim Cook mourns Buffett / Buffett's best investments recalled / tech stocks fall after Buffett's death are one event). A NEW action by someone is not a reaction and stays apart (Berkshire's new CEO announces a buyback; a lawsuit filed against Berkshire).

"(no event)" lines: put each one in the group of the named event it reports on, by the rules above, or leave it out. Never make a group of "(no event)" lines only.

Different events (keep apart):
- a NEW action, filing, decision or disclosure inside a running affair is its own event, even when the same company and people are involved: in the Nvidia affair, "Nvidia files its late 10-Q", "Nvidia cuts Huang's pay to $1", "Nvidia discloses $2.4B of Hopper sales to China" and "Huang to testify before Congress" are four events, not one (list them under "lines", below);
- two separate actions about the same company, person or theme (Nvidia halts chip deliveries to Southeast Asia vs Jensen Huang returns as CEO; an FCC licence for SpaceX vs Musk giving SpaceX shares to children);
- the same kind of thing happening to different subjects with no common trigger (two unrelated central bank decisions);
- a general theme or market wrap and a specific event inside it.
- two things that merely share a word, an agency or a person (a judge blocking an FCC review vs another judge blocking a birthright order; a politician's stock trades in a company vs that company's export halt).
When unsure, keep them apart.

Put an action and ALL of its responses in ONE group, not several: if a tariff plan drew protests from four countries, that is one group of five or more lines, not pairs. Before answering, check each group: could one newspaper article with one headline cover every line in it? If not, split it or drop the odd line.

Second job, storylines. Some separate events are developments of one running affair that an editor follows as one storyline (the four Nvidia events above; a court case and the later ruling in it; a takeover bid, the target's rejection and a raised bid). List each such set under "lines" with a short storyline title ("zh" at most 16 characters, "en" at most 9 words) naming the affair, not one development. Only events that are clearly part of the same affair, with the same company, person or deal at its centre; never a whole war, conflict or economy (strikes, tanker attacks, talks and threats in a war are separate events, and so are a central bank's decision and unrelated data), and never events that merely share a theme (two different AI chip deals), a sector or a country. Use numbers of named lines only (not "(no event)"), at least two per storyline, every number in at most one storyline. When unsure, leave it out.
The user message may end with "Open storylines": rows already on the board (L1, L2 …) with the numbers of their events in this list. To add events to one of them, give its id as "id" ("id": "L1") with the new numbers, and a storyline title that fits all of its events now. Never start a new storyline for an affair that already has one; if two open storylines are the same affair, put both ids' events under one id.

Third job, display titles. Lines whose number is followed by * need a display title (new events, or events whose old title went stale). For each of them write a short display title an editor can scan in a list: "zh" in Simplified Chinese, at most 16 characters, a complete phrase that says who did what (never cut off mid-word, no trailing punctuation); "en" in English, at most 9 words, headline style. Base them on the name and the sample headline only; add no facts. Name the event, not one moment of its price: no trading-session words (盘前, 盘后, 盘中, premarket, after-hours) and no exact percentages or prices; when the sample gives the cause of a price move, put the cause in ("Cerebras联手英伟达股价大涨" / "Cerebras soars on Nvidia inference deal", not "Cerebras盘前大涨15%").

Reply with JSON only: {"groups": [[numbers of one event], ...], "lines": [{"id": "L1 or omit", "n": [numbers], "zh": "storyline title", "en": "storyline title"}], "titles": [[number, "zh title", "English title"], ...]}. "lines": [] when there are none. In "groups" list only groups of two or more lines; every number at most once; "groups": [] when nothing should merge. In "titles" give one entry per * line.`;

/** 标题里带着某个交易时段或具体涨跌幅，说的是一时的行情而不是这件事 */
export const snapTitle = (t) => /夜盘|盘前|盘后|盘中|\d+(\.\d+)?%|pre-?market|after-?hours|overnight (trading|session)/i.test(String(t || ''));
const squash = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const topicKey = (t) => String(t || '').split('|')[0].trim().toLowerCase();
const tickerSet = (t) => new Set(String(t || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
function grams(s) {
  const out = new Set();
  // 英文按词，中文按相邻两字
  for (const w of String(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!w) continue;
    if (/\p{Script=Han}/u.test(w)) {
      for (const part of w.split(/(?<=\p{Script=Han})(?=[^\p{Script=Han}])|(?<=[^\p{Script=Han}])(?=\p{Script=Han})/u)) {
        if (/\p{Script=Han}/u.test(part)) for (let i = 0; i + 1 < part.length; i++) out.add(part.slice(i, i + 2));
        else if (part.length >= 3) out.add(part);
      }
    } else if (w.length >= 3) out.add(w);
  }
  return out;
}

/** 把最近的消息行归成事件清单：[{ name, n, first, last, max, topic, tickers, sample }]，最近有消息的排前面 */
export function storyList(rows) {
  const m = new Map();
  for (const r of rows) {
    if (!r.story) continue;
    let o = m.get(r.story);
    if (!o) m.set(r.story, (o = { name: r.story, n: 0, first: r.ts, last: r.ts, max: 0, topics: new Map(), tickers: new Set(), sample: '', sampleScore: -1 }));
    o.n++;
    o.first = Math.min(o.first, r.ts);
    o.last = Math.max(o.last, r.ts);
    o.max = Math.max(o.max, r.score || 0);
    const tk = String(r.topic || '').split('|')[0].trim();
    if (tk) o.topics.set(tk, (o.topics.get(tk) || 0) + 1);
    for (const t of tickerSet(r.tickers)) o.tickers.add(t);
    if ((r.score || 0) > o.sampleScore) {
      o.sampleScore = r.score || 0;
      o.sample = String(r.title || '').replace(/\s+/g, ' ').slice(0, 110);
    }
  }
  return [...m.values()]
    .map((o) => ({ name: o.name, n: o.n, first: o.first, last: o.last, max: o.max, topic: [...o.topics].sort((a, b) => b[1] - a[1])[0]?.[0] || '', tickers: [...o.tickers].slice(0, 4), sample: o.sample }))
    .sort((a, b) => b.last - a.last);
}

/** 两件事有没有一点共同之处（同话题、同股票，或名字和样例标题里有共同的词）。模型说要并、这里却一点都对不上的，不并 */
export function plausible(a, b, common = () => false) {
  if (a.topic && topicKey(a.topic) === topicKey(b.topic) && !/^(other|market|markets|stocks|economy)$/.test(topicKey(a.topic))) return true;
  if (a.tickers.some((t) => b.tickers.includes(t))) return true;
  const ga = grams(a.name + ' ' + a.sample);
  const gb = grams(b.name + ' ' + b.sample);
  let n = 0;
  // 清单里到处都是的词（特朗普、法官、关税）不算共同之处
  for (const g of ga) if (gb.has(g) && !common(g)) n++;
  return n >= 2;
}

/**
 * 小的反应类事件或没名字的消息挂到大事件上：同股票、同话题，或和大事件的名字、样例标题有两个以上共同的词。
 * 这里不排除“到处都是”的词：大事件被拆碎时，它的关键词（巴菲特）正好出现在很多行里。
 */
export function attachable(big, small) {
  if (big.tickers.some((t) => small.tickers.includes(t))) return true;
  const gb = grams(big.name + ' ' + big.sample);
  let n = 0;
  for (const g of grams((small.item ? '' : small.name) + ' ' + small.sample)) if (gb.has(g)) n++;
  // 同话题还要至少一个共同的词（AI、油价这类大话题下很多不相干的事）
  const sameTopic = big.topic && topicKey(big.topic) === topicKey(small.topic) && !/^(other|market|markets|stocks|economy)$/.test(topicKey(big.topic));
  return n >= 2 || (sameTopic && n >= 1);
}

/** 清单里出现在 5 件以上事件中的词算“到处都是” */
export function commonGrams(list) {
  const df = new Map();
  for (const s of list) for (const g of grams(s.name + ' ' + s.sample)) df.set(g, (df.get(g) || 0) + 1);
  return (g) => (df.get(g) || 0) >= 5;
}

const bj = (ts) => new Date(ts + 8 * H).toISOString().slice(5, 16).replace('T', ' ');
export const listText = (list, fresh = null) =>
  list.map((s, i) => `${i + 1}${fresh && fresh.has(s.name) ? '*' : ''}. ${s.item ? '(no event)' : s.name} | ${s.topic || '-'} | ${s.tickers.join(',') || '-'} | ${s.n} | ${bj(s.first)} | ${s.sample}`).join('\n');

/** 解析模型给的显示标题：{ 事件名: { zh, en } } */
export function parseTitles(text, list) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  const out = {};
  if (!m) return out;
  try {
    const j = JSON.parse(m[0]);
    for (const t of Array.isArray(j.titles) ? j.titles : []) {
      const s = Array.isArray(t) ? list[Number(t[0]) - 1] : null;
      const tidy = (x, n) => String(x || '').replace(/[<>|]/g, '').replace(/\s+/g, ' ').replace(/[。.，,；;：:]+$/, '').trim().slice(0, n);
      const zh = tidy(t?.[1], 22);
      const en = tidy(t?.[2], 90);
      if (s && (zh.length >= 4 || en.length >= 6)) out[s.name] = { zh: zh.length >= 4 ? zh : undefined, en: en.length >= 6 ? en : undefined };
    }
  } catch {}
  return out;
}

/** 解析模型给的主线：[{ idx: [清单下标], zh, en }]；只要有名字的行，至少两件，每件只进一条主线 */
export function parseLines(text, list) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return [];
  let j;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return [];
  }
  const used = new Set();
  const out = [];
  const tidy = (x, n) => String(x || '').replace(/[<>|]/g, '').replace(/\s+/g, ' ').replace(/[。.，,；;：:]+$/, '').trim().slice(0, n);
  for (const l of Array.isArray(j.lines) ? j.lines : []) {
    const idx = [];
    for (const x of Array.isArray(l?.n) ? l.n : []) {
      const k = Number(x) - 1;
      if (Number.isInteger(k) && k >= 0 && k < list.length && !list[k].item && !used.has(k)) idx.push(k);
    }
    const id = /^L\d{1,3}$/i.test(String(l?.id || '').trim()) ? String(l.id).trim().toUpperCase() : '';
    if (idx.length < (id ? 1 : 2)) continue;
    idx.forEach((k) => used.add(k));
    out.push({ idx, id, zh: tidy(l.zh, 22), en: tidy(l.en, 90) });
  }
  return out;
}

/** 解析模型的回答：[[1,3],[2,5,6]]；编号越界、重复的丢掉，只剩一个的组丢掉 */
export function parseGroups(text, n) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (!Array.isArray(j.groups)) return null;
  const used = new Set();
  const out = [];
  for (const g of j.groups) {
    if (!Array.isArray(g)) continue;
    const ids = [];
    for (const x of g) {
      const k = Number(x);
      if (Number.isInteger(k) && k >= 1 && k <= n && !used.has(k)) {
        used.add(k);
        ids.push(k - 1);
      }
    }
    if (ids.length >= 2) out.push(ids);
  }
  return out;
}

/**
 * 把模型给的分组变成“谁并进谁”：每组里消息最多的那件留下（一样多就留最早的），其余并进去。
 * 和留下的那件一点共同之处都没有的不并。返回 [{ canon, aliases: [name] }]
 */
export function planMerges(list, groups) {
  const out = [];
  const common = commonGrams(list);
  for (const g of groups) {
    const items = g.map((i) => list[i]);
    const named = items.filter((s) => !s.item);
    if (!named.length) continue; // 只有没名字的消息凑在一起，不另起事件
    const canon = named.slice().sort((a, b) => b.n - a.n || b.max - a.max || a.first - b.first)[0];
    const aliases = items.filter((s) => s !== canon && (s.item || s.n <= 3 ? attachable(canon, s) : plausible(canon, s, common))).map((s) => s.name);
    if (aliases.length) out.push({ canon: canon.name, aliases });
  }
  return out;
}

/** 旧名字 → 并入的事件名（连着并了几次的一路追到底） */
export function resolveAlias(name, alias) {
  let x = name;
  for (let i = 0; i < 6 && alias && alias[x] && alias[x].to !== x; i++) x = alias[x].to;
  return x;
}

let aliasMemo = { at: 0, map: {} };
/** 读并名表（本实例缓存 3 分钟） */
export async function storyAlias(env, now = Date.now()) {
  if (now - aliasMemo.at < 3 * 60_000) return aliasMemo.map;
  const r = await metaGet(env, 'story_alias');
  aliasMemo = { at: now, map: r?.v?.alias || {} };
  return aliasMemo.map;
}
export function _resetAlias() {
  aliasMemo = { at: 0, map: {} };
}

/**
 * 事件并了以后，事件榜上的那一行也跟着并：留下的那件还没有编号时，直接把并掉的那行改名（状态、深读、稿件都跟过来）；
 * 两边都有编号时，留下状态更靠后的那个（用户动过的），另一行隐藏。事件榜的表还没建时什么都不做。
 */
async function followMerge(env, canon, aliases) {
  const order = ['new', 'skip', 'follow', 'write', 'drafted', 'published'];
  try {
    for (const a of aliases) {
      const from = (await env.DB.prepare('SELECT id, state FROM events WHERE name = ? AND gone = 0').bind(a).all()).results?.[0];
      if (!from) continue;
      const to = (await env.DB.prepare('SELECT id, state, gone FROM events WHERE name = ?').bind(canon).all()).results?.[0];
      if (!to) await env.DB.prepare('UPDATE events SET name = ? WHERE id = ?').bind(canon, from.id).run();
      else if (to.gone || order.indexOf(from.state) > order.indexOf(to.state)) {
        // 用户动过的是并掉的那行：让它接着用留下的名字，原来那行隐藏
        await env.DB.prepare('UPDATE events SET name = ?, gone = 1 WHERE id = ?').bind('x:' + to.id + ':' + canon, to.id).run();
        await env.DB.prepare('UPDATE events SET name = ? WHERE id = ?').bind(canon, from.id).run();
      } else await env.DB.prepare('UPDATE events SET gone = 1 WHERE id = ?').bind(from.id).run();
    }
  } catch {}
}

/**
 * 主线：模型说是同一条主线的几件事，换成并完之后的名字；每件都要和主线里最大的那件有共同之处（同股票，或名字和样例里有不常见的共同词），否则不收。
 * 返回 [{ members: [事件名], zh, en }]
 */
export function planLines(list, lines, merges = []) {
  const to = new Map();
  for (const m of merges) for (const a of m.aliases) to.set(a, m.canon);
  const byName = new Map(list.map((s) => [s.name, s]));
  const common = commonGrams(list);
  const out = [];
  for (const l of lines) {
    const names = [...new Set(l.idx.map((k) => to.get(list[k].name) || list[k].name))];
    const items = names.map((n) => byName.get(n)).filter(Boolean);
    if (items.length < (l.id ? 1 : 2)) continue;
    const big = items.slice().sort((a, b) => b.n - a.n || b.max - a.max)[0];
    const ok = items.filter((s) => s === big || s.tickers.some((t) => big.tickers.includes(t)) || plausible(big, s, common));
    if (ok.length >= (l.id ? 1 : 2)) out.push({ id: l.id || '', members: ok.map((s) => s.name), zh: l.zh, en: l.en });
  }
  return out;
}

/**
 * 把主线写成事件榜上的一行（events 表里 kind='g'、名字 'g:s:…'，页面上就是“包含 N 件事”的那种行）。
 * 不碰用户的东西：成员已经在手动合并或选题会的行里、或者自己那一行用户表过态（关注、决定写、不写……）的，不收进来；
 * 用户拆开过的两件事不再连到一起。已有的主线行只往里加，不改状态。
 */
async function applyLines(env, lines, now) {
  let n = 0;
  try {
    const rows = (await env.DB.prepare("SELECT id, name, kind, members, state, topic FROM events WHERE gone = 0 AND created > ? ORDER BY id DESC LIMIT 500").bind(now - 6 * 24 * H).all()).results;
    const claimed = new Map();
    // 手动合并、选题会的行优先：先登记它们，主线行只拿还没被拿走的
    const gr = rows.filter((r) => r.kind === 'g');
    for (const r of [...gr.filter((r) => !String(r.name).startsWith('g:s:')), ...gr.filter((r) => String(r.name).startsWith('g:s:'))]) for (const m of safeList(r.members)) if (!claimed.has(m)) claimed.set(m, r);
    const marked = new Set(rows.filter((r) => r.kind !== 'g' && r.state && r.state !== 'new').map((r) => r.name));
    const splits = (await env.DB.prepare("SELECT note FROM ev_log WHERE act = 'split' AND ts > ? LIMIT 200").bind(now - 7 * 24 * H).all()).results.map((x) => safeList(x.note));
    const apart = (a, b) => splits.some((s) => s.includes(a) && s.includes(b));
    for (const l of lines) {
      const own = (l.row && rows.find((r) => r.id === l.row)) || l.members.map((m) => claimed.get(m)).find((r) => r && String(r.name).startsWith('g:s:'));
      // 模型说两条主线是同一件事、并到一条里时，可以从别的自动主线行拿成员（手动合并、选题会的行不碰；用户表过态的主线行也不碰）
      const loose = (r) => String(r.name).startsWith('g:s:') && (!r.state || r.state === 'new');
      const free = (m) => !claimed.has(m) || claimed.get(m) === own || (own && l.id && loose(claimed.get(m)));
      let mem = l.members.filter((m) => !marked.has(m) && free(m));
      if (own) mem = [...new Set(safeList(own.members).concat(mem))].filter(free);
      // 用户拆开过的：和已在行里的任何一件拆开过，就不加
      const keep = [];
      for (const m of mem) if (!keep.some((k) => apart(k, m))) keep.push(m);
      if (keep.length < (own ? 1 : 2)) continue;
      if (own) {
        const before = safeList(own.members);
        const fin = keep.slice(-8);
        if (fin.length === before.length && fin.every((m) => before.includes(m))) continue;
        if (fin.length < 2) continue;
        // 主线变大了，标题按模型这次给的更新；用户表过态或选题会起过标题的行，标题不动
        const retitle = (!own.state || own.state === 'new') && !own.topic;
        await env.DB.prepare('UPDATE events SET members = ?, title = COALESCE(?, title), title_en = COALESCE(?, title_en) WHERE id = ?').bind(JSON.stringify(fin), retitle ? l.zh || null : null, retitle ? l.en || null : null, own.id).run();
        own.members = JSON.stringify(fin);
        keep.length = 0; keep.push(...fin);
        // 从别的自动主线行拿过来的成员，在原来那行里去掉；剩不到两件的那行收起来
        const moved = new Map();
        for (const m of keep) {
          const r = claimed.get(m);
          if (r && r !== own && r.id && String(r.name).startsWith('g:s:')) moved.set(r.id, r);
        }
        for (const r of moved.values()) {
          const rest = safeList(r.members).filter((m) => !keep.includes(m));
          if (rest.length >= 2) await env.DB.prepare('UPDATE events SET members = ? WHERE id = ?').bind(JSON.stringify(rest), r.id).run();
          else await env.DB.prepare('UPDATE events SET gone = 1 WHERE id = ?').bind(r.id).run();
          r.members = JSON.stringify(rest);
        }
      } else {
        const name = 'g:s:' + now + ':' + n;
        await env.DB.prepare("INSERT INTO events (name, kind, members, title, title_en, state, created) VALUES (?, 'g', ?, ?, ?, 'new', ?)").bind(name, JSON.stringify(keep.slice(0, 8)), l.zh || null, l.en || null, now).run();
      }
      for (const m of keep) claimed.set(m, own || { name: 'g:s:new', members: '[]' });
      n++;
    }
  } catch {}
  return n;
}
/** 事件榜上现有的自动主线行，带上它们的成员在这次清单里的编号 */
async function openLines(env, list, now) {
  try {
    const rows = (await env.DB.prepare("SELECT id, title, members FROM events WHERE gone = 0 AND kind = 'g' AND name LIKE 'g:s:%' AND created > ? ORDER BY id DESC LIMIT 20").bind(now - 6 * 24 * H).all()).results;
    const at = new Map(list.map((s, i) => [s.name, i + 1]));
    return rows.map((r, k) => ({ id: 'L' + (k + 1), row: r.id, title: r.title, nums: safeList(r.members).map((m) => at.get(m)).filter(Boolean) })).filter((o) => o.nums.length);
  } catch {
    return [];
  }
}
const safeList = (s) => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** 用户在事件页“移出”过的消息（ev_log 里 act='move'，note 是“消息id | 原事件名”） */
async function movedOut(env, since) {
  try {
    const r = (await env.DB.prepare("SELECT note FROM ev_log WHERE act = 'move' AND ts > ? LIMIT 500").bind(since - 24 * H).all()).results;
    const ids = r.map((x) => String(x.note || '').split(' | ')[0]);
    // 记录只留 300 字，很长的消息 id 被截断了：按前缀比
    return { has: (id) => ids.some((x) => x === id || (x.length >= 290 && String(id).startsWith(x))) };
  } catch {
    return { has: () => false };
  }
}

/**
 * 看一遍还在进行的事件，把同一件事的并起来。
 * dry=true 只返回打算怎么并，不改数据库。force=true 即使没有新事件也看一遍。
 * 返回 { ok, list: 件数, fresh: 新事件数, merges: [{ canon, aliases }], moved: 改了几条消息 }
 */
export async function mergeStories(env, { now = Date.now(), dry = false, force = false } = {}) {
  const c = mergeConfig(env);
  const since = now - c.windowH * H;
  // 走 5 分以上消息的部分索引（idx_items_brief），一次几百行
  const all = (await env.DB.prepare('SELECT id, story, title, ts, score, topic, tickers, kind, score_by FROM items WHERE ts > ? AND score >= 5 AND dup_of IS NULL ORDER BY ts DESC LIMIT 1800').bind(since).all()).results;
  const rows = all.filter((r) => r.story);
  const named = storyList(rows).slice(0, c.maxList);
  const st = (await metaGet(env, 'story_alias'))?.v || {};
  const seen = st.seen || {};
  const alias = st.alias || {};
  const titles = st.titles || {};
  const offered = (await metaGet(env, 'story_offered'))?.v || {};
  // 没归进任何事件的消息：每条只拿给模型看一次；用户在事件页“移出”过的不再挂回去；行情汇总、数据合集本来就不归事件
  const out = c.file ? await movedOut(env, since) : { has: () => false };
  const loose = c.file ? all.filter((r) => !r.story && r.score_by === 'ai' && r.kind !== 'w' && r.kind !== 'd' && !offered[r.id] && !out.has(r.id)).slice(0, c.maxLoose)
    .map((r) => ({ name: '~' + r.id, item: r.id, n: 1, first: r.ts, last: r.ts, max: r.score || 0, topic: String(r.topic || '').split('|')[0].trim(), tickers: [...tickerSet(r.tickers)].slice(0, 4), sample: String(r.title || '').replace(/\s+/g, ' ').slice(0, 110) })) : [];
  const list = named.length ? [...named, ...loose] : [];
  // 新事件，加上还没有显示标题的旧事件（一次最多补 15 个，多了回答会超长被截断）
  const fresh = named.filter((s) => !seen[s.name]);
  const untitled = new Set(fresh.map((s) => s.name));
  for (const s of named) if (untitled.size < 15 && !titles[s.name]) untitled.add(s.name);
  // 标题还停在某一刻的行情（"盘前大涨15%"）、之后又来了新消息的，按现在的样例标题重起一次
  for (const s of named) if (untitled.size < 15 && snapTitle(titles[s.name]?.zh || s.name) && s.last > (titles[s.name]?.at || 0) + 2 * H && now - (titles[s.name]?.at || 0) > 6 * H) untitled.add(s.name);
  const need = untitled.size - fresh.length; // 没有新事件但还有没起标题的旧事件，也看一遍
  // 只为没名字的消息单独跑一遍时要攒一攒（5 条以上，或最早那条已等了 30 分钟），免得每 10 分钟都调一次模型
  const looseDue = loose.length >= 5 || (loose.length > 0 && now - Math.min(...loose.map((s) => s.first)) > 30 * 60_000);
  if (named.length < 2 || (!fresh.length && !need && !looseDue && !force)) return { ok: true, list: list.length, fresh: 0, merges: [], moved: 0 };
  if (!claudeUp(env)) return { ok: false, error: 'claude_down', list: list.length, fresh: fresh.length };
  const open = c.lines ? await openLines(env, list, now) : [];
  const openText = open.length ? '\n\nOpen storylines:\n' + open.map((o) => `${o.id}. ${o.title || '-'} = ${o.nums.join(', ') || '(none in this list)'}`).join('\n') : '';
  const res = await claudeText(env, { system: MERGE_SYSTEM, user: listText(list, untitled) + openText, maxTokens: 14000, kind: 'merge', think: true, effort: 'medium', timeout: 60_000 });
  const groups = res && parseGroups(res.text, list.length);
  if (!groups) return { ok: false, error: 'no_answer', list: list.length, fresh: fresh.length };
  const merges = planMerges(list, groups);
  const got = parseTitles(res.text, list);
  const lines = c.lines ? planLines(list, parseLines(res.text, list), merges).map((l) => ({ ...l, row: open.find((o) => o.id === l.id)?.row || null })) : [];
  if (dry) return { ok: true, dry: true, list: list.length, fresh: fresh.length, loose: loose.length, merges, lines, titles: got, names: list.map((s) => `${s.name} (${s.n})`) };
  for (const k of Object.keys(got)) if (!k.startsWith('~')) titles[k] = { ...got[k], at: now };
  // 这次问了但没给标题的，记一笔，免得每一轮都为它再问一次
  for (const k of untitled) if (!titles[k]) titles[k] = { at: now };

  let moved = 0;
  let filed = 0;
  for (const s of loose) offered[s.item] = now;
  for (const m of merges) {
    // 没名字的消息直接挂到留下的那件上
    for (const a of m.aliases.filter((x) => x.startsWith('~'))) {
      const r = await env.DB.prepare('UPDATE items SET story = ? WHERE id = ? AND story IS NULL').bind(m.canon, a.slice(1)).run();
      if (r.meta?.changes ?? r.changes) filed++;
    }
    m.aliases = m.aliases.filter((x) => !x.startsWith('~'));
    if (!m.aliases.length) continue;
    // 把并掉的名字下面的消息改到留下的那件上（包括 5 分以下、靠选题分或吸睛度归进来的）
    const ids = (await env.DB.prepare(`SELECT id FROM items WHERE ts > ? AND story IN (${m.aliases.map(() => '?').join(',')}) LIMIT 400`).bind(since - 12 * H, ...m.aliases).all()).results.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 50) {
      const part = ids.slice(i, i + 50);
      await env.DB.prepare(`UPDATE items SET story = ? WHERE id IN (${part.map(() => '?').join(',')})`).bind(m.canon, ...part).run();
    }
    moved += ids.length;
    for (const a of m.aliases) alias[a] = { to: m.canon, at: now };
    await followMerge(env, m.canon, m.aliases);
    // 留下的那件还没有简报、并掉的有：把简报挪过去，免得重写一遍
    try {
      const have = (await env.DB.prepare('SELECT key FROM briefs WHERE key = ?').bind('~' + m.canon).all()).results.length;
      if (!have) await env.DB.prepare('UPDATE briefs SET key = ? WHERE key = ?').bind('~' + m.canon, '~' + m.aliases[0]).run();
    } catch {}
  }
  const linked = lines.length ? await applyLines(env, lines, now) : 0;
  for (const s of named) seen[s.name] = now;
  for (const k of Object.keys(offered)) if (now - offered[k] > (c.windowH + 12) * H) delete offered[k];
  for (const k of Object.keys(seen)) if (now - seen[k] > (c.windowH + 12) * H) delete seen[k];
  for (const k of Object.keys(alias)) if (now - alias[k].at > 72 * H) delete alias[k];
  for (const k of Object.keys(titles)) if (now - (titles[k].at || 0) > 96 * H) delete titles[k];
  await metaSet(env, 'story_alias', { seen, alias, titles }, now);
  await metaSet(env, 'story_offered', offered, now);
  aliasMemo = { at: now, map: alias };
  return { ok: true, list: list.length, fresh: fresh.length, merges, moved, filed, linked };
}
