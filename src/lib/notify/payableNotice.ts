import type { EditorInvoice } from '../../types';
import { isTwWorkday, twDayDiff, twWorkdaysSince } from '../lineReviewNotify.js';

/**
 * 剪輯費等董事付款的通知（2026-12-15）：董事不知道主管何時送審，11 月那張主管 12/7 送審後沒人知道要付款。
 *
 * - 主管按「請款單送審」→ 馬上發一則，內容是「目前所有」等付款的單，不是只有這一張
 * - 之後滿 3、6、9…個上班日還沒付款 → 早上 09:30 再提醒一則；按了付款完成就自動停
 * - 不管幾張單都合併成一則，用等最久的那張算天數，避免每張單各自跳通知
 */
export const PAYABLE_REMIND_EVERY_WORKDAYS = 3;

export type PayableInvoice = Pick<EditorInvoice, 'status' | 'editorName' | 'billingMonth' | 'itemCount' | 'totalAmount' | 'approvedAt'>;

/** 等董事付款的單，等最久的排前面 */
export function waitingPayment<T extends PayableInvoice>(invoices: T[]): T[] {
  return invoices
    .filter(i => (i.status === 'approved' || i.status === 'released' || i.status === 'payment_processing') && i.approvedAt)
    .sort((a, b) => a.approvedAt!.localeCompare(b.approvedAt!));
}

/** 今天早上要不要提醒；週末、國定假日一律不發 */
export function shouldRemindPayable(invoices: PayableInvoice[], now: Date): boolean {
  const oldest = waitingPayment(invoices)[0];
  if (!oldest || !isTwWorkday(Math.floor((now.getTime() + 8 * 3600_000) / 86400_000))) return false;
  const days = twWorkdaysSince(oldest.approvedAt!, now);
  return days > 0 && days % PAYABLE_REMIND_EVERY_WORKDAYS === 0;
}

const money = (n: number) => `$${n.toLocaleString('en-US')}`;

/** 通知文字（textToFlex 的格式）；沒有等付款的單回 null */
export function payableMessage(invoices: PayableInvoice[], kind: 'new' | 'reminder', now: Date, baseUrl: string): string | null {
  const list = waitingPayment(invoices);
  if (!list.length) return null;
  const total = money(list.reduce((n, i) => n + i.totalAmount, 0));
  const title = kind === 'new'
    ? `📋 剪輯費等您付款：${list.length} 張，合計 ${total}`
    : `⏰ 剪輯費還沒付款：${list.length} 張，合計 ${total}`;
  const rows = list.map(i => {
    const days = twDayDiff(i.approvedAt!, now);
    return `・${i.editorName}　${Number(i.billingMonth.slice(5, 7))} 月｜${i.itemCount} 支・${money(i.totalAmount)}｜${days > 0 ? `主管 ${days} 天前已送審` : '主管今天已送審'}`;
  });
  // openExternalBrowser＝LINE 用手機原本的瀏覽器開，登入狀態才會留著
  return [title, ...rows, `詳情：${baseUrl}/?tab=chairmanBilling&openExternalBrowser=1`].join('\n');
}
