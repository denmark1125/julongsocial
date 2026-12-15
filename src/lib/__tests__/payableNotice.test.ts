import { describe, expect, it } from 'vitest';
import { payableMessage, shouldRemindPayable, type PayableInvoice } from '../notify/payableNotice';
import { textToFlex } from '../notify/flexCard';

const inv = (o: Partial<PayableInvoice> = {}): PayableInvoice => ({
  status: 'approved', editorName: '甲', billingMonth: '2026-11', itemCount: 2, totalAmount: 1500,
  approvedAt: '2026-12-07T03:26:00.000Z', ...o,
});
// 台灣早上 09:30
const at = (day: string) => new Date(`${day}T01:30:00.000Z`);

describe('剪輯費等董事付款', () => {
  it('滿 3、6、9 個上班日才提醒，中間與週末不吵（12/7 週一送審）', () => {
    const days = ['08', '09', '10', '11', '14', '15', '16', '17', '18', '19', '20', '21'].filter(d => shouldRemindPayable([inv()], at(`2026-12-${d}`)));
    expect(days).toEqual(['10', '15', '18']);
  });

  it('付款或作廢之後不再提醒', () => {
    expect(shouldRemindPayable([inv({ status: 'paid' }), inv({ status: 'void' })], at('2026-12-10'))).toBe(false);
  });

  it('多張單用等最久的那張算，後來送審的不會另外多跳一天', () => {
    const list = [inv({ approvedAt: '2026-12-08T03:00:00.000Z' }), inv()];
    expect(shouldRemindPayable(list, at('2026-12-10'))).toBe(true);
    expect(shouldRemindPayable(list, at('2026-12-11'))).toBe(false);
  });

  it('合併成一則：只算等付款的單，金額加總', () => {
    const msg = payableMessage([inv(), inv({ editorName: '乙', totalAmount: 45450 }), inv({ status: 'submitted', totalAmount: 999 })], 'reminder', at('2026-12-15'), 'https://x.test')!;
    expect(msg.split('\n')[0]).toBe('⏰ 剪輯費還沒付款：2 張，合計 $46,950');
    expect(msg).toContain('主管 8 天前已送審');
    expect(msg).not.toContain('999');
    expect(JSON.stringify(textToFlex(msg))).toContain('https://x.test/?tab=chairmanBilling');
  });

  it('以前已放行、卻漏按付款完成的單也會提醒', () => {
    expect(shouldRemindPayable([inv({ status: 'released' })], at('2026-12-10'))).toBe(true);
  });

  it('沒有等付款的單就不發', () => {
    expect(payableMessage([inv({ status: 'paid' })], 'new', at('2026-12-15'), 'https://x.test')).toBeNull();
  });
});
