import { doc, updateDoc } from 'firebase/firestore';
import { auth, db } from '../firebase';
import { EditorInvoice } from '../types';

/** 董事可以按「付款完成」的單。released／payment_processing 是以前分兩步時留下的 */
export const awaitingPayment = (inv: Pick<EditorInvoice, 'status'>) =>
  inv.status === 'approved' || inv.status === 'released' || inv.status === 'payment_processing';

/**
 * 董事匯款後按「付款完成」（2026-12-15 起放行＋付款合併成一個按鈕：兩件事都是董事做，分開只會漏按）。
 *
 * 資料上仍是 approved → released → paid 兩步，所以 firestore.rules 不用改、各步時間也都留著。
 * 第二步失敗時單會停在 released，仍在董事的待付款清單裡，再按一次即可。
 */
export async function payInvoice(inv: EditorInvoice): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('尚未登入');
  const ref = doc(db, 'editorInvoices', inv.id!);
  if (inv.status === 'approved') await updateDoc(ref, { status: 'released', releasedAt: new Date().toISOString(), releasedByUid: uid });
  await updateDoc(ref, { status: 'paid', paidAt: new Date().toISOString(), paidByUid: uid });
}
