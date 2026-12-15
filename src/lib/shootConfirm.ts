/**
 * 拍攝時間確認（2026-12-08，「不用 PM 也能跑」第一項）。
 *
 * 使用者定的規則：
 * - 拍攝前一天 12:00 發卡片到該 IP 的客戶群組，請業主按「OK」。
 * - 業主沒按 → 出發前再問一次（開拍前 3 小時；太早的話改成前一晚 20:00）。就這樣，不再追。
 * - 藏鏡人先確認會準時到，才會發給業主（12-15，見 shootStaffCheck.ts）。
 * - 卡片只有「確認」一顆按鈕，不提供改時間（12-08 使用者）。業主按確認 → 通知該 IP 的藏鏡人。
 *
 * 觸發：審片 Worker 每個整點叫 /api/cron/publish-audit?mode=refresh，ERP 順便跑這支（不另開排程、不多花錢）。
 * 所以時間精度是「整點」：12:00 那一輪發第一次，之後每個整點看第二次到了沒。
 *
 * 記錄在 shootBookings.clientConfirm。TimeTree 改了日期或時間 → slot 對不上 → 視同新的一場，重新確認。
 */

import { isShootUpcoming } from './shootSync.js';

export const FIRST_SEND_TIME = '12:00'; // 前一天幾點發第一次
export const SECOND_HOURS_BEFORE = 3; // 開拍前幾小時再問一次
export const QUIET_START = '21:00'; // 這段時間不發到客戶群組
export const QUIET_END = '08:00';
export const EARLY_FALLBACK_TIME = '20:00'; // 第二次落在清晨 → 改前一晚這個時間
export const ALL_DAY_SECOND_TIME = '08:00'; // 整天的行程（沒有開始時間）當天這個時間再問
const MIN_GAP_MS = 2 * 3600_000; // 兩次之間至少隔 2 小時（臨時才約的不會連發兩張）
const TOO_LATE_MS = 30 * 60_000; // 離開拍不到 30 分鐘就不發了

export interface ShootConfirmState {
  slot: string;
  firstSentAt?: string;
  secondSentAt?: string;
  confirmedAt?: string;
  confirmedByName?: string;
  /** 測試模式發的（只有管理者收到）：不能當成業主收過，切正式後要重新發 */
  test?: boolean;
}

export interface ShootBookingLike {
  id: string;
  vendorId: string;
  scheduledDate: string; // YYYY-MM-DD
  startTime?: string; // HH:mm
  status: string;
  location?: string;
  crew?: string;
  expectedCount?: number;
  clientConfirm?: ShootConfirmState;
  staffConfirm?: import('./shootStaffCheck').ShootStaffState;
}

export type ReminderRound = 'first' | 'second';

const pad = (n: number) => String(n).padStart(2, '0');
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

/** 台北時間的某天某時 → Date */
export function taipeiAt(day: string, hhmm: string): Date {
  return new Date(`${day}T${hhmm}:00+08:00`);
}

function taipeiParts(d: Date): { day: string; hhmm: string } {
  const t = new Date(d.getTime() + 8 * 3600_000).toISOString();
  return { day: t.slice(0, 10), hhmm: t.slice(11, 16) };
}

function shiftDay(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

export const hasStartTime = (b: Pick<ShootBookingLike, 'startTime'>) => /^\d{2}:\d{2}$/.test(String(b.startTime || ''));

/** 這一場的時間標記：日期或時間一改就不同 */
export function slotOf(b: Pick<ShootBookingLike, 'scheduledDate' | 'startTime'>): string {
  return `${b.scheduledDate} ${hasStartTime(b) ? b.startTime : '整天'}`;
}

/** 放進 LINE 按鈕的短版 slot（只能放英數字）：202612091400／20261209 */
export function slotCode(b: Pick<ShootBookingLike, 'scheduledDate' | 'startTime'>): string {
  return `${b.scheduledDate.replace(/-/g, '')}${hasStartTime(b) ? String(b.startTime).replace(':', '') : ''}`;
}

/** 目前這一場的確認狀態（slot 換了＝舊紀錄作廢） */
export function stateFor(b: ShootBookingLike): ShootConfirmState {
  const s = b.clientConfirm;
  return s && s.slot === slotOf(b) ? s : { slot: slotOf(b) };
}

/** 切成正式後，測試模式留下的紀錄一律不算，業主才收得到真的那一次 */
export function dropTestState<T extends ShootBookingLike>(b: T, live: boolean): T {
  if (!live) return b;
  return {
    ...b,
    ...(b.clientConfirm?.test ? { clientConfirm: undefined } : {}),
    ...(b.staffConfirm?.test ? { staffConfirm: undefined } : {}),
  };
}

/** 開拍時間（整天的當 09:00 算） */
export function startAt(b: ShootBookingLike): Date {
  return taipeiAt(b.scheduledDate, hasStartTime(b) ? String(b.startTime) : '09:00');
}

export function firstDueAt(b: ShootBookingLike): Date {
  return taipeiAt(shiftDay(b.scheduledDate, -1), FIRST_SEND_TIME);
}

/** 第二次：開拍前 3 小時；落在清晨（早於 08:00）就改前一晚 20:00；整天的當天 08:00 */
export function secondDueAt(b: ShootBookingLike): Date {
  if (!hasStartTime(b)) return taipeiAt(b.scheduledDate, ALL_DAY_SECOND_TIME);
  const t = new Date(startAt(b).getTime() - SECOND_HOURS_BEFORE * 3600_000);
  const { day, hhmm } = taipeiParts(t);
  if (day < b.scheduledDate || hhmm < QUIET_END) return taipeiAt(shiftDay(b.scheduledDate, -1), EARLY_FALLBACK_TIME);
  return t;
}

/** 照整點往後推，客戶會在什麼時候收到通知；開拍前都輪不到（例如半夜才確認隔天一早的拍攝）回 null */
export function nextClientNotice(b: ShootBookingLike, now: Date): Date | null {
  const end = startAt(b).getTime();
  for (let t = (Math.floor(now.getTime() / 3600_000) + 1) * 3600_000; t < end; t += 3600_000) {
    if (dueRound(b, new Date(t))) return new Date(t);
  }
  return null;
}

export function isQuietHour(now: Date): boolean {
  const { hhmm } = taipeiParts(now);
  return hhmm >= QUIET_START || hhmm < QUIET_END;
}

/**
 * 現在這一場要發哪一次（不用發回 null）。
 * 已確認／已取消／已經開拍（或剩不到 30 分鐘）都不發。
 */
export function dueRound(b: ShootBookingLike, now: Date): ReminderRound | null {
  // 跟全站同一條規則：看日期不看「完成」。未來的場次可能被舊邏輯誤標完成（12-19 又生就是），不能因此漏發
  if (!isShootUpcoming(b, taipeiParts(now).day)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.scheduledDate || ''))) return null;
  if (startAt(b).getTime() - now.getTime() < TOO_LATE_MS) return null;
  if (isQuietHour(now)) return null;
  const s = stateFor(b);
  if (s.confirmedAt) return null;
  if (!s.firstSentAt) return now >= firstDueAt(b) ? 'first' : null;
  if (s.secondSentAt) return null;
  if (now < secondDueAt(b)) return null;
  if (now.getTime() - Date.parse(s.firstSentAt) < MIN_GAP_MS) return null;
  return 'second';
}

/** 要查哪幾天的預約（今天、明天；第一次最早是前一天 12:00） */
export function daysToScan(now: Date): string[] {
  const { day } = taipeiParts(now);
  return [day, shiftDay(day, 1)];
}

/* ───────────── 文字 ───────────── */

export function shootWhenLabel(b: Pick<ShootBookingLike, 'scheduledDate' | 'startTime'>): string {
  const [y, m, d] = b.scheduledDate.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${m}/${d}（${WEEK[dow]}）${hasStartTime(b) ? ` ${b.startTime}` : ''}`;
}

/** 「明天」「今天」或日期 */
export function relativeDayLabel(b: Pick<ShootBookingLike, 'scheduledDate'>, now: Date): string {
  const { day } = taipeiParts(now);
  if (b.scheduledDate === day) return '今天';
  if (b.scheduledDate === shiftDay(day, 1)) return '明天';
  return '';
}

/* ───────────── LINE 按鈕（postback） ───────────── */

// 12-08 使用者：只通知、請業主按確認，不提供改時間（避免客戶藉此改期）。卡片只有一顆「確認」。
export type ShootPostback = { action: 'ok'; bookingId: string; slot: string };

export function shootPostbackData(b: Pick<ShootBookingLike, 'id' | 'scheduledDate' | 'startTime'>): string {
  return `shoot=ok&b=${b.id}&s=${slotCode(b)}`;
}

export function parseShootPostback(data: unknown): ShootPostback | null {
  const m = /^shoot=ok&b=([A-Za-z0-9_-]{1,64})&s=(\d{8}(?:\d{4})?)$/.exec(String(data || ''));
  return m ? { action: 'ok', bookingId: m[1], slot: m[2] } : null;
}

/* ───────────── LINE 卡片 ───────────── */

const BRAND = '#5A5A40';

export interface ShootCardInfo {
  booking: ShootBookingLike;
  vendorName: string;
  round: ReminderRound;
  now: Date;
}

function row(label: string, value: string) {
  return {
    type: 'box', layout: 'baseline', spacing: 'md', margin: 'md', contents: [
      { type: 'text', text: label, size: 'sm', color: '#8A8A7A', flex: 0 },
      { type: 'text', text: value, size: 'md', color: '#1F1F1A', wrap: true, flex: 1 },
    ],
  };
}

/** 12-08 使用者：對客戶的用語一律正式，不要口語 */
export function buildShootConfirmMessage(info: ShootCardInfo) {
  const b = info.booking;
  const title = info.round === 'first'
    ? `${info.vendorName}｜拍攝時間通知`
    : `${info.vendorName}｜拍攝時間再次確認`;
  const rows = [row('拍攝時間', shootWhenLabel(b) + (hasStartTime(b) ? '' : '（時間另行通知）'))];
  if (b.location) rows.push(row('拍攝地點', b.location));
  if (b.crew) rows.push(row('拍攝人員', b.crew));
  if (b.expectedCount) rows.push(row('預計拍攝', `${b.expectedCount} 支`));
  // 第二次可能是當天（開拍前 3 小時）或前一晚 20:00（早上的拍攝），說法要分開
  const hint = info.round === 'first'
    ? '敬請確認上述拍攝時間，\n並點選下方「確認」，謝謝您的配合。'
    : relativeDayLabel(b, info.now) === '今天'
      ? '本公司團隊即將出發，\n敬請點選下方「確認」，謝謝您的配合。'
      : '拍攝將於明日進行，\n敬請點選下方「確認」，以利行程安排。';
  const bubble = {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box', layout: 'vertical', backgroundColor: BRAND, paddingAll: '18px',
      contents: [{ type: 'text', text: title, color: '#FFFFFF', weight: 'bold', size: 'md', wrap: true }],
    },
    body: {
      type: 'box', layout: 'vertical', paddingAll: '18px', paddingBottom: '8px',
      contents: [
        ...rows,
        { type: 'text', text: hint, size: 'xs', color: '#8A8A7A', wrap: true, margin: 'lg' },
      ],
    },
    footer: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        { type: 'button', style: 'primary', color: '#2F9E5B', height: 'sm',
          action: { type: 'postback', label: '確認', data: shootPostbackData(b) } },
      ],
    },
  };
  return { type: 'flex', altText: `${title}：${shootWhenLabel(b)}`, contents: bubble };
}

/** 按了按鈕之後機器人在群組回的話（正式用語） */
export function shootReplyText(
  kind: 'ok' | 'already' | 'stale' | 'gone' | 'past' | 'wrong_group' | 'test',
  b?: Pick<ShootBookingLike, 'scheduledDate' | 'startTime'>,
): string {
  const when = b ? shootWhenLabel(b) : '';
  switch (kind) {
    case 'ok': return `已收到您的確認。\n拍攝時間：${when}\n感謝您的配合。`;
    case 'already': return `${when} 之拍攝時間先前已確認，感謝您。`;
    case 'stale': return `此通知之拍攝時間已有異動，請以最新時間（${when}）為準。`;
    case 'gone': return '此場拍攝已取消或異動，請以最新通知為準。';
    case 'past': return '此場拍攝已完成，感謝您的配合。';
    case 'test': return `［測試］按鈕正常。\n拍攝時間：${when}\n這次不會記成業主已確認，也不會通知藏鏡人。`;
    case 'wrong_group': return '此通知不屬於本群組，按鈕無法使用。';
  }
}

/** 給藏鏡人的通知文字（第一行是標題，給 textToFlex） */
export function staffShootText(
  kind: 'ok',
  vendorName: string, b: Pick<ShootBookingLike, 'scheduledDate' | 'startTime' | 'location'>, who?: string,
): string {
  const when = shootWhenLabel(b);
  switch (kind) {
    case 'ok': return `✅ ${vendorName} 業主已確認拍攝時間\n時間：${when}${b.location ? `\n地點：${b.location}` : ''}\n確認者：${who || '業主'}`;
  }
}

/** 拍攝行事曆「接下來的拍攝」旁邊的小標籤（還沒發過確認就不顯示） */
export function confirmBadge(b: ShootBookingLike): { label: string; tone: 'green' | 'red' | 'amber' | 'gray' } | null {
  const s = stateFor(b);
  // 測試發的業主、藏鏡人都沒收過，標出來會誤導同事
  if (!s.test) {
    if (s.confirmedAt) return { label: '業主已確認', tone: 'green' };
    if (s.secondSentAt) return { label: '問兩次未回', tone: 'amber' };
    if (s.firstSentAt) return { label: '等業主回覆', tone: 'gray' };
  }
  const staff = b.staffConfirm?.slot === slotOf(b) && !b.staffConfirm.test ? b.staffConfirm : null;
  if (staff?.confirmedAt) return { label: '藏鏡人已確認', tone: 'gray' };
  if (staff?.askedAt) return { label: '等藏鏡人確認', tone: 'amber' };
  return null;
}
