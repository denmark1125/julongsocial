import {
  firstDueAt, isQuietHour, shootWhenLabel, slotCode, slotOf, startAt, taipeiAt, type ShootBookingLike,
} from './shootConfirm.js';
import { isShootUpcoming } from './shootSync.js';

/**
 * 新拍攝預約（2026-12-16 使用者）：TimeTree 約好 → 先請 PM 核對時間 → PM 按了才通知客戶。
 *
 * - 怕的是同事在 TimeTree 登記錯，所以沒有人按就絕對不發給客戶
 * - TimeTree 改了日期或時間 → slot 對不上 → 重新請 PM 核對；客戶收過舊時間的，新的那張寫「異動」
 * - 已經過了拍攝前一天 12:00 才約的不走這段：藏鏡人確認那段馬上就會通知客戶，不然客戶會連收兩則
 * - 只管上線後新約的，舊的預約不會突然一口氣跳通知
 */
export const BOOKING_LAUNCH = '2026-12-16T02:00:00.000Z';

export interface BookingCheckState {
  slot: string;
  askedAt?: string;
  confirmedAt?: string;
  confirmedByName?: string;
  clientSentAt?: string;
  /** 客戶真的收到過的是哪個時間（正式發出才記） */
  clientSlot?: string;
  /** PM 那張是測試模式發的 */
  test?: boolean;
  /** 客戶那張是測試模式發的（客戶沒收到） */
  clientTest?: boolean;
}

export type BookingLike = ShootBookingLike & { title?: string; note?: string; createdAt?: string; timetreeUuid?: string; timeOverride?: { from: string } | null; bookingCheck?: BookingCheckState };

/** 這一場目前的狀態；時間改過就從頭來，只留「客戶收過哪個時間」 */
export function bookingStateFor(b: BookingLike): BookingCheckState {
  const s = b.bookingCheck;
  if (!s) return { slot: slotOf(b) };
  if (s.slot === slotOf(b)) return s;
  return { slot: slotOf(b), ...(s.clientSlot ? { clientSlot: s.clientSlot } : {}) };
}

/**
 * 客戶手上的是別的時間 → 這次要寫「異動」。預約通知、前一天通知都算收過。
 * 改了又改回客戶已經知道的時間＝沒有異動。
 */
export function clientHasOtherTime(b: BookingLike): boolean {
  const slot = slotOf(b);
  const c = b.clientConfirm;
  const day = c?.firstSentAt && !c.test ? c.slot : undefined;
  const known = [b.bookingCheck?.clientSlot, day].filter(Boolean);
  return known.length > 0 && !known.includes(slot);
}

/** PM 那張切正式後，測試時的紀錄不算 */
export function dropTestBooking(b: BookingLike, live: boolean): BookingLike {
  return live && b.bookingCheck?.test ? { ...b, bookingCheck: undefined } : b;
}

const today = (now: Date) => new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
const open = (b: BookingLike, now: Date) => isShootUpcoming(b, today(now)) && now < firstDueAt(b) && now < startAt(b);

/** 現在要不要請 PM 核對 */
export function shouldAskPm(b: BookingLike, now: Date): boolean {
  if (!b.timetreeUuid || !open(b, now) || isQuietHour(now)) return false;
  if (!b.bookingCheck && !(String(b.createdAt || '') >= BOOKING_LAUNCH)) return false;
  const s = bookingStateFor(b);
  return !s.askedAt && s.clientSlot !== s.slot; // 改回客戶已經知道的時間就不用再問
}

/** PM 按過了、客戶還沒收到（晚上按的、或上次沒發成功） */
export function shouldSendBooking(b: BookingLike, now: Date, clientLive: boolean): boolean {
  const s = bookingStateFor(b);
  if (!s.confirmedAt || !open(b, now) || isQuietHour(now)) return false;
  if (clientLive && s.test) return false; // 測試時按的，不能真的發給客戶
  return !s.clientSentAt || Boolean(s.clientTest && clientLive);
}

/** 晚上按的什麼時候會發；來不及回 null（會改走拍攝前一天那則） */
export function nextBookingSend(b: BookingLike, now: Date): Date | null {
  const t = taipeiAt(today(now), '08:00');
  const at = t > now ? t : new Date(t.getTime() + 86400_000);
  return at < firstDueAt(b) ? at : null;
}

export const bookingPostback = (b: BookingLike) => `shootbook=ok&b=${b.id}&s=${slotCode(b)}`;
export function parseBookingPostback(raw: unknown): { bookingId: string; slot: string } | null {
  const m = /^shootbook=ok&b=([A-Za-z0-9_-]{1,64})&s=(\d{8}(?:\d{4})?)$/.exec(String(raw || ''));
  return m ? { bookingId: m[1], slot: m[2] } : null;
}

/* ───────────── 卡片 ───────────── */

const GRAY = '#8A8A7A';
const DARK = '#1F1F1A';
const row = (label: string, value: string) => ({
  type: 'box', layout: 'baseline', spacing: 'md', margin: 'md', contents: [
    { type: 'text', text: label, size: 'sm', color: GRAY, flex: 0 },
    { type: 'text', text: value, size: 'md', color: DARK, wrap: true, flex: 1 },
  ],
});
const say = (text: string, over = {}) => ({ type: 'text', text, size: 'sm', color: DARK, wrap: true, ...over });
const small = (text: string) => say(text, { size: 'xs', color: GRAY, margin: 'lg' });

function card(title: string, when: string, body: any[], button?: any) {
  return {
    type: 'flex', altText: `${title}：${when}`,
    contents: {
      type: 'bubble', size: 'mega',
      header: { type: 'box', layout: 'vertical', backgroundColor: '#5A5A40', paddingAll: '18px',
        contents: [{ type: 'text', text: title, color: '#FFFFFF', weight: 'bold', size: 'md', wrap: true }] },
      body: { type: 'box', layout: 'vertical', paddingAll: '18px', ...(button ? { paddingBottom: '8px' } : {}), contents: body },
      ...(button ? { footer: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: [button] } } : {}),
    },
  };
}

export function buildPmCheckMessage(b: BookingLike, vendorName: string, hasClientGroup: boolean) {
  const when = shootWhenLabel(b);
  const changed = clientHasOtherTime(b);
  return card(`${vendorName}｜${changed ? '拍攝時間有異動' : '新的拍攝預約'}`, when, [
    say(b.timeOverride ? '藏鏡人在 LINE 改了時間，請核對：' : '請核對 TimeTree 登記的時間：'),
    row('拍攝時間', when),
    ...(b.title ? [row('行程名稱', b.title)] : []),
    small(`${hasClientGroup ? '按下後，系統才會通知客戶。' : '這個客戶還沒綁 LINE 群組，\n需自行告知客戶。'}\n時間有誤請至 TimeTree 修改，\n改好會重新發一張給你核對。`),
  ], { type: 'button', style: 'primary', color: '#2F9E5B', height: 'sm',
    action: { type: 'postback', label: hasClientGroup ? '時間正確，通知客戶' : '時間正確', data: bookingPostback(b) } });
}

/** 給客戶：只告知，不用按（前一天那則才請客戶確認） */
export function buildBookingNotice(b: BookingLike, vendorName: string, changed: boolean) {
  const when = shootWhenLabel(b);
  return card(`${vendorName}｜${changed ? '拍攝時間異動' : '拍攝預約通知'}`, when, [
    say(changed ? '您好，拍攝時間更新如下：' : '您好，本次拍攝時間如下：'),
    row('拍攝時間', when),
    ...(b.location ? [row('拍攝地點', b.location)] : []),
    small('如需調整請於群組告知，謝謝您。'),
  ]);
}
