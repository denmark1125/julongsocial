import { describe, expect, it } from 'vitest';
import type { BillingContract, BillingRecord } from '../../types';
import { dueDateOf, findDuplicateBills, isBillableMonth, missingBills } from '../billingRecords';

const c = (o: Partial<BillingContract> = {}): BillingContract => ({
  id: 'c1', vendorId: 'v1', services: [], billingDay: 25, totalAmount: 100, status: 'active',
  startDate: '2026-03-24', endDate: '2027-03-24', createdAt: '', updatedAt: '', ...o,
});
const r = (id: string, o: Partial<BillingRecord> = {}): BillingRecord => ({
  id, vendorId: 'v1', contractId: 'c1', billingMonth: '2026-12', dueDate: '2026-12-25', amount: 100, status: 'pending', createdAt: id, ...o,
});

describe('每月帳單', () => {
  it('同一份合約同月重複算，編號永遠一樣；已有就不再建', () => {
    const a = missingBills([c()], [], '2026-12', 'n1');
    const b = missingBills([c()], [], '2026-12', 'n2');
    expect(a[0].id).toBe('c1_2026-12');
    expect(b[0].id).toBe(a[0].id);
    expect(missingBills([c()], [r('舊的亂數編號')], '2026-12', 'n')).toEqual([]);
  });
  it('開始月算、到期月算、之前之後不算、已終止不算', () => {
    expect(isBillableMonth(c(), '2026-02')).toBe(false);
    expect(isBillableMonth(c(), '2026-03')).toBe(true);
    expect(isBillableMonth(c(), '2027-03')).toBe(true);
    expect(isBillableMonth(c(), '2027-04')).toBe(false);
    expect(isBillableMonth(c({ endDate: '' }), '2030-01')).toBe(true);
    expect(isBillableMonth(c({ status: 'ended' }), '2026-12')).toBe(false);
  });
  it('31 號出帳遇到小月取月底', () => {
    expect(dueDateOf('2027-02', 31)).toBe('2027-02-28');
    expect(dueDateOf('2026-12', 5)).toBe('2026-12-05');
  });
  it('重複的留已收款那筆；都沒收留最早的；金額不同交給人判斷', () => {
    expect(findDuplicateBills([r('1'), r('2', { status: 'paid' }), r('3')]).extra.map(x => x.id)).toEqual(['1', '3']);
    expect(findDuplicateBills([r('2'), r('1')]).extra.map(x => x.id)).toEqual(['2']);
    const d = findDuplicateBills([r('1'), r('2', { amount: 90 })]);
    expect(d.extra).toEqual([]); expect(d.conflicts).toHaveLength(1);
  });
});
