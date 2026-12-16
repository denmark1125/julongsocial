import type { BillingContract, BillingRecord } from '../types';

/**
 * 每月帳單：一份合約一個月只會有一筆。
 *
 * 2026-12-16 修：原本「有沒有建過」是拿畫面上的帳單清單比對，但剛打開帳務頁時清單還沒載完＝空的，
 * 就每開一次多建一批（3 份合約累積到 308 筆）。兩道防線：
 *   1. 清單沒載完不建（呼叫端看 isLiveCollectionLoaded）
 *   2. 帳單編號固定由「合約＋月份」組成，兩個人同時開也只會落在同一筆
 */
export const billingRecordId = (contractId: string, month: string) => `${contractId}_${month}`;

/** 該月的應收日；遇到沒有 29–31 號的月份取月底 */
export function dueDateOf(month: string, billingDay: number): string {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(Math.min(billingDay, last)).padStart(2, '0')}`;
}

/** 合約在該月要不要出帳：開始的那個月算，之後每個月 1 號還在合約期內的算 */
export function isBillableMonth(c: Pick<BillingContract, 'status' | 'startDate' | 'endDate'>, month: string): boolean {
  if (c.status !== 'active') return false;
  const startMonth = c.startDate.slice(0, 7);
  if (month < startMonth) return false;
  return month === startMonth || !c.endDate || `${month}-01` <= c.endDate.slice(0, 10);
}

/** 這個月還沒有帳單、應該要建的 */
export function missingBills(contracts: BillingContract[], records: BillingRecord[], month: string, now: string): (Omit<BillingRecord, 'id'> & { id: string })[] {
  const have = new Set(records.filter(r => r.billingMonth === month).map(r => r.contractId));
  return contracts
    .filter(c => c.id && !have.has(c.id) && isBillableMonth(c, month))
    .map(c => ({
      id: billingRecordId(c.id!, month),
      vendorId: c.vendorId,
      contractId: c.id!,
      billingMonth: month,
      dueDate: dueDateOf(month, c.billingDay),
      amount: c.totalAmount,
      status: 'pending' as const,
      createdAt: now,
    }));
}

/**
 * 同一份合約同一個月只留一筆：已收款的優先，再來是有人改過的，最後是最早建的。
 * 多筆都收過款、或金額／應收日不一樣的，列進 conflicts 讓人判斷，不自動挑。
 */
export function findDuplicateBills(records: BillingRecord[]): { extra: BillingRecord[]; conflicts: BillingRecord[][] } {
  const groups = new Map<string, BillingRecord[]>();
  for (const r of records) {
    const k = billingRecordId(r.contractId, r.billingMonth);
    groups.set(k, [...(groups.get(k) || []), r]);
  }
  const extra: BillingRecord[] = [];
  const conflicts: BillingRecord[][] = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const differs = new Set(g.map(r => `${r.amount}|${r.dueDate}`)).size > 1;
    if (differs || g.filter(r => r.status === 'paid').length > 1) { conflicts.push(g); continue; }
    const score = (r: BillingRecord) => (r.status === 'paid' ? 2 : 0) + ((r as { updatedAt?: string }).updatedAt || r.notes ? 1 : 0);
    const sorted = [...g].sort((a, b) => score(b) - score(a) || a.createdAt.localeCompare(b.createdAt));
    extra.push(...sorted.slice(1));
  }
  return { extra, conflicts };
}
