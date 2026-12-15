import { auth } from '../firebase';

/**
 * 主管送審後請伺服器通知董事。失敗不影響送審（狀態已經寫好，三個上班日後也還會提醒）。
 * 回傳 true＝真的發到董事；測試模式、董事沒綁 LINE、發送失敗都是 false。
 */
export async function notifyPayableApproved(invoiceId: string): Promise<boolean> {
  try {
    const idToken = await auth.currentUser?.getIdToken();
    if (!idToken) return false;
    const res = await fetch('/api/notify/payable-approved', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, invoiceId }),
    });
    return res.ok && Boolean((await res.json()).reachedChairman);
  } catch (e) {
    console.warn('通知董事失敗（送審本身已完成）', e);
    return false;
  }
}
