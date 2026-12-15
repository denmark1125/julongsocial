import { describe, it, expect } from 'vitest';
import {
  dueRound, secondDueAt, firstDueAt, slotOf, stateFor, parseShootPostback, shootPostbackData,
  buildShootConfirmMessage, shootWhenLabel, daysToScan, dropTestState, confirmBadge, type ShootBookingLike,
} from '../shootConfirm';

const at = (s: string) => new Date(`${s}+08:00`); // 台北時間
const bk = (over: Partial<ShootBookingLike> = {}): ShootBookingLike => ({
  id: 'b1', vendorId: 'v1', scheduledDate: '2026-12-10', startTime: '14:00', status: 'booked', ...over,
});

describe('第一次：前一天 12:00', () => {
  it('前一天 11:00 不發、12:00 發', () => {
    expect(dueRound(bk(), at('2026-12-09T11:00'))).toBeNull();
    expect(dueRound(bk(), at('2026-12-09T12:00'))).toBe('first');
  });
  it('前兩天不發', () => {
    expect(dueRound(bk(), at('2026-12-08T12:00'))).toBeNull();
  });
  it('臨時約的（前一天晚上才登記）下一個整點就發，但深夜不發', () => {
    expect(dueRound(bk(), at('2026-12-09T19:00'))).toBe('first');
    expect(dueRound(bk(), at('2026-12-09T22:00'))).toBeNull();
    expect(dueRound(bk(), at('2026-12-10T08:00'))).toBe('first');
  });
  it('取消、改期的不發', () => {
    for (const status of ['cancelled', 'postponed']) {
      expect(dueRound(bk({ status }), at('2026-12-09T12:00'))).toBeNull();
    }
  });
  it('離開拍不到 30 分鐘不發', () => {
    expect(dueRound(bk({ scheduledDate: '2026-12-09', startTime: '12:20' }), at('2026-12-09T12:00'))).toBeNull();
  });
});

describe('第二次：開拍前 3 小時', () => {
  const sent = (b: ShootBookingLike, firstSentAt: string, extra = {}) =>
    ({ ...b, clientConfirm: { slot: slotOf(b), firstSentAt: at(firstSentAt).toISOString(), ...extra } });
  it('14:00 開拍 → 11:00 再問', () => {
    const b = sent(bk(), '2026-12-09T12:00');
    expect(dueRound(b, at('2026-12-10T10:00'))).toBeNull();
    expect(dueRound(b, at('2026-12-10T11:00'))).toBe('second');
  });
  it('業主按過 OK 就不再問', () => {
    const b = sent(bk(), '2026-12-09T12:00', { confirmedAt: 'x' });
    expect(dueRound(b, at('2026-12-10T11:00'))).toBeNull();
  });
  it('第二次發過就不再發', () => {
    const b = sent(bk(), '2026-12-09T12:00', { secondSentAt: 'x' });
    expect(dueRound(b, at('2026-12-10T12:00'))).toBeNull();
  });
  it('早上 9 點開拍 → 第二次改前一晚 20:00', () => {
    const b = bk({ startTime: '09:00' });
    expect(secondDueAt(b).toISOString()).toBe(at('2026-12-09T20:00').toISOString());
    const s = sent(b, '2026-12-09T12:00');
    expect(dueRound(s, at('2026-12-09T19:00'))).toBeNull();
    expect(dueRound(s, at('2026-12-09T20:00'))).toBe('second');
  });
  it('11:00 開拍 → 08:00 剛好不算清晨，當天 08:00 問', () => {
    expect(secondDueAt(bk({ startTime: '11:00' })).toISOString()).toBe(at('2026-12-10T08:00').toISOString());
  });
  it('整天的行程 → 當天 08:00 問', () => {
    const b = bk({ startTime: undefined });
    expect(secondDueAt(b).toISOString()).toBe(at('2026-12-10T08:00').toISOString());
    expect(firstDueAt(b).toISOString()).toBe(at('2026-12-09T12:00').toISOString());
  });
  it('第一次才剛發（不到 2 小時）不連發', () => {
    const b = sent(bk({ startTime: '17:00' }), '2026-12-10T13:00');
    expect(dueRound(b, at('2026-12-10T14:00'))).toBeNull();
    expect(dueRound(b, at('2026-12-10T15:00'))).toBe('second');
  });
});

describe('TimeTree 改時間＝新的一場', () => {
  it('改了時間，舊的確認作廢、重新發第一次', () => {
    const old = bk();
    const b = { ...bk({ startTime: '16:00' }), clientConfirm: { slot: slotOf(old), firstSentAt: 'x', confirmedAt: 'y' } };
    expect(stateFor(b).confirmedAt).toBeUndefined();
    expect(dueRound(b, at('2026-12-09T15:00'))).toBe('first');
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
    const m: any = buildShootConfirmMessage({ booking: bk({ location: '台中店' }), vendorName: '大發超哥', round: 'first', now: at('2026-12-09T12:00') });
    const s = JSON.stringify(m);
    expect(m.altText).toContain('大發超哥｜拍攝時間通知');
    expect(s).toContain('12/10（四） 14:00');
    expect(s).toContain('台中店');
    expect(s).not.toContain('預計');
    expect(m.contents.footer.contents).toHaveLength(1);
    expect(s).not.toContain('改時間');
  });
  it('第二次：前一晚發說「明日進行」，當天發說「即將出發」', () => {
    const night = JSON.stringify(buildShootConfirmMessage({ booking: bk({ startTime: '09:00' }), vendorName: 'X', round: 'second', now: at('2026-12-09T20:00') }));
    expect(night).toContain('拍攝將於明日進行');
    expect(night).not.toContain('即將出發');
    const day = JSON.stringify(buildShootConfirmMessage({ booking: bk(), vendorName: 'X', round: 'second', now: at('2026-12-10T11:00') }));
    expect(day).toContain('即將出發');
    expect(day).toContain('拍攝時間再次確認');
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
    expect(dueRound(dropTestState(sent, false), now)).toBeNull();
  });
  it('切成正式 → 業主仍會收到第一次', () => {
    expect(dueRound(dropTestState(sent, true), now)).toBe('first');
  });
  it('正式發過的紀錄照算，不會重發', () => {
    const live = { ...sent, clientConfirm: { ...sent.clientConfirm, test: undefined } };
    expect(dueRound(dropTestState(live, true), now)).toBeNull();
  });
  it('行事曆不會因為測試顯示「等業主回覆」', () => {
    expect(confirmBadge(sent)).toBeNull();
  });
});

describe('未來的場次被誤標完成', () => {
  it('日子還沒到 → 照樣發（又生 12/19）', () => {
    expect(dueRound(bk({ status: 'completed' }), at('2026-12-09T12:00'))).toBe('first');
  });
  it('當天已按完成、或已取消 → 不發', () => {
    expect(dueRound(bk({ status: 'completed' }), at('2026-12-10T09:00'))).toBeNull();
    expect(dueRound(bk({ status: 'cancelled' }), at('2026-12-09T12:00'))).toBeNull();
  });
});
