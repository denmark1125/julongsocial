import { describe, it, expect } from 'vitest';
import { bookingPostback, clientHasOtherTime, buildBookingNotice, buildPmCheckMessage, nextBookingSend, parseBookingPostback, shouldAskPm, shouldSendBooking, type BookingLike } from '../shootBooking';
import { shouldNotifyClient } from '../shootConfirm';
import { dueStaff } from '../shootStaffCheck';
import { planShootSync } from '../shootSync';

const at = (s: string) => new Date(`${s}:00+08:00`);
const bk = (o: Partial<BookingLike> = {}): BookingLike => ({ id: 'b1', vendorId: 'v', scheduledDate: '2026-12-25', startTime: '14:00', status: 'booked', title: '大發拍攝', timetreeUuid: 'u', createdAt: '2026-12-17T03:00:00.000Z', ...o });
const st = (o = {}) => ({ slot: '2026-12-25 14:00', askedAt: 'x', ...o });

describe('新預約請 PM 核對', () => {
  it('新約的會發，發過不再發；上線前的舊預約、手動約的不發', () => {
    expect(shouldAskPm(bk(), at('2026-12-17T11:05'))).toBe(true);
    expect(shouldAskPm(bk({ bookingCheck: st() }), at('2026-12-17T11:05'))).toBe(false);
    expect(shouldAskPm(bk({ createdAt: '2026-12-10T03:00:00.000Z' }), at('2026-12-17T11:05'))).toBe(false);
    expect(shouldAskPm(bk({ timetreeUuid: undefined }), at('2026-12-17T11:05'))).toBe(false);
  });
  it('晚上不發；取消的不發；前一天中午以後才約的不發', () => {
    expect(shouldAskPm(bk(), at('2026-12-17T22:00'))).toBe(false);
    expect(shouldAskPm(bk({ status: 'cancelled' }), at('2026-12-17T11:05'))).toBe(false);
    expect(shouldAskPm(bk(), at('2026-12-24T12:00'))).toBe(false);
  });
  it('改時間重新核對；客戶收過舊時間才寫異動', () => {
    const moved = (c: any) => bk({ startTime: '16:00', bookingCheck: c });
    expect(shouldAskPm(moved(st({ confirmedAt: 'y', clientSentAt: 'z' })), at('2026-12-18T11:00'))).toBe(true);
    const A = '2026-12-25 14:00';
    expect(clientHasOtherTime(moved(st({ clientSentAt: 'z', clientSlot: A })))).toBe(true);
    expect(clientHasOtherTime(moved(st({ clientSentAt: 'z', clientTest: true })))).toBe(false);
    expect(clientHasOtherTime(bk({ startTime: '16:00', clientConfirm: { slot: A, firstSentAt: 'z' } }))).toBe(true);
    expect(clientHasOtherTime(bk({ startTime: '16:00', clientConfirm: { slot: A, firstSentAt: 'z', test: true } }))).toBe(false);
    expect(JSON.stringify(buildBookingNotice(bk(), 'X', true))).toContain('更新如下');
    expect(JSON.stringify(buildBookingNotice(bk(), 'X', false))).toContain('本次拍攝時間如下');
  });
  it('改了又改回客戶已經知道的時間：不再問、不算異動', () => {
    const back = bk({ bookingCheck: { slot: '2026-12-25 16:00', clientSlot: '2026-12-25 14:00', askedAt: 'x' } });
    expect(shouldAskPm(back, at('2026-12-18T11:00'))).toBe(false);
    expect(clientHasOtherTime(back)).toBe(false);
  });
  it('登記錯客戶後改正：整套重來；改成整天會清掉舊時間', () => {
    const old: any = { ...bk({ createdAt: '2026-12-01T00:00:00Z', bookingCheck: st({ confirmedAt: 'y', clientSentAt: 'z', clientSlot: '2026-12-25 14:00' }) }),
      staffConfirm: { slot: '2026-12-25 14:00', confirmedAt: 'y' }, clientConfirm: { slot: '2026-12-25 14:00', firstSentAt: 'z' } };
    const sync = (allDay = false, v = 'v2') => ({ ...old, ...(planShootSync({ uuid: 'u', action: 'upsert', title: 'B拍攝', vendorName: 'B', allDay,
      startAt: allDay ? Date.parse('2026-12-25T00:00:00Z') : at('2026-12-25T14:00').getTime() }, v, [old], '2026-12-18', 'now') as any).data });
    const fixed = sync();
    expect(shouldAskPm(fixed, at('2026-12-18T11:00'))).toBe(true);
    expect(clientHasOtherTime(fixed)).toBe(false);
    expect(dueStaff(fixed, at('2026-12-24T10:00'))).toBe('ask');
    expect(shouldNotifyClient(fixed, at('2026-12-24T12:00'))).toBe(true);
    expect(sync(true, 'v').startTime).toBe('');
  });
});

describe('通知客戶', () => {
  const now = at('2026-12-17T11:05');
  it('PM 沒按絕對不發；按了發一次', () => {
    expect(shouldSendBooking(bk({ bookingCheck: st() }), now, true)).toBe(false);
    expect(shouldSendBooking(bk({ bookingCheck: st({ confirmedAt: 'y' }) }), now, true)).toBe(true);
    expect(shouldSendBooking(bk({ bookingCheck: st({ confirmedAt: 'y', clientSentAt: 'z' }) }), now, true)).toBe(false);
  });
  it('測試時按的不能真的發給客戶；客戶那張測試過，切正式後補發', () => {
    expect(shouldSendBooking(bk({ bookingCheck: st({ confirmedAt: 'y', test: true }) }), now, true)).toBe(false);
    expect(shouldSendBooking(bk({ bookingCheck: st({ confirmedAt: 'y', clientSentAt: 'z', clientTest: true }) }), now, true)).toBe(true);
  });
  it('晚上按的隔天 8 點發', () => {
    const b = bk({ bookingCheck: st({ confirmedAt: 'y' }) });
    expect(shouldSendBooking(b, at('2026-12-17T22:00'), true)).toBe(false);
    expect(nextBookingSend(b, at('2026-12-17T22:00'))).toEqual(at('2026-12-18T08:00'));
    expect(nextBookingSend(b, at('2026-12-18T06:00'))).toEqual(at('2026-12-18T08:00'));
    expect(nextBookingSend(b, at('2026-12-24T22:00'))).toBeNull();
  });
  it('客戶卡片沒有按鈕；PM 按鈕資料來回一致', () => {
    expect(buildBookingNotice(bk(), 'X', false).contents).not.toHaveProperty('footer');
    expect(JSON.stringify(buildPmCheckMessage(bk(), 'X', false))).toContain('需自行告知客戶');
    expect(parseBookingPostback(bookingPostback(bk()))).toEqual({ bookingId: 'b1', slot: '202612251400' });
    expect(parseBookingPostback('shoot=ok&b=b1&s=202612251400')).toBeNull();
  });
});
