/**
 * 关键字查询统一口径（前端镜像）。
 *
 * 后端共用实现在 `robotech-rs/robotech/src/keyword.rs`，两侧语义必须保持一致；
 * 本文件经 frontend-kit 分发全站，禁止各页再自己 split / lower / includes。
 *
 * 口径：
 * 1. 多关键字 AND：按空白（含全角空格 U+3000、Tab、换行）拆成多个关键字，
 *    一条记录必须同时命中每一个关键字才算命中。
 * 2. 引号短语：`"a b"`、中文引号 `“a b”` 包起来的内容视为一个关键字，内部空格不拆；
 *    未闭合的引号不报错，按「引号后的剩余内容为一个关键字」处理。
 * 3. 不区分大小写；按小写去重，保留首次出现的原始大小写与顺序。
 * 4. 空白 / 只有分隔符的输入视为无关键字（匹配一切）。
 *
 * 服务端检索（`_keyword` / 各服务 keyword 参数）直接传原始输入串即可，拆分由后端统一完成；
 * 本文件用于搜索框展示（关键字个数提示）以及前端本地过滤（区域树、卡片筛选、地图搜索等）。
 */

/**
 * 解析关键字查询串。
 *
 * @param input 用户输入的原始关键字串
 * @returns 规范化后的关键字列表（保留首次出现的大小写）；空串或纯空白返回空数组
 */
export function parseKeywords(input: string): string[] {
  const keywords: string[] = [];
  const seen = new Set<string>();
  let current = "";
  let closing: string | null = null;

  const flush = () => {
    const token = current.trim();
    current = "";
    if (!token) return;
    const key = token.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    keywords.push(token);
  };

  for (const ch of input) {
    if (closing !== null) {
      if (ch === closing) closing = null;
      else current += ch;
      continue;
    }
    if (ch === '"') {
      closing = '"';
    } else if (ch === "“") {
      closing = "”";
    } else if (/\s/.test(ch)) {
      flush();
    } else {
      current += ch;
    }
  }
  flush();
  return keywords;
}

/**
 * 规范化关键字串用于展示 / 提交：拆词后按「含空白的关键字用双引号括起」重新拼接。
 * 与 `parseKeywords` 往返一致（`parseKeywords(formatKeywordQuery(x))` 等于 `parseKeywords(x)`）。
 *
 * @param input 用户输入的原始关键字串
 * @returns 单空格分隔的规范关键字串；无关键字返回空串
 */
export function formatKeywordQuery(input: string): string {
  return parseKeywords(input)
    .map((token) => (/\s/.test(token) ? `"${token}"` : token))
    .join(" ");
}

/**
 * 生成一个可复用的本地匹配器：关键字只解析一次，适合在列表/树的循环里对多条候选判断。
 * 传入文本应包含所有可搜索字段（多字段用换行拼接），匹配时统一转小写做字面量包含判断。
 *
 * @param query 用户输入的原始关键字串
 * @returns 判定函数；无关键字时恒返回 true
 */
export function keywordMatcher(query: string): (haystack: string) => boolean {
  const keywords = parseKeywords(query).map((token) => token.toLowerCase());
  if (keywords.length === 0) return () => true;
  return (haystack: string) => {
    const lower = haystack.toLowerCase();
    return keywords.every((keyword) => lower.includes(keyword));
  };
}

/**
 * 本地匹配：多关键字 AND、大小写不敏感、字面量包含（`%` / `_` 不是通配符）。
 *
 * @param haystack 待匹配文本（可把多个字段拼成一个字符串传入）
 * @param query 用户输入的原始关键字串
 * @returns 全部关键字都命中返回 true；无关键字恒为 true
 */
export function matchesKeywords(haystack: string, query: string): boolean {
  return keywordMatcher(query)(haystack);
}