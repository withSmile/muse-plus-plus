// Muse 头像与额度解析模块：兼容中英文文本（含两层周限额+额外额度）及 NDJSON/GraphQL/REST JSON 响应

const MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

function normSpace(s) {
  return String(s || '').replace(/[\u00a0\u200b\u200c\u200d]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function isValidPercent(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
}

function fmtPctNum(n) {
  if (!isValidPercent(n)) return '';
  return Math.abs(n - Math.round(n)) < 0.05 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, '');
}

/** 校验额度对象是否合法：拒绝缺失指标或包含超范围（>100% / 超长数字%）的百分比 */
function isValidUsageInfo(info) {
  if (!info || typeof info !== 'object') return false;
  const text = normSpace(info.text);
  if (!text) return false;
  const hasPct = info.percent !== null && info.percent !== undefined;
  if (hasPct && !isValidPercent(info.percent)) return false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*%/g)) {
    const rawNum = m[1];
    const intPart = rawNum.split('.')[0];
    const val = Number(rawNum);
    if (intPart.length > 3 || !Number.isFinite(val) || val < 0 || val > 100) return false;
  }
  return (hasPct && isValidPercent(info.percent))
    || !!info.resetText
    || /(?:\d{1,3}(?:\.\d+)?\s*%|词元|tokens?)/i.test(text);
}

/** 格式化词元数量，如 970000000 -> "9.7 亿个词元" */
function formatTokenCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return '';
  if (num >= 1e8) {
    const v = num / 1e8;
    const s = Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
    return `${s} 亿个词元`;
  }
  if (num >= 1e4) {
    const v = num / 1e4;
    const s = Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
    return `${s} 万个词元`;
  }
  return `${Math.round(num)} 个词元`;
}

/** 格式化重置日期为 "M月D日" */
function formatResetDate(val) {
  if (val === null || val === undefined || val === '') return '';
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val < 1e12 ? val * 1000 : val;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime()) && d.getFullYear() >= 2024 && d.getFullYear() <= 2100) {
      return `${d.getMonth() + 1}月${d.getDate()}日`;
    }
    return '';
  }
  const s = normSpace(val);
  // 纯数字字符串按 Unix 时间戳解析
  if (/^\d{9,13}$/.test(s)) return formatResetDate(Number(s));

  const zh = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (zh) return `${Number(zh[1])}月${Number(zh[2])}日`;

  const en = s.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\b/i);
  if (en) {
    const m = MONTH_MAP[en[1].toLowerCase()];
    if (m) return `${m}月${Number(en[2])}日`;
  }

  const iso = s.match(/\b(\d{4})-(\d{2})-(\d{2})(?:[T\s]|$)/);
  if (iso) return `${Number(iso[2])}月${Number(iso[3])}日`;

  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed) && /[-/:]/.test(s)) {
    const d = new Date(parsed);
    if (d.getFullYear() >= 2024 && d.getFullYear() <= 2100) {
      return `${d.getMonth() + 1}月${d.getDate()}日`;
    }
  }
  return '';
}

function parseScaledNumber(numStr, unitStr) {
  const n = parseFloat(String(numStr).replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  const u = String(unitStr || '').trim().toLowerCase();
  if (u === '亿') return n * 1e8;
  if (u === '万') return n * 1e4;
  if (u === 'b' || u === 'billion') return n * 1e9;
  if (u === 'm' || u === 'million') return n * 1e6;
  if (u === 'k' || u === 'thousand') return n * 1e3;
  return n;
}

function extractPercentFromText(s) {
  const validPct = raw => {
    if (raw === undefined || raw === null || raw === '') return null;
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
  };
  const zhExtra = s.match(/额外(?:的?(?:使用)?额度)?\s*(\d{1,3}(?:\.\d+)?)\s*%/);
  const zhUsed = s.match(/(?:已使用|已用|使用|消耗)\s*(\d{1,3}(?:\.\d+)?)\s*%/);
  const zhRemainPct = s.match(/(?:剩余|余)\s*(\d{1,3}(?:\.\d+)?)\s*%/);
  const enExtra = s.match(/(?:extra|additional|bonus)\s*(?:usage\s*)?(\d{1,3}(?:\.\d+)?)\s*%|(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%\s*(?:extra|additional|bonus)/i);
  const enUsed = s.match(/(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|consumed|spent)/i);
  const enLeft = s.match(/(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%\s*(?:left|remaining)/i);
  const anyPct = s.match(/(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%/);

  if (zhExtra) {
    const v = validPct(zhExtra[1]);
    if (v !== null) return { percent: v, extra: true };
  }
  if (enExtra) {
    const v = validPct(enExtra[1] || enExtra[2]);
    if (v !== null) return { percent: v, extra: true };
  }
  if (zhUsed) {
    const v = validPct(zhUsed[1]);
    if (v !== null) return { percent: v, extra: false };
  }
  if (enUsed) {
    const v = validPct(enUsed[1]);
    if (v !== null) return { percent: v, extra: false };
  }
  if (zhRemainPct) {
    const v = validPct(zhRemainPct[1]);
    if (v !== null) return { percent: Math.round((100 - v) * 10) / 10, extra: false };
  }
  if (enLeft) {
    const v = validPct(enLeft[1]);
    if (v !== null) return { percent: Math.round((100 - v) * 10) / 10, extra: false };
  }
  if (anyPct) {
    const v = validPct(anyPct[1]);
    if (v !== null) return { percent: v, extra: false };
  }
  return { percent: null, extra: false };
}

function extractRemainingTokensText(s) {
  const zhRemTokens = s.match(/(?:剩余|余)\s*([\d.,]+)\s*(亿|万)?\s*(?:个)?(?:muse\s+)?(?:词元|tokens?)/i);
  if (zhRemTokens) {
    const val = parseScaledNumber(zhRemTokens[1], zhRemTokens[2]);
    if (val !== null) return `余 ${formatTokenCount(val)}`;
  }
  const enRemTokens = s.match(/([\d.,]+)\s*(billion|million|thousand|[bmk])?\s*(?:muse\s+)?tokens?\s*(?:left|remaining)/i);
  if (enRemTokens) {
    const val = parseScaledNumber(enRemTokens[1], enRemTokens[2]);
    if (val !== null) return `余 ${formatTokenCount(val)}`;
  }
  return '';
}

function extractResetFromText(s) {
  const zhLine = s.match(/(?:周限额重置时间|重置时间|重置日期|刷新时间)\s*[:：]?\s*(\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{2}-\d{2})/);
  if (zhLine) return formatResetDate(zhLine[1]);
  const enLine = s.match(/(?:weekly\s+limit\s+resets?|resets?\s+(?:on\s+)?)\s*([a-z]+\s+\d{1,2}|\d{4}-\d{2}-\d{2})/i);
  if (enLine) return formatResetDate(enLine[1]);
  return formatResetDate(s);
}

/** 解析页面文本中的额度/词元/百分比信息（兼容 muse.ai 两层“免费版+额外的使用额度”弹窗） */
function parseUsageText(rawText) {
  const raw = normSpace(rawText);
  if (!raw) return null;

  // 两层分段识别：周限额区 + 额外的使用额度区
  const extraSplitRe = /(?:额外的使用额度|额外使用额度|额外额度|extra\s+usage|additional\s+usage)/i;
  const splitMatch = raw.match(extraSplitRe);
  if (splitMatch && splitMatch.index !== undefined) {
    const weeklyPart = raw.slice(0, splitMatch.index).trim();
    const extraPart = raw.slice(splitMatch.index).trim();

    const wPctObj = weeklyPart ? extractPercentFromText(weeklyPart) : { percent: null };
    const ePctObj = extractPercentFromText(extraPart);
    const weeklyReset = extractResetFromText(weeklyPart) || extractResetFromText(raw);
    const extraRemainText = extractRemainingTokensText(extraPart) || extractRemainingTokensText(weeklyPart);
    const wPct = wPctObj.percent;
    const ePct = ePctObj.percent;

    // 情况 1：周限额已满（>=100%），展示额外额度
    if (wPct !== null && wPct >= 100 && (ePct !== null || extraRemainText)) {
      const showPct = ePct !== null ? ePct : 0;
      const parts = [`额外 ${fmtPctNum(showPct)}%`];
      if (extraRemainText) parts.push(extraRemainText);
      return {
        text: parts.join(' · '),
        percent: showPct,
        extra: true,
        resetText: weeklyReset,
        weeklyPercent: wPct,
        extraPercent: ePct,
        raw: raw.slice(0, 240),
        updatedAt: Date.now()
      };
    }

    // 情况 2：周限额未满，优先展示周限额进度 + 额外剩余 + 重置日期
    if (wPct !== null) {
      const parts = [`已用 ${fmtPctNum(wPct)}%`];
      if (extraRemainText) parts.push(extraRemainText);
      if (weeklyReset) parts.push(weeklyReset);
      return {
        text: parts.join(' · '),
        percent: wPct,
        extra: false,
        resetText: weeklyReset,
        weeklyPercent: wPct,
        extraPercent: ePct,
        raw: raw.slice(0, 240),
        updatedAt: Date.now()
      };
    }

    // 情况 3：仅抓到了额外额度区块
    if (ePct !== null || extraRemainText) {
      const parts = [];
      if (ePct !== null) parts.push(`额外 ${fmtPctNum(ePct)}%`);
      if (extraRemainText) parts.push(extraRemainText);
      if (weeklyReset) parts.push(weeklyReset);
      return {
        text: parts.join(' · '),
        percent: ePct,
        extra: true,
        resetText: weeklyReset,
        raw: raw.slice(0, 240),
        updatedAt: Date.now()
      };
    }
  }

  // 单行/通用格式识别（向后兼容旧文案）
  const isExtra = /(?:额外|extra|additional|bonus|overage)/i.test(raw);
  const resetText = extractResetFromText(raw);
  const pctObj = extractPercentFromText(raw);
  let percent = pctObj.percent;
  const extra = pctObj.extra || isExtra;
  let remainingText = extractRemainingTokensText(raw);

  // “used / total tokens” 形式，用于推算百分比
  const ratioMatch = raw.match(/([\d.,]+)\s*(b|m|k|亿|万)?\s*\/\s*([\d.,]+)\s*(b|m|k|亿|万)?\s*(?:muse\s+)?(?:tokens?|词元)/i);
  if (ratioMatch) {
    const used = parseScaledNumber(ratioMatch[1], ratioMatch[2]);
    const total = parseScaledNumber(ratioMatch[3], ratioMatch[4]);
    if (total !== null && total > 0 && used !== null) {
      if (percent === null) percent = Math.min(100, Math.round((used / total) * 100));
      if (!remainingText && total >= used) remainingText = `余 ${formatTokenCount(total - used)}`;
    }
  }

  let text = raw.slice(0, 80);
  if (percent !== null || remainingText) {
    const parts = [];
    if (percent !== null) parts.push(`${extra ? '额外' : '已用'} ${fmtPctNum(percent)}%`);
    if (remainingText) parts.push(remainingText);
    else if (extra && /\+/.test(raw)) parts.push('+…');
    if (resetText) parts.push(resetText);
    text = parts.join(' · ');
  }

  return {
    text,
    percent,
    extra,
    resetText,
    raw: raw.slice(0, 240),
    updatedAt: Date.now()
  };
}

function isLikelyAvatarUrl(url) {
  if (typeof url !== 'string') return false;
  const s = url.trim();
  if (!/^https:\/\//i.test(s)) return false;
  if (/(?:favicon|logo|brand|wordmark|sprite|banner|placeholder|\.svg(?:$|\?))/i.test(s)) return false;
  return true;
}

function numVal(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return null;
}

const QUOTA_CTX_RE = /(?:token|quota|usage|allowance|credit|billing|plan|tier|subscription|meter|limit|overage|extra_usage|weekly|entitlement|consumption|utilization)/i;
const QUOTA_METRIC_RE = /(?:used|consumed|spent|remaining|left|available|balance|limit|total|allowance|additional|extra|bonus|percent|pct|ratio|reset|renew|expire|period_end|cycle_end|utilization)/i;
const RESET_KEY_RE = /(?:reset|renew|expire|period_end|cycle_end|reset_at|reset_time|reset_date)/i;
const NON_QUOTA_RATIO_RE = /(?:aspect|pixel|width|height|size|frame|video|image|audio|compress|sample|zoom|scale|device|screen|bitrate|fps|id|time|timestamp|ms|sec|epoch|count|index|version)/i;

function scoreUsageInfo(info) {
  if (!info || !info.text) return 0;
  let score = 0;
  if (typeof info.percent === 'number') score += 4;
  if (/余\s/.test(info.text)) score += 3;
  if (info.resetText) score += 2;
  if (info.extra) score += 1;
  return score;
}

function mergeTwoTierUsage(candidates) {
  if (!candidates.length) return null;
  let weekly = null;
  let extraCand = null;
  let bestSingle = null;

  for (const c of candidates) {
    if (!bestSingle || scoreUsageInfo(c.info) > scoreUsageInfo(bestSingle.info)) bestSingle = c;
    if (c.kind === 'extra') {
      if (!extraCand || scoreUsageInfo(c.info) > scoreUsageInfo(extraCand.info)) extraCand = c;
    } else if (c.kind === 'weekly') {
      if (!weekly || scoreUsageInfo(c.info) > scoreUsageInfo(weekly.info)) weekly = c;
    }
  }

  // 同时存在周限额与额外额度节点时合并展示
  if (weekly && extraCand) {
    const wPct = weekly.percent;
    const ePct = extraCand.percent;
    const eRem = extraCand.remaining !== null ? `余 ${formatTokenCount(extraCand.remaining)}` : '';
    const reset = weekly.resetText || extraCand.resetText || '';
    if (wPct !== null && wPct >= 100) {
      const showPct = ePct !== null ? ePct : 0;
      const parts = [`额外 ${fmtPctNum(showPct)}%`];
      if (eRem) parts.push(eRem);
      return {
        text: parts.join(' · '),
        percent: showPct,
        extra: true,
        resetText: reset,
        weeklyPercent: wPct,
        extraPercent: ePct,
        raw: `weekly=${weekly.raw} | extra=${extraCand.raw}`.slice(0, 240),
        updatedAt: Date.now()
      };
    }
    if (wPct !== null) {
      const parts = [`已用 ${fmtPctNum(wPct)}%`];
      if (eRem) parts.push(eRem);
      else if (weekly.remaining !== null) parts.push(`余 ${formatTokenCount(weekly.remaining)}`);
      if (reset) parts.push(reset);
      return {
        text: parts.join(' · '),
        percent: wPct,
        extra: false,
        resetText: reset,
        weeklyPercent: wPct,
        extraPercent: ePct,
        raw: `weekly=${weekly.raw} | extra=${extraCand.raw}`.slice(0, 240),
        updatedAt: Date.now()
      };
    }
  }

  return bestSingle ? bestSingle.info : null;
}

/** 从 GraphQL / REST / tRPC JSON 响应中提取额度信息与头像 URL（有界遍历，支持两层额度合并） */
function extractFromNetworkJson(json) {
  let avatarUrl = '';
  const usageCandidates = [];
  if (!json || typeof json !== 'object') return { usageInfo: null, avatarUrl };

  const queue = [{ node: json, depth: 0, parentKey: '' }];
  let visited = 0;
  const MAX_NODES = 6000;
  const MAX_DEPTH = 14;

  while (queue.length && visited < MAX_NODES) {
    const { node, depth, parentKey } = queue.shift();
    visited++;
    if (!node || typeof node !== 'object') continue;

    if (!Array.isArray(node)) {
      const keys = Object.keys(node);

      // 1) 尝试提取头像 URL
      if (!avatarUrl) {
        for (const k of keys) {
          const val = node[k];
          const lk = `${parentKey}.${k}`.toLowerCase();
          if (typeof val === 'string' && isLikelyAvatarUrl(val)) {
            if (/(?:avatar|persona.*img|agent.*(?:avatar|img|pic|icon|image)|profile_pic)/i.test(lk)) {
              avatarUrl = val.trim();
              break;
            }
          } else if (val && typeof val === 'object' && !Array.isArray(val) && typeof val.uri === 'string' && isLikelyAvatarUrl(val.uri)) {
            if (/(?:avatar|persona.*img|agent.*(?:avatar|img|pic|icon|image)|profile_pic)/i.test(lk)) {
              avatarUrl = val.uri.trim();
              break;
            }
          }
        }
      }

      // 2) 尝试提取额度 / 词元信息（先解析重置时间字段，避免数字型 Unix 时间戳被 numVal 吞掉）
      const joined = keys.join(' ').toLowerCase();
      const hasQuotaCtx = QUOTA_CTX_RE.test(joined) || QUOTA_CTX_RE.test(parentKey);
      const hasMetric = QUOTA_METRIC_RE.test(joined);

      if (hasQuotaCtx && hasMetric) {
        let used = null;
        let remaining = null;
        let total = null;
        let extraTokens = null;
        let percent = null;
        let resetText = '';
        let extra = /(?:extra|additional|bonus|overage)/i.test(parentKey);
        const isWeekly = /(?:weekly|week|plan|subscription|tier|base)/i.test(parentKey + ' ' + joined);

        for (const k of keys) {
          const lk = k.toLowerCase();
          const v = node[k];
          // 优先检查重置/到期时间字段（兼容数字 Unix 秒/毫秒时间戳与 ISO 字符串）
          if (RESET_KEY_RE.test(lk)) {
            const d = formatResetDate(v);
            if (d) resetText = d;
            continue;
          }
          const n = numVal(v);
          if (n !== null) {
            if (/(?:additional|extra|bonus|overage).*?(?:token|quota|remaining|balance|amount)?/.test(lk) && !/percent|pct|ratio/.test(lk)) {
              extraTokens = n;
              if (n > 0) extra = true;
            } else if (/(?:used|consumed|spent)/.test(lk) && !/percent|pct|ratio/.test(lk)) {
              used = n;
            } else if (/(?:remaining|left|available|balance)/.test(lk) && !/percent|pct|ratio/.test(lk)) {
              remaining = n;
            } else if (/(?:limit|total|allowance|cap|max)/.test(lk) && !/percent|pct|ratio/.test(lk)) {
              total = n;
            } else if (/(?:percent|pct|ratio|utilization)/.test(lk)) {
              if (NON_QUOTA_RATIO_RE.test(lk)) continue;
              if (/ratio/.test(lk)) {
                if (n >= 0 && n <= 1) {
                  if (/(?:additional|extra|bonus|overage)/.test(lk)) extra = true;
                  percent = Math.round(n * 1000) / 10;
                }
              } else if (/utilization/.test(lk)) {
                if (n >= 0 && n <= 1) {
                  if (/(?:additional|extra|bonus|overage)/.test(lk)) extra = true;
                  percent = Math.round(n * 1000) / 10;
                } else if (n > 1 && n <= 100) {
                  if (/(?:additional|extra|bonus|overage)/.test(lk)) extra = true;
                  percent = Math.round(n * 10) / 10;
                }
              } else if (n >= 0 && n <= 100) {
                if (/(?:additional|extra|bonus|overage)/.test(lk)) extra = true;
                percent = Math.round(n * 10) / 10;
              }
            }
          }
        }

        if (percent === null && total && total > 0 && used !== null && used >= 0 && used <= total * 1.05) {
          percent = Math.max(0, Math.min(100, Math.round((used / total) * 100)));
        } else if (percent === null && total && total > 0 && remaining !== null && remaining >= 0 && remaining <= total * 1.05) {
          percent = Math.max(0, Math.min(100, Math.round(((total - remaining) / total) * 100)));
        }
        if (percent !== null && !isValidPercent(percent)) percent = null;

        const hasEnough = (percent !== null) || (remaining !== null) || (extraTokens !== null) || (used !== null && total !== null);
        if (hasEnough) {
          const showRem = remaining !== null
            ? remaining
            : (total !== null && used !== null && total >= used ? total - used : extraTokens);
          const parts = [];
          if (percent !== null) parts.push(`${extra ? '额外' : '已用'} ${fmtPctNum(percent)}%`);
          if (showRem !== null) parts.push(`余 ${formatTokenCount(showRem)}`);
          if (resetText) parts.push(resetText);
          if (parts.length) {
            const rawSnippet = JSON.stringify(node).slice(0, 160);
            const info = {
              text: parts.join(' · '),
              percent,
              extra,
              resetText,
              raw: rawSnippet,
              updatedAt: Date.now()
            };
            const kind = /(?:extra|additional|bonus|overage)/i.test(parentKey)
              ? 'extra'
              : (isWeekly ? 'weekly' : (extra && extraTokens === null ? 'extra' : 'single'));
            usageCandidates.push({ kind, percent, remaining: showRem, resetText, raw: rawSnippet, info });
          }
        }
      }

      if (depth < MAX_DEPTH) {
        for (const k of keys) {
          const val = node[k];
          if (val && typeof val === 'object') {
            queue.push({ node: val, depth: depth + 1, parentKey: k });
          }
        }
      }
    } else if (depth < MAX_DEPTH) {
      for (const item of node) {
        if (item && typeof item === 'object') {
          queue.push({ node: item, depth: depth + 1, parentKey });
        }
      }
    }
  }

  return { usageInfo: mergeTwoTierUsage(usageCandidates), avatarUrl };
}

/** 解析网络原始文本：兼容 for (;;); 前缀、单段 JSON、以及多行 NDJSON */
function extractFromNetworkText(rawText) {
  let s = String(rawText || '').trim();
  if (!s) return { usageInfo: null, avatarUrl: '' };
  if (s.startsWith('for (;;);')) s = s.slice(9).trim();

  const parseOne = chunk => {
    try { return extractFromNetworkJson(JSON.parse(chunk)); } catch { return null; }
  };

  if (s.startsWith('{') || s.startsWith('[')) {
    const direct = parseOne(s);
    if (direct) return direct;
  }

  // 多行 NDJSON 逐行解析并合并最佳结果
  let bestUsage = null;
  let bestAvatar = '';
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{') && !t.startsWith('[')) continue;
    const found = parseOne(t);
    if (!found) continue;
    if (!bestAvatar && found.avatarUrl) bestAvatar = found.avatarUrl;
    if (found.usageInfo && (!bestUsage || scoreUsageInfo(found.usageInfo) > scoreUsageInfo(bestUsage))) {
      bestUsage = found.usageInfo;
    }
  }
  return { usageInfo: bestUsage, avatarUrl: bestAvatar };
}

module.exports = {
  formatTokenCount,
  formatResetDate,
  isValidUsageInfo,
  scoreUsageInfo,
  parseUsageText,
  extractFromNetworkJson,
  extractFromNetworkText
};
