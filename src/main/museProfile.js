// Muse 头像与额度解析模块：兼容中英文文本及 GraphQL/REST JSON 响应

const MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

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
  const s = String(val).trim();
  const zh = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (zh) return `${Number(zh[1])}月${Number(zh[2])}日`;

  const en = s.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\b/i);
  if (en) {
    const m = MONTH_MAP[en[1].toLowerCase()];
    if (m) return `${m}月${Number(en[2])}日`;
  }

  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s]|$)/);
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
  if (u === '亿' || u === 'b' || u === 'billion') return n * 1e8;
  if (u === '万') return n * 1e4;
  if (u === 'm' || u === 'million') return n * 1e6;
  if (u === 'k' || u === 'thousand') return n * 1e3;
  return n;
}

/** 解析页面文本中的额度/词元/百分比信息 */
function parseUsageText(rawText) {
  const raw = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;

  const isExtra = /(?:额外|extra|additional|bonus|overage)/i.test(raw);
  const resetText = formatResetDate(raw);

  // 百分比：优先匹配“额外/已用 X%”或“X% used / left”
  let percent = null;
  let extra = isExtra;
  const zhExtra = raw.match(/额外\s*(\d{1,3}(?:\.\d+)?)\s*%/);
  const zhUsed = raw.match(/(?:已用|使用|消耗)\s*(\d{1,3}(?:\.\d+)?)\s*%/);
  const zhRemainPct = raw.match(/(?:剩余|余)\s*(\d{1,3}(?:\.\d+)?)\s*%/);
  const enUsed = raw.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|consumed|spent)/i);
  const enExtra = raw.match(/(?:extra|additional|bonus)\s*(\d{1,3}(?:\.\d+)?)\s*%|(\d{1,3}(?:\.\d+)?)\s*%\s*(?:extra|additional|bonus)/i);
  const enLeft = raw.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:left|remaining)/i);
  const anyPct = raw.match(/(\d{1,3}(?:\.\d+)?)\s*%/);

  if (zhExtra) {
    percent = Math.min(100, Number(zhExtra[1]));
    extra = true;
  } else if (enExtra) {
    percent = Math.min(100, Number(enExtra[1] || enExtra[2]));
    extra = true;
  } else if (zhUsed) {
    percent = Math.min(100, Number(zhUsed[1]));
  } else if (enUsed) {
    percent = Math.min(100, Number(enUsed[1]));
  } else if (zhRemainPct) {
    percent = Math.max(0, Math.min(100, Math.round((100 - Number(zhRemainPct[1])) * 10) / 10));
  } else if (enLeft) {
    percent = Math.max(0, Math.min(100, Math.round((100 - Number(enLeft[1])) * 10) / 10));
  } else if (anyPct) {
    percent = Math.min(100, Number(anyPct[1]));
  }

  // 剩余词元数
  let remainingText = '';
  const zhRemTokens = raw.match(/(?:剩余|余)\s*([\d.,]+)\s*(亿|万)?\s*(?:个)?(?:词元|tokens?)/i);
  const enRemTokens = raw.match(/([\d.,]+)\s*(billion|million|thousand|[bmk])?\s*(?:muse\s+)?tokens?\s*(?:left|remaining)/i);
  if (zhRemTokens) {
    const val = parseScaledNumber(zhRemTokens[1], zhRemTokens[2]);
    if (val !== null) remainingText = `余 ${formatTokenCount(val)}`;
  } else if (enRemTokens) {
    const val = parseScaledNumber(enRemTokens[1], enRemTokens[2]);
    if (val !== null) {
      // 英文 B 表示 10^9，这里修正 b/billion 换算
      const unit = (enRemTokens[2] || '').toLowerCase();
      const realVal = (unit === 'b' || unit === 'billion') ? val * 10 : val;
      remainingText = `余 ${formatTokenCount(realVal)}`;
    }
  }

  // “used / total tokens” 形式，用于推算百分比
  const ratioMatch = raw.match(/([\d.,]+)\s*(b|m|k|亿|万)?\s*\/\s*([\d.,]+)\s*(b|m|k|亿|万)?\s*(?:muse\s+)?(?:tokens?|词元)/i);
  if (ratioMatch) {
    const normUnit = u => {
      const s = String(u || '').toLowerCase();
      if (s === 'b') return 1e9;
      if (s === 'm') return 1e6;
      if (s === 'k') return 1e3;
      if (s === '亿') return 1e8;
      if (s === '万') return 1e4;
      return 1;
    };
    const used = parseFloat(ratioMatch[1].replace(/,/g, '')) * normUnit(ratioMatch[2]);
    const total = parseFloat(ratioMatch[3].replace(/,/g, '')) * normUnit(ratioMatch[4]);
    if (total > 0 && Number.isFinite(used)) {
      if (percent === null) percent = Math.min(100, Math.round((used / total) * 100));
      if (!remainingText && total >= used) remainingText = `余 ${formatTokenCount(total - used)}`;
    }
  }

  // 若既没有百分比也没有词元也没有重置日期，仍保留简短原文但不伪造百分比
  let text = raw.slice(0, 80);
  if (percent !== null || remainingText) {
    const parts = [];
    if (percent !== null) parts.push(`${extra ? '额外' : '已用'} ${percent}%`);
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
    raw: raw.slice(0, 160),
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

/** 从 GraphQL / REST JSON 响应中提取额度信息与头像 URL（有界遍历） */
function extractFromNetworkJson(json) {
  let usageInfo = null;
  let avatarUrl = '';
  if (!json || typeof json !== 'object') return { usageInfo, avatarUrl };

  const queue = [{ node: json, depth: 0, parentKey: '' }];
  let visited = 0;
  const MAX_NODES = 4000;
  const MAX_DEPTH = 12;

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
          if (typeof val === 'string' && isLikelyAvatarUrl(val)) {
            const lk = `${parentKey}.${k}`.toLowerCase();
            if (/(?:avatar|persona.*img|agent.*(?:avatar|img|pic|icon|image)|profile_pic)/i.test(lk)) {
              avatarUrl = val.trim();
              break;
            }
          } else if (val && typeof val === 'object' && !Array.isArray(val) && typeof val.uri === 'string' && isLikelyAvatarUrl(val.uri)) {
            const lk = `${parentKey}.${k}`.toLowerCase();
            if (/(?:avatar|persona.*img|agent.*(?:avatar|img|pic|icon|image)|profile_pic)/i.test(lk)) {
              avatarUrl = val.uri.trim();
              break;
            }
          }
        }
      }

      // 2) 尝试提取额度 / 词元信息
      if (!usageInfo) {
        const joined = keys.join(' ').toLowerCase();
        const hasQuotaCtx = /(?:token|quota|usage|allowance)/.test(joined) || /(?:token|quota|usage|allowance)/i.test(parentKey);
        const hasMetric = /(?:used|consumed|remaining|left|limit|total|additional|extra|percent|pct|reset)/.test(joined);

        if (hasQuotaCtx && hasMetric) {
          let used = null, remaining = null, total = null, extraTokens = null, percent = null, resetText = '', extra = false;
          for (const k of keys) {
            const lk = k.toLowerCase();
            const v = node[k];
            const n = numVal(v);
            if (n !== null) {
              if (/(?:additional|extra|bonus).*?(?:token|quota|remaining|balance|amount)?/.test(lk) && !/percent|pct/.test(lk)) {
                extraTokens = n;
                extra = extra || n > 0;
              } else if (/used|consumed|spent/.test(lk) && !/percent|pct/.test(lk)) {
                used = n;
              } else if (/remaining|left|available|balance/.test(lk) && !/percent|pct/.test(lk)) {
                remaining = n;
              } else if (/limit|total|allowance|cap|max/.test(lk) && !/percent|pct/.test(lk)) {
                total = n;
              } else if (/percent|pct|ratio/.test(lk)) {
                if (/additional|extra|bonus/.test(lk)) extra = true;
                percent = n > 0 && n <= 1 && /ratio/.test(lk) ? Math.round(n * 100) : Math.round(n * 10) / 10;
              }
            } else if (/reset|renew|expire|period_end|cycle_end/.test(lk)) {
              const d = formatResetDate(v);
              if (d) resetText = d;
            }
          }

          if (percent === null && total && total > 0 && used !== null) {
            percent = Math.min(100, Math.round((used / total) * 100));
          } else if (percent === null && total && total > 0 && remaining !== null) {
            percent = Math.max(0, Math.min(100, Math.round(((total - remaining) / total) * 100)));
          }

          const hasEnough = (percent !== null) || (remaining !== null) || (extraTokens !== null) || (used !== null && total !== null);
          if (hasEnough) {
            const parts = [];
            if (percent !== null) parts.push(`${extra ? '额外' : '已用'} ${percent}%`);
            const showRem = remaining !== null ? remaining : (total !== null && used !== null && total >= used ? total - used : extraTokens);
            if (showRem !== null) parts.push(`余 ${formatTokenCount(showRem)}`);
            if (resetText) parts.push(resetText);
            if (parts.length) {
              usageInfo = {
                text: parts.join(' · '),
                percent,
                extra,
                resetText,
                raw: JSON.stringify(node).slice(0, 160),
                updatedAt: Date.now()
              };
            }
          }
        }
      }

      if (usageInfo && avatarUrl) break;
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

  return { usageInfo, avatarUrl };
}

module.exports = {
  formatTokenCount,
  formatResetDate,
  parseUsageText,
  extractFromNetworkJson
};
