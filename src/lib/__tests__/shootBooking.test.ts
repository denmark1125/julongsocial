import { describe, it, expect } from 'vitest';
import { bookingPostback, bookingStateFor, buildBookingNotice, buildPmCheckMessage, nextBookingSend, parseBookingPostback, shouldAskPm, shouldSendBooking, type BookingLike } from '../shootBooking';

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
    expect(bookingStateFor(moved(st({ clientSentAt: 'z' }))).changed).toBe(true);
    expect(bookingStateFor(moved(st({ clientSentAt: 'z', clientTest: true }))).changed).toBeUndefined();
    expect(JSON.stringify(buildBookingNotice(moved(st({ clientSentAt: 'z' })), 'X'))).toContain('更新如下');
    expect(JSON.stringify(buildBookingNotice(bk(), 'X'))).toContain('本次拍攝時間如下');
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
    expect(buildBookingNotice(bk(), 'X').contents).not.toHaveProperty('footer');
    expect(JSON.stringify(buildPmCheckMessage(bk(), 'X', false))).toContain('需自行告知客戶');
    expect(parseBookingPostback(bookingPostback(bk()))).toEqual({ bookingId: 'b1', slot: '202612251400' });
    expect(parseBookingPostback('shoot=ok&b=b1&s=202612251400')).toBeNull();
  });
});
