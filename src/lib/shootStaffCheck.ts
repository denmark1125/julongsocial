/**
 * 拍攝前藏鏡人先確認（2026-12-15 使用者）：藏鏡人確定會準時到，才可以發拍攝通知給客戶。
 *
 * - 拍攝前一個上班日 10:00 發卡片給該 IP 的藏鏡人：時間＋要帶的東西＋「確認出席」「改時間」
 *   （週一的拍攝＝上週五發，不在假日打擾同事，也來得及充電、印合約）
 * - 16:00 還沒按 → 再提醒一次，PM 一起收到。就這樣，不再追
 * - 沒確認 → 客戶通知不會發出去（見 server.ts runShootConfirm）
 * - 改時間＝LINE 內建的日期時間選單，選完要再按一次「確定改」
 *
 * 記錄在 shootBookings.staffConfirm，跟 clientConfirm 一樣用 slot 認場次：時間改了就重新確認。
 */
import { isTwWorkday } from './lineReviewNotify.js';
import { isShootUpcoming } from './shootSync.js';
import { hasStartTime, shootWhenLabel, slotCode, slotOf, startAt, taipeiAt, type ShootBookingLike } from './shootConfirm.js';

export const STAFF_SEND_TIME = '10:00';
export const STAFF_REMIND_TIME = '16:00';
const DAY_START = '09:00';
const DAY_END = '21:00';
const MIN_GAP_MS = 2 * 3600_000;

/** 出發前要帶、要準備的（使用者 12-15 列 9 項，其餘是補上的；每列最多 3 個、約 10 個字，卡片才不會斷行） */
export const SHOOT_CHECKLIST: { group: string; items: string[] }[] = [
  { group: '文件', items: ['腳本', '合約書', '發票'] },
  { group: '內容', items: ['數據簡報', '客戶需求'] },
  { group: '器材', items: ['DJI', '麥克風', '腳架'] },
  { group: '電力', items: ['電池有電', '行動電源'] },
  { group: '容量', items: ['記憶卡夠用', '備用卡'] },
  { group: '現場', items: ['道具', '補光燈'] },
  { group: '聯絡', items: ['地址停車', '現場窗口'] },
  { group: '出鏡', items: ['人員到齊', '服裝'] },
];

/** 離開現場前要看的：漏了就得重跑一趟。封面用的是影片第一個畫面，所以開頭要拍好 */
export const WRAP_CHECKLIST = ['收音正常', '開頭畫面', '腳本都拍完'];

export interface ShootStaffState {
  slot: string;
  /** 測試模式（只有管理者收到），切正式後作廢 */
  test?: boolean;
  askedAt?: string;
  remindedAt?: string;
  confirmedAt?: string;
  confirmedByName?: string;
}

type Booking = ShootBookingLike & { note?: string; staffConfirm?: ShootStaffState };

const dayNum = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 86400_000);
const dayOf = (n: number) => new Date(n * 86400_000).toISOString().slice(0, 10);
const taipei = (d: Date) => new Date(d.getTime() + 8 * 3600_000).toISOString();

export function staffStateFor(b: Booking): ShootStaffState {
  return b.staffConfirm?.slot === slotOf(b) ? b.staffConfirm : { slot: slotOf(b) };
}

/** 拍攝日之前最近的一個上班日 */
export function staffDay(b: Pick<Booking, 'scheduledDate'>): string {
  let n = dayNum(b.scheduledDate) - 1;
  while (!isTwWorkday(n)) n--;
  return dayOf(n);
}

export const staffDueAt = (b: Pick<Booking, 'scheduledDate'>) => taipeiAt(staffDay(b), STAFF_SEND_TIME);

/** 現在要不要發給藏鏡人：ask＝第一次、remind＝催一次 */
export function dueStaff(b: Booking, now: Date): 'ask' | 'remind' | null {
  const hhmm = taipei(now).slice(11, 16);
  if (!isShootUpcoming(b, taipei(now).slice(0, 10)) || startAt(b) <= now) return null;
  if (hhmm < DAY_START || hhmm >= DAY_END) return null;
  const s = staffStateFor(b);
  if (s.confirmedAt) return null;
  if (!s.askedAt) return now >= staffDueAt(b) ? 'ask' : null;
  if (s.remindedAt) return null;
  return now >= taipeiAt(staffDay(b), STAFF_REMIND_TIME) && now.getTime() - Date.parse(s.askedAt) >= MIN_GAP_MS ? 'remind' : null;
}

/** 要掃到多遠：過年連假前最後一個上班日，可能離拍攝日好幾天 */
export function staffDaysToScan(now: Date): string[] {
  const n = dayNum(taipei(now).slice(0, 10));
  return Array.from({ length: 14 }, (_, i) => dayOf(n + i));
}

/* ───────────── 按鈕 ───────────── */

export type StaffPostback =
  | { action: 'go' | 'pick'; bookingId: string; slot: string }
  | { action: 'set'; bookingId: string; slot: string; date: string; time: string };

const data = (action: string, b: Booking, extra = '') => `shootstaff=${action}&b=${b.id}&s=${slotCode(b)}${extra}`;

export function parseStaffPostback(raw: unknown): StaffPostback | null {
  const m = /^shootstaff=(go|pick|set)&b=([A-Za-z0-9_-]{1,64})&s=(\d{8}(?:\d{4})?)(?:&n=(\d{4})(\d{2})(\d{2})(\d{2})(\d{2}))?$/.exec(String(raw || ''));
  if (!m) return null;
  const base = { bookingId: m[2], slot: m[3] };
  if (m[1] !== 'set') return { action: m[1] as 'go' | 'pick', ...base };
  return m[4] ? { action: 'set', ...base, date: `${m[4]}-${m[5]}-${m[6]}`, time: `${m[7]}:${m[8]}` } : null;
}

/** LINE 選單回傳的 2026-12-17T15:00 → 日期、時間 */
export function parsePicked(v: unknown): { date: string; time: string } | null {
  const m = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}:\d{2})$/.exec(String(v || ''));
  return m ? { date: m[1], time: m[2] } : null;
}

export function pickButton(b: Booking, label: string, now: Date) {
  const min = taipei(now).slice(0, 16);
  const initial = `${b.scheduledDate}T${hasStartTime(b) ? b.startTime : '10:00'}`;
  return {
    type: 'button', style: 'secondary', height: 'sm',
    action: {
      type: 'datetimepicker', label, mode: 'datetime', data: data('pick', b),
      initial: initial < min ? min : initial, min,
    },
  };
}

/* ───────────── 卡片 ───────────── */

const GRAY = '#8A8A7A';
const DARK = '#1F1F1A';
const line = (label: string, value: string) => ({
  type: 'box', layout: 'baseline', spacing: 'md', margin: 'md', contents: [
    { type: 'text', text: label, size: 'sm', color: GRAY, flex: 0 },
    { type: 'text', text: value, size: 'md', color: DARK, wrap: true, flex: 1 },
  ],
});

export function buildStaffCheckMessage(opts: { booking: Booking; vendorName: string; kind: 'ask' | 'remind'; hasClientGroup: boolean; now: Date }) {
  const { booking: b, vendorName, kind, hasClientGroup, now } = opts;
  const title = `${vendorName}｜${kind === 'ask' ? '拍攝前確認' : '拍攝還沒確認'}`;
  const rows = [line('拍攝時間', shootWhenLabel(b))];
  if (b.note) rows.push(line('備註', b.note));
  if (b.location) rows.push(line('拍攝地點', b.location));
  if (b.crew) rows.push(line('拍攝人員', b.crew));
  // 時間是同事自己在 TimeTree 登記的，登記錯通知就會錯（12-16 使用者）。兩行固定斷句避免孤字
  const timeHint = { type: 'text', text: '若時間有問題，請至 TimeTree\n確認預約時間是否正確。', size: 'xs', color: GRAY, wrap: true, margin: 'sm' };
  const hint = !hasClientGroup ? '這個客戶還沒綁 LINE 群組，系統無法代為通知，需自行告知客戶。'
    : kind === 'ask' ? '確認後，系統才會把拍攝時間發給客戶。'
      : '目前尚未確認，客戶還不會收到拍攝通知。';
  return {
    type: 'flex',
    altText: `${title}：${shootWhenLabel(b)}`,
    contents: {
      type: 'bubble', size: 'mega',
      header: {
        type: 'box', layout: 'vertical', backgroundColor: kind === 'ask' ? '#5A5A40' : '#C77800', paddingAll: '18px',
        contents: [{ type: 'text', text: title, color: '#FFFFFF', weight: 'bold', size: 'md', wrap: true }],
      },
      body: {
        type: 'box', layout: 'vertical', paddingAll: '18px', paddingBottom: '8px', contents: [
          ...rows,
          timeHint,
          { type: 'separator', margin: 'lg' },
          { type: 'text', text: '出發前準備', size: 'sm', weight: 'bold', color: DARK, margin: 'lg' },
          ...SHOOT_CHECKLIST.map(g => line(g.group, g.items.map(i => `□ ${i}`).join('　'))),
          { type: 'text', text: '離開現場前', size: 'sm', weight: 'bold', color: DARK, margin: 'lg' },
          { type: 'text', text: WRAP_CHECKLIST.map(i => `□ ${i}`).join('　'), size: 'sm', color: DARK, wrap: true, margin: 'md' },
          { type: 'text', text: hint, size: 'xs', color: GRAY, wrap: true, margin: 'lg' },
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: [
          { type: 'button', style: 'primary', color: '#2F9E5B', height: 'sm', action: { type: 'postback', label: '都準備好，會準時到', data: data('go', b) } },
          pickButton(b, '改時間', now),
        ],
      },
    },
  };
}

/** 選完新時間先問一次，避免滑錯就改掉 */
export function buildMoveConfirmMessage(b: Booking, vendorName: string, to: { date: string; time: string }, now: Date) {
  const next = { scheduledDate: to.date, startTime: to.time };
  const text = `${vendorName} 拍攝改成 ${shootWhenLabel(next)}？`;
  return {
    type: 'flex', altText: text,
    contents: {
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', paddingAll: '18px', contents: [
          { type: 'text', text: `${vendorName}｜確定改時間？`, weight: 'bold', size: 'md', color: DARK, wrap: true },
          line('原本', shootWhenLabel(b)),
          line('改成', shootWhenLabel(next)),
          { type: 'text', text: '請先跟客戶說好新時間，再按確定。', size: 'xs', color: GRAY, wrap: true, margin: 'lg' },
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: [
          { type: 'button', style: 'primary', color: '#2F9E5B', height: 'sm',
            action: { type: 'postback', label: '確定改', data: data('set', b, `&n=${slotCode(next)}`) } },
          pickButton(b, '重新選', now),
        ],
      },
    },
  };
}

/** 改好之後的回覆：附「再改一次」。舊卡片改完就失效，沒有這顆，改錯了就改不回來 */
export function buildMovedMessage(b: Booking, vendorName: string, note: string, now: Date) {
  const text = `${vendorName} 已改成 ${shootWhenLabel(b)}`;
  return {
    type: 'flex', altText: text,
    contents: {
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', paddingAll: '18px', contents: [
          { type: 'text', text, weight: 'bold', size: 'md', color: DARK, wrap: true },
          { type: 'text', text: note, size: 'sm', color: GRAY, wrap: true, margin: 'md' },
        ],
      },
      footer: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: [pickButton(b, '改錯了，再改一次', now)] },
    },
  };
}

/**
 * 改時間要寫進預約的欄位。
 * timeOverride：TimeTree 那邊還是舊時間，同步重送時不能蓋回來（見 shootSync.planShootSync）。
 * 新時間的確認期限已經到了＝他現在選的就算確認；還早的話到時候會再問一次（要重新檢查器材）。
 */
export function moveUpdate(
  b: Booking & { timetreeUuid?: string; timeOverride?: { from: string } | null; changeLog?: { at: string; by: string; note: string }[] },
  to: { date: string; time: string }, byName: string, now: Date,
) {
  const next = { scheduledDate: to.date, startTime: to.time };
  const from = b.timeOverride?.from || slotOf(b);
  const at = now.toISOString();
  const staffConfirm: ShootStaffState = { slot: slotOf(next), ...(now >= staffDueAt(next) ? { confirmedAt: at, confirmedByName: byName } : {}) };
  return {
    ...next, status: 'booked' as const, staffConfirm,
    changeLog: [...(b.changeLog || []), { at, by: byName, note: `LINE 改期 ${shootWhenLabel(b)} → ${shootWhenLabel(next)}` }],
    ...(b.timetreeUuid ? { timeOverride: from === slotOf(next) ? null : { from } } : {}), // 改回 TimeTree 的時間＝兩邊一致，不用再保護
  };
}
