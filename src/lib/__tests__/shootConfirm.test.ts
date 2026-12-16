import { describe, it, expect } from 'vitest';
import {
  shouldNotifyClient, slotOf, stateFor, parseShootPostback, shootPostbackData,
  buildShootConfirmMessage, shootWhenLabel, daysToScan, dropTestState, confirmBadge, type ShootBookingLike,
} from '../shootConfirm';

const at = (s: string) => new Date(`${s}+08:00`); // 台北時間
const bk = (over: Partial<ShootBookingLike> = {}): ShootBookingLike => ({
  id: 'b1', vendorId: 'v1', scheduledDate: '2026-12-10', startTime: '14:00', status: 'booked', ...over,
});

describe('前一天 12:00 通知業主', () => {
  it('前一天 11:00 不發、12:00 發', () => {
    expect(shouldNotifyClient(bk(), at('2026-12-09T11:00'))).toBe(false);
    expect(shouldNotifyClient(bk(), at('2026-12-09T12:00'))).toBe(true);
  });
  it('前兩天不發', () => {
    expect(shouldNotifyClient(bk(), at('2026-12-08T12:00'))).toBe(false);
  });
  it('臨時約的（前一天晚上才登記）下一個整點就發，但深夜不發', () => {
    expect(shouldNotifyClient(bk(), at('2026-12-09T19:00'))).toBe(true);
    expect(shouldNotifyClient(bk(), at('2026-12-09T22:00'))).toBe(false);
    expect(shouldNotifyClient(bk(), at('2026-12-10T08:00'))).toBe(true);
  });
  it('取消、改期的不發', () => {
    for (const status of ['cancelled', 'postponed']) {
      expect(shouldNotifyClient(bk({ status }), at('2026-12-09T12:00'))).toBe(false);
    }
  });
  it('離開拍不到 30 分鐘不發', () => {
    expect(shouldNotifyClient(bk({ scheduledDate: '2026-12-09', startTime: '12:20' }), at('2026-12-09T12:00'))).toBe(false);
  });
});

describe('只發一次', () => {
  it('業主沒按也不再發，到開拍前都不會', () => {
    const b = { ...bk(), clientConfirm: { slot: slotOf(bk()), firstSentAt: at('2026-12-09T12:00').toISOString() } };
    for (const t of ['2026-12-09T20:00', '2026-12-10T08:00', '2026-12-10T11:00', '2026-12-10T13:00']) expect(shouldNotifyClient(b, at(t))).toBe(false);
  });
});

describe('TimeTree 改時間＝新的一場', () => {
  it('改了時間，舊的確認作廢、重新發一次', () => {
    const old = bk();
    const b = { ...bk({ startTime: '16:00' }), clientConfirm: { slot: slotOf(old), firstSentAt: 'x', confirmedAt: 'y' } };
    expect(stateFor(b).confirmedAt).toBeUndefined();
    expect(shouldNotifyClient(b, at('2026-12-09T15:00'))).toBe(true);
  });
});

describe('按鈕資料', () => {
  it('來回一致', () => {
    const d = shootPostbackData(bk());
    expect(d).toBe('shoot=ok&b=b1&s=202612101400');
    expect(parseShootPostback(d)).toEqual({ action: 'ok', bookingId: 'b1', slot: '202612101400' });
  });
  it('不接受改時間（只能確認）', () => {
    expect(parseShootPostback('shoot=move&b=b1&s=202612101400')).toBeNull();
  });
  it('整天的沒有時間碼', () => {
    expect(parseShootPostback(shootPostbackData(bk({ startTime: undefined })))?.slot).toBe('20261210');
  });
  it('不是拍攝的按鈕不接', () => {
    expect(parseShootPostback('cap=ok&p=abc')).toBeNull();
    expect(parseShootPostback('shoot=ok&b=../x&s=1')).toBeNull();
  });
});

describe('卡片', () => {
  it('有標題、時間、只有一顆確認按鈕，空欄位不出現', () => {
    const m: any = buildShootConfirmMessage({ booking: bk({ location: '台中店' }), vendorName: '大發超哥', now: at('2026-12-09T12:00') });
    const s = JSON.stringify(m);
    expect(m.altText).toContain('大發超哥｜拍攝時間通知');
    expect(s).toContain('12/10（四） 14:00');
    expect(s).toContain('台中店');
    expect(s).not.toContain('預計');
    expect(m.contents.footer.contents).toHaveLength(1);
    expect(s).not.toContain('改時間');
    expect(s).toContain('提醒您明日的拍攝安排');
  });
  it('當天才發的寫「今日」', () => {
    expect(JSON.stringify(buildShootConfirmMessage({ booking: bk(), vendorName: 'X', now: at('2026-12-10T09:00') }))).toContain('提醒您今日的拍攝安排');
  });
  it('日期標籤', () => {
    expect(shootWhenLabel({ scheduledDate: '2026-12-13' })).toBe('12/13（日）');
  });
  it('要查今天和明天', () => {
    expect(daysToScan(at('2026-12-31T12:00'))).toEqual(['2026-12-31', '2027-01-01']);
  });
});

describe('測試模式的紀錄不能影響正式', () => {
  const sent = { id: 'b1', vendorId: 'v', scheduledDate: '2026-12-18', startTime: '14:00', status: 'booked',
    clientConfirm: { slot: '2026-12-18 14:00', test: true, firstSentAt: '2026-12-17T04:00:00.000Z' } };
  const now = new Date('2026-12-17T05:00:00.000Z');

  it('測試發過、還在測試 → 不會每個整點重發', () => {
    expect(shouldNotifyClient(dropTestState(sent, false), now)).toBe(false);
  });
  it('切成正式 → 業主仍會收到第一次', () => {
    expect(shouldNotifyClient(dropTestState(sent, true), now)).toBe(true);
  });
  it('正式發過的紀錄照算，不會重發', () => {
    const live = { ...sent, clientConfirm: { ...sent.clientConfirm, test: undefined } };
    expect(shouldNotifyClient(dropTestState(live, true), now)).toBe(false);
  });
  it('行事曆不會因為測試顯示「等業主回覆」', () => {
    expect(confirmBadge(sent)).toBeNull();
  });
});

describe('未來的場次被誤標完成', () => {
  it('日子還沒到 → 照樣發（又生 12/19）', () => {
    expect(shouldNotifyClient(bk({ status: 'completed' }), at('2026-12-09T12:00'))).toBe(true);
  });
  it('當天已按完成、或已取消 → 不發', () => {
    expect(shouldNotifyClient(bk({ status: 'completed' }), at('2026-12-10T09:00'))).toBe(false);
    expect(shouldNotifyClient(bk({ status: 'cancelled' }), at('2026-12-09T12:00'))).toBe(false);
  });
});
