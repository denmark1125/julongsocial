/**
 * 拍攝時間確認（2026-12-08，「不用 PM 也能跑」第一項）。
 *
 * 使用者定的規則：
 * - 拍攝前一天 12:00 發卡片到該 IP 的客戶群組，請業主按「OK」。
 * - 只發一次：業主沒按也不再發（12-16 使用者：不要一直通知客戶）。
 * - 藏鏡人先確認會準時到，才會發給業主（12-15，見 shootStaffCheck.ts）。
 * - 卡片只有「確認」一顆按鈕，不提供改時間（12-08 使用者）。業主按確認 → 通知該 IP 的藏鏡人。
 *
 * 觸發：審片 Worker 每個整點叫 /api/cron/publish-audit?mode=refresh，ERP 順便跑這支（不另開排程、不多花錢）。
 * 所以時間精度是「整點」。
 *
 * 記錄在 shootBookings.clientConfirm。TimeTree 改了日期或時間 → slot 對不上 → 視同新的一場，重新確認。
 */

import { isShootUpcoming } from './shootSync.js';

export const FIRST_SEND_TIME = '12:00'; // 前一天幾點發
export const QUIET_START = '21:00'; // 這段時間不發到客戶群組
export const QUIET_END = '08:00';
const TOO_LATE_MS = 30 * 60_000; // 離開拍不到 30 分鐘就不發了

export interface ShootConfirmState {
  slot: string;
  firstSentAt?: string;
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

/** 照整點往後推，客戶會在什麼時候收到通知；開拍前都輪不到（例如半夜才確認隔天一早的拍攝）回 null */
export function nextClientNotice(b: ShootBookingLike, now: Date): Date | null {
  const end = startAt(b).getTime();
  for (let t = (Math.floor(now.getTime() / 3600_000) + 1) * 3600_000; t < end; t += 3600_000) {
    if (shouldNotifyClient(b, new Date(t))) return new Date(t);
  }
  return null;
}

export function isQuietHour(now: Date): boolean {
  const { hhmm } = taipeiParts(now);
  return hhmm >= QUIET_START || hhmm < QUIET_END;
}

/**
 * 現在要不要通知業主這一場。
 * 發過／已確認／已取消／已經開拍（或剩不到 30 分鐘）都不發。
 */
export function shouldNotifyClient(b: ShootBookingLike, now: Date): boolean {
  // 跟全站同一條規則：看日期不看「完成」。未來的場次可能被舊邏輯誤標完成（12-19 又生就是），不能因此漏發
  if (!isShootUpcoming(b, taipeiParts(now).day)) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.scheduledDate || ''))) return false;
  if (startAt(b).getTime() - now.getTime() < TOO_LATE_MS) return false;
  if (isQuietHour(now)) return false;
  const s = stateFor(b);
  return !s.confirmedAt && !s.firstSentAt && now >= firstDueAt(b);
}

/** 要查哪幾天的預約（今天、明天；最早是前一天 12:00） */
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
  now: Date;
  /** 客戶收過別的時間 → 標題寫異動，不然會以為是重複通知 */
  changed?: boolean;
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
  const title = `${info.vendorName}｜${info.changed ? '拍攝時間異動' : '拍攝時間通知'}`;
  const day = { 今天: '今日', 明天: '明日' }[relativeDayLabel(b, info.now)] || '近期';
  const rows = [row('拍攝時間', shootWhenLabel(b) + (hasStartTime(b) ? '' : '（時間另行通知）'))];
  if (b.location) rows.push(row('拍攝地點', b.location));
  if (b.crew) rows.push(row('拍攝人員', b.crew));
  if (b.expectedCount) rows.push(row('預計拍攝', `${b.expectedCount} 支`));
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
        { type: 'text', text: info.changed ? '您好，拍攝時間更新如下：' : `您好，提醒您${day}的拍攝安排：`, size: 'sm', color: '#1F1F1A', wrap: true },
        ...rows,
        // 兩行固定斷句，不讓 LINE 自己斷出孤字；只請對方告知，不提供改時間
        { type: 'text', text: '時間無誤請點選「確認」，\n如需調整請於群組告知，謝謝您。', size: 'xs', color: '#8A8A7A', wrap: true, margin: 'lg' },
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
    if (s.firstSentAt) return { label: '等業主回覆', tone: 'gray' };
  }
  const staff = b.staffConfirm?.slot === slotOf(b) && !b.staffConfirm.test ? b.staffConfirm : null;
  if (staff?.confirmedAt) return { label: '藏鏡人已確認', tone: 'gray' };
  if (staff?.askedAt) return { label: '等藏鏡人確認', tone: 'amber' };
  return null;
}
