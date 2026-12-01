// 新上市公司补代码：打分用的 AI 训练资料比这些公司上市早，常把它们当成未上市公司、不给股票代码。
// 标题里出现公司名就补上代码（不花钱、不调 AI）。以后又有大公司上市、AI 不认识的，在这里加一行。
// 已核对（2026-12-01 网上查证）：SpaceX 2026-06-12 在纳斯达克上市，代码 SPCX；Anthropic 2026-11-19 在纳斯达克上市，代码 ANT。
export const RECENT_LISTINGS = [
  { t: 'SPCX', re: /space\s?x|太空探索技术/i },
  { t: 'ANT', re: /anthropic/i },
];

/** 按标题补上新上市公司的代码。tickers 是逗号分隔的字符串，补上的排在 AI 给的后面，最多 4 个 */
export function addListed(title, tickers) {
  const have = String(tickers || '').split(',').map((x) => x.trim()).filter(Boolean);
  const add = RECENT_LISTINGS.filter((x) => x.re.test(String(title || '')) && !have.includes(x.t)).map((x) => x.t);
  if (!add.length) return String(tickers || '');
  return [...have, ...add].slice(0, 4).join(',');
}
