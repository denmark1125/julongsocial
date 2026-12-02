import { EDITOR_FEE_BY_TIER, type DurationTier, type EditorFeeRule, type EditorFeeTier } from '../types';

/**
 * 每位剪輯師自己的剪輯費（12-02）。兩種：
 *   fixed —— 一支固定金額
 *   tiers —— 照秒數分級，可以設很多級（例：30 秒以下 600／30～60 秒 750／60 秒以上 900）
 * 沒設的剪輯師＝公司預設：每支 750（12-02 使用者定）。
 * ⚠️ 已經用舊兩級（durationTier）送審的片照舊算（EDITOR_FEE_BY_TIER），只有之後送審的片照這裡算。
 */

export const FEE_MAX = 100000;

/** 公司預設：沒設的剪輯師每支 750（12-02） */
export const DEFAULT_FEE_RULE: EditorFeeRule = { mode: 'fixed', amount: 750 };

/** 點「要照秒數分級？」時預填的樣子（舊的公司兩級） */
export const TIER_TEMPLATE: EditorFeeRule = {
  mode: 'tiers',
  tiers: [{ maxSeconds: 60, amount: EDITOR_FEE_BY_TIER.under60 }, { maxSeconds: null, amount: EDITOR_FEE_BY_TIER.over60 }],
};

const okAmount = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= FEE_MAX;

/** 設定有沒有問題；沒問題回 null，有問題回一句白話 */
export function feeRuleError(rule: EditorFeeRule | null | undefined): string | null {
  if (!rule) return null;
  if (rule.mode === 'fixed') return okAmount(rule.amount) ? null : `金額要是 0 到 ${FEE_MAX} 的整數`;
  const t = rule.tiers || [];
  if (t.length < 1) return '至少要有一級';
  if (t[t.length - 1].maxSeconds !== null) return '最後一級要是「以上」';
  let prev = 0;
  for (let i = 0; i < t.length; i++) {
    if (!okAmount(t[i].amount)) return `第 ${i + 1} 級金額要是 0 到 ${FEE_MAX} 的整數`;
    if (i === t.length - 1) break;
    const s = t[i].maxSeconds;
    if (typeof s !== 'number' || !Number.isInteger(s) || s <= prev) return '秒數要由小到大、而且是整數';
    prev = s;
  }
  return null;
}

/** 這位剪輯師實際照什麼算：自己的設定，沒有就公司預設 */
export function effectiveFeeRule(r: EditorFeeRule | null | undefined): EditorFeeRule {
  return customFeeRule(r) || DEFAULT_FEE_RULE;
}

/** 這位剪輯師有沒有自己的計價（有而且設定正確才算） */
export function customFeeRule(r: EditorFeeRule | null | undefined): EditorFeeRule | null {
  return r && !feeRuleError(r) ? r : null;
}

export interface FeeChoice { key: string; label: string; amount: number }

/** 交片送審／管帳調價時可以選的級距 */
export function feeChoices(rule: EditorFeeRule): FeeChoice[] {
  if (rule.mode === 'fixed') return [{ key: 'fixed', label: '每支固定', amount: rule.amount }];
  return rule.tiers.map((t: EditorFeeTier, i) => {
    const lo = i === 0 ? null : rule.tiers[i - 1].maxSeconds;
    const label = t.maxSeconds === null
      ? (lo === null ? '不分長度' : `${lo} 秒以上`)
      : lo === null ? `${t.maxSeconds} 秒以下` : `${lo}～${t.maxSeconds} 秒`;
    return { key: String(t.maxSeconds ?? 'top'), label, amount: t.amount };
  });
}

/** 一句話講這位剪輯師怎麼算，例：「60 秒以下 750、60 秒以上 900」「每支 800」 */
export function describeFeeRule(rule: EditorFeeRule): string {
  if (rule.mode === 'fixed') return `每支 ${rule.amount.toLocaleString()}`;
  return feeChoices(rule).map(c => `${c.label} ${c.amount.toLocaleString()}`).join('、');
}

/** 舊的兩級（durationTier）對到預設分級的哪一格，送審視窗預選用 */
export function defaultChoiceKey(tier: DurationTier | undefined): string {
  return tier === 'over60' ? 'top' : '60';
}
