import { describe, expect, it } from 'vitest';
import { customFeeRule, describeFeeRule, feeChoices, feeRuleError, DEFAULT_FEE_RULE } from '../editorFeeRule';
import { canReassignEditor } from '../editorBilling';

describe('剪輯師自己的剪輯費（12-02）', () => {
  it('預設＝公司兩級', () => {
    expect(describeFeeRule(DEFAULT_FEE_RULE)).toBe('60 秒以下 750、60 秒以上 900');
  });
  it('固定金額與多級', () => {
    expect(describeFeeRule({ mode: 'fixed', amount: 800 })).toBe('每支 800');
    const r = { mode: 'tiers' as const, tiers: [{ maxSeconds: 30, amount: 600 }, { maxSeconds: 60, amount: 750 }, { maxSeconds: null, amount: 900 }] };
    expect(feeChoices(r).map(c => c.label)).toEqual(['30 秒以下', '30～60 秒', '60 秒以上']);
    expect(feeRuleError(r)).toBeNull();
  });
  it('設錯的不採用（退回公司預設）', () => {
    expect(feeRuleError({ mode: 'tiers', tiers: [{ maxSeconds: 60, amount: 750 }, { maxSeconds: 30, amount: 1 }, { maxSeconds: null, amount: 9 }] })).not.toBeNull();
    expect(feeRuleError({ mode: 'tiers', tiers: [{ maxSeconds: 60, amount: 750 }] })).not.toBeNull();
    expect(feeRuleError({ mode: 'fixed', amount: -1 })).not.toBeNull();
    expect(feeRuleError({ mode: 'fixed', amount: 200000 })).not.toBeNull();
    expect(customFeeRule({ feeRule: { mode: 'fixed', amount: NaN } })).toBeNull();
    expect(customFeeRule({})).toBeNull();
  });
});

describe('成片已上傳還能更正剪輯師（12-02）', () => {
  it('主管可以（連請款歸屬一起改），一般同事不行，入單後誰都不行', () => {
    const up = { cloudUploadedAt: '2026-11-25T00:00:00Z' };
    expect(canReassignEditor(up, 'manager')).toMatchObject({ ok: true, fixesBilling: true });
    expect(canReassignEditor(up, 'engineer').ok).toBe(true);
    expect(canReassignEditor(up, 'employee').ok).toBe(false);
    expect(canReassignEditor({ ...up, editorInvoiceId: 'inv' }, 'manager').ok).toBe(false);
    expect(canReassignEditor({}, 'employee')).toMatchObject({ ok: true });
  });
});
