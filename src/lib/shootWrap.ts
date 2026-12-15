/**
 * 拍攝收工回報（2026-12-15 使用者）：確認今天有沒有拍、拍了幾支，順便提醒上傳毛片。
 *
 * - 開拍後 5 小時的整點發給藏鏡人（TimeTree 沒有結束時間，抓大約收工後 2 小時）；整天的 18:00；
 *   超過 21:00 就改下一個上班日 10:00
 * - 支數或毛片還缺 → 下一個上班日 10:00 再提醒一次，之後不追
 * - 支數不強制：沒填不擋任何功能、不進任何計算。卡片上不寫「可不填」（使用者：希望他們填）
 * - 已經填了、毛片也傳了 → 不發
 */
import { isTwWorkday } from './lineReviewNotify.js';
import { hasStartTime, shootWhenLabel, slotCode, slotOf, startAt, taipeiAt, type ShootBookingLike } from './shootConfirm.js';
import { pickButton } from './shootStaffCheck.js';

export const WRAP_HOURS = 5;
export const WRAP_MAX = 10;
const ALL_DAY_TIME = '18:00';
const DAY_END = '21:00';
const MORNING = '10:00';
/** 到期超過一天還沒發過就不補發：剛上線、剛切正式時不會把舊的拍攝全部翻出來問 */
const STALE_MS = 24 * 3600_000;

export interface ShootWrapState {
  slot: string;
  test?: boolean;
  askedAt?: string;
  remindedAt?: string;
  countedAt?: string;
  countedByName?: string;
}

export type WrapBooking = ShootBookingLike & { deliveredCount?: number; wrapUp?: ShootWrapState };

const dayNum = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 86400_000);
const dayOf = (n: number) => new Date(n * 86400_000).toISOString().slice(0, 10);
const taipei = (d: Date) => new Date(d.getTime() + 8 * 3600_000).toISOString();

const nextWorkMorning = (day: string) => {
  let n = dayNum(day) + 1;
  while (!isTwWorkday(n)) n++;
  return taipeiAt(dayOf(n), MORNING);
};

export function wrapStateFor(b: WrapBooking): ShootWrapState {
  return b.wrapUp?.slot === slotOf(b) ? b.wrapUp : { slot: slotOf(b) };
}

export function dropTestWrap<T extends WrapBooking>(b: T, live: boolean): T {
  return live && b.wrapUp?.test ? { ...b, wrapUp: undefined } : b;
}

export function wrapDueAt(b: WrapBooking): Date {
  const t = hasStartTime(b) ? new Date(startAt(b).getTime() + WRAP_HOURS * 3600_000) : taipeiAt(b.scheduledDate, ALL_DAY_TIME);
  return t >= taipeiAt(b.scheduledDate, DAY_END) ? nextWorkMorning(b.scheduledDate) : t;
}

/** 填過支數了嗎（系統裡按「已拍完」填的也算） */
export const isCounted = (b: WrapBooking) => b.status === 'completed' && b.deliveredCount != null && taipeiDayOf(b) !== 'early';
// 還沒到拍攝日就被標完成的是舊邏輯誤標（又生 12/19），那個支數不是這場拍的
const taipeiDayOf = (b: WrapBooking & { resolvedAt?: string }) =>
  b.resolvedAt && taipei(new Date(b.resolvedAt)).slice(0, 10) < b.scheduledDate ? 'early' : 'ok';

/** 到時間了沒；毛片傳了沒由呼叫端另外看（要讀資料庫，到時間才讀） */
export function dueWrap(b: WrapBooking, now: Date): 'ask' | 'remind' | null {
  if (b.status !== 'booked' && b.status !== 'completed') return null;
  const hhmm = taipei(now).slice(11, 16);
  if (hhmm < '09:00' || hhmm > DAY_END) return null;
  const s = wrapStateFor(b);
  if (!s.askedAt) {
    const late = now.getTime() - wrapDueAt(b).getTime();
    return late >= 0 && late < STALE_MS ? 'ask' : null;
  }
  if (s.remindedAt) return null;
  return now >= nextWorkMorning(taipei(new Date(s.askedAt)).slice(0, 10)) ? 'remind' : null;
}

/** 往回看幾天：過年連假後的第一個上班日也要掃得到 */
export function wrapDaysToScan(now: Date): string[] {
  const n = dayNum(taipei(now).slice(0, 10));
  return Array.from({ length: 14 }, (_, i) => dayOf(n - i));
}

/** 這場拍完之後上傳了幾支毛片（拍攝日標得更早的是補傳舊片，不算） */
export function uploadedSince(b: Pick<WrapBooking, 'vendorId' | 'scheduledDate'>, assets: { vendorId?: string; createdAt?: string; filmingDate?: string; voidedAt?: string }[]): number {
  const from = taipeiAt(b.scheduledDate, '00:00').getTime();
  return assets.filter(a => a.vendorId === b.vendorId && !a.voidedAt && Date.parse(a.createdAt || '') >= from
    && (!a.filmingDate || a.filmingDate.slice(0, 10) >= b.scheduledDate)).length;
}

/* ───────────── 按鈕 ───────────── */

export type WrapPostback = { bookingId: string; slot: string } & ({ action: 'n'; count: number } | { action: 'none' | 'cancel' });

const data = (action: string, b: WrapBooking) => `shootwrap=${action}&b=${b.id}&s=${slotCode(b)}`;

export function parseWrapPostback(raw: unknown): WrapPostback | null {
  const m = /^shootwrap=(n|none|cancel)&b=([A-Za-z0-9_-]{1,64})&s=(\d{8}(?:\d{4})?)(?:&c=(\d{1,2}))?$/.exec(String(raw || ''));
  if (!m) return null;
  const base = { bookingId: m[2], slot: m[3] };
  if (m[1] !== 'n') return { action: m[1] as 'none' | 'cancel', ...base };
  const count = Number(m[4]);
  return count >= 1 && count <= WRAP_MAX ? { action: 'n', count, ...base } : null;
}

const GRAY = '#8A8A7A';
const DARK = '#1F1F1A';
const GREEN = '#2F9E5B';

const numberRow = (b: WrapBooking, from: number) => ({
  type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm',
  contents: Array.from({ length: 5 }, (_, i) => from + i).map(n => ({
    type: 'box', layout: 'vertical', backgroundColor: '#EEF0E6', cornerRadius: '8px', paddingAll: '10px', flex: 1,
    action: { type: 'postback', label: `${n} 支`, data: `${data('n', b)}&c=${n}` },
    contents: [{ type: 'text', text: String(n), align: 'center', weight: 'bold', size: 'md', color: DARK }],
  })),
});

export function buildWrapMessage(opts: { booking: WrapBooking; vendorName: string; kind: 'ask' | 'remind'; uploaded: number; uploadUrl: string; now: Date }) {
  const { booking: b, vendorName, kind, uploaded, uploadUrl, now } = opts;
  const sameDay = taipei(now).slice(0, 10) === b.scheduledDate; // 太晚收工的隔天才問，不能寫「今天」
  const counted = isCounted(b);
  const title = `${vendorName}｜${counted ? '記得上傳毛片' : sameDay ? '今天拍了幾支？' : '這次拍了幾支？'}`;
  const t = (text: string, extra: object = {}) => ({ type: 'text', text, size: 'sm', color: DARK, wrap: true, ...extra });
  return {
    type: 'flex', altText: title,
    contents: {
      type: 'bubble', size: 'mega',
      header: {
        type: 'box', layout: 'vertical', backgroundColor: kind === 'ask' ? '#5A5A40' : '#C77800', paddingAll: '18px',
        contents: [{ type: 'text', text: title, color: '#FFFFFF', weight: 'bold', size: 'md', wrap: true }],
      },
      body: {
        type: 'box', layout: 'vertical', paddingAll: '18px', paddingBottom: '8px', contents: [
          t(`拍攝時間　${shootWhenLabel(b)}`, { color: GRAY }),
          ...(counted ? [t(`已回報拍了 ${b.deliveredCount} 支`, { margin: 'lg', weight: 'bold' })]
            : [t(kind === 'ask' ? '辛苦了！點數字回報支數' : '點數字回報支數', { margin: 'lg', weight: 'bold' }), numberRow(b, 1), numberRow(b, 6)]),
          t(uploaded ? `毛片：系統已收到 ${uploaded} 支` : `毛片：還沒上傳，記得${sameDay ? '今晚' : '今天'}傳完`,
            { margin: 'lg', color: uploaded ? GREEN : '#B4540A', weight: 'bold' }),
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: [
          { type: 'button', style: 'primary', color: GREEN, height: 'sm', action: { type: 'uri', label: uploaded ? '查看／補傳毛片' : '上傳毛片', uri: uploadUrl } },
          ...(counted ? [] : [{ type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: '這次沒拍成', data: data('none', b) } }]),
        ],
      },
    },
  };
}

/** 沒拍成：改天還是先取消 */
export function buildNotShotMessage(b: WrapBooking, vendorName: string, now: Date) {
  const text = `${vendorName} ${shootWhenLabel(b)} 沒拍成`;
  return {
    type: 'flex', altText: text,
    contents: {
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', paddingAll: '18px', contents: [
          { type: 'text', text, weight: 'bold', size: 'md', color: DARK, wrap: true },
          { type: 'text', text: '改到哪一天？還沒約好就先取消。', size: 'sm', color: GRAY, wrap: true, margin: 'md' },
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: [
          { ...pickButton(b, '選新的時間', now), style: 'primary', color: GREEN },
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: '還沒約好，先取消', data: data('cancel', b) } },
        ],
      },
    },
  };
}
