import { describe, it, expect } from 'vitest';
import { buildWrapMessage, dropTestWrap, dueWrap, isCounted, parseWrapPostback, uploadedSince, wrapDueAt } from '../shootWrap';

const at = (s: string) => new Date(`${s}+08:00`);
const bk = (o: any = {}) => ({ id: 'b1', vendorId: 'v1', scheduledDate: '2026-12-16', startTime: '14:00', status: 'booked', ...o });
const asked = (o: any = {}) => bk({ wrapUp: { slot: '2026-12-16 14:00', askedAt: at('2026-12-16T19:00').toISOString(), ...o } });

describe('什麼時候問', () => {
  it('開拍後 5 小時；整天的 18:00', () => {
    expect(dueWrap(bk(), at('2026-12-16T18:00'))).toBeNull();
    expect(dueWrap(bk(), at('2026-12-16T19:00'))).toBe('ask');
    expect(wrapDueAt(bk({ startTime: undefined }))).toEqual(at('2026-12-16T18:00'));
  });
  it('太晚收工改下一個上班日早上，週六的是週一', () => {
    expect(wrapDueAt(bk({ startTime: '16:00' }))).toEqual(at('2026-12-17T10:00'));
    expect(wrapDueAt(bk({ scheduledDate: '2026-12-19', startTime: '16:00' }))).toEqual(at('2026-12-21T10:00'));
  });
  it('隔天早上再提醒一次，之後不追', () => {
    expect(dueWrap(asked(), at('2026-12-16T21:00'))).toBeNull();
    expect(dueWrap(asked(), at('2026-12-17T10:00'))).toBe('remind');
    expect(dueWrap(asked({ remindedAt: 'x' }), at('2026-12-18T10:00'))).toBeNull();
  });
  it('上線前的舊拍攝不會被翻出來問；取消的不問', () => {
    expect(dueWrap(bk(), at('2026-12-18T10:00'))).toBeNull();
    expect(dueWrap(bk({ status: 'cancelled' }), at('2026-12-16T19:00'))).toBeNull();
  });
  it('切正式後，測試時發過的不算', () => {
    expect(dueWrap(dropTestWrap(asked({ test: true }), true), at('2026-12-16T20:00'))).toBe('ask');
  });
});

describe('填了沒、傳了沒', () => {
  it('還沒拍就被誤標完成的支數不算', () => {
    expect(isCounted(bk({ status: 'completed', deliveredCount: 7, resolvedAt: '2026-11-19T06:33:00Z' }))).toBe(false);
    expect(isCounted(bk({ status: 'completed', deliveredCount: 3, resolvedAt: at('2026-12-16T19:05').toISOString() }))).toBe(true);
  });
  it('只算這個 IP、拍攝日之後傳、而且不是補傳舊片', () => {
    const a = (o: any) => ({ vendorId: 'v1', createdAt: at('2026-12-17T11:00').toISOString(), filmingDate: '2026-12-16', ...o });
    expect(uploadedSince(bk(), [a({}), a({ filmingDate: undefined }), a({ filmingDate: '2026-12-08' }), a({ vendorId: 'v2' }), a({ voidedAt: 'x' }), a({ createdAt: at('2026-12-15T23:00').toISOString() })])).toBe(2);
  });
});

describe('卡片', () => {
  const msg = (o: any = {}, uploaded = 0) => JSON.stringify(buildWrapMessage({ booking: bk(o), vendorName: 'X', kind: 'ask', uploaded, uploadUrl: 'https://x', now: at('2026-12-16T19:00') }));
  it('10 顆數字都解得回來', () => {
    const found = [...msg().matchAll(/shootwrap=n&[^"]+/g)].map(m => parseWrapPostback(m[0]) as any);
    expect(found.map(f => f.count)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(parseWrapPostback('shootwrap=n&b=b1&s=202612161400&c=99')).toBeNull();
  });
  it('不透露可以不填（使用者要求）', () => expect(msg()).not.toMatch(/強制|可不填|選填|非必填/));
  it('填過就只提醒上傳', () => {
    const t = msg({ status: 'completed', deliveredCount: 3, resolvedAt: at('2026-12-16T19:05').toISOString() });
    expect(t).not.toContain('shootwrap=n&');
    expect(t).toContain('記得上傳毛片');
  });
});

it('隔天才問的不寫「今天拍了」', () => {
  const m: any = buildWrapMessage({ booking: bk({ startTime: '16:00' }), vendorName: 'X', kind: 'ask', uploaded: 0, uploadUrl: 'https://x', now: at('2026-12-17T10:00') });
  expect(m.altText).toBe('X｜這次拍了幾支？');
});
