import { describe, it, expect } from 'vitest';
import { buildMoveConfirmMessage, buildMovedMessage, buildStaffCheckMessage, dueStaff, moveUpdate, parsePicked, parseStaffPostback, staffDay } from '../shootStaffCheck';
import { confirmBadge, dropTestState, nextClientNotice, slotOf } from '../shootConfirm';
import { planShootSync } from '../shootSync';

const at = (s: string) => new Date(`${s}+08:00`);
// 2026-12-16 週三、12-21 週一、12-19 週六
const bk = (o: any = {}) => ({ id: 'b1', vendorId: 'v1', scheduledDate: '2026-12-16', startTime: '14:00', status: 'booked', ...o });
const asked = (o: any = {}) => bk({ staffConfirm: { slot: '2026-12-16 14:00', askedAt: at('2026-12-15T10:00').toISOString(), ...o } });

describe('什麼時候問藏鏡人', () => {
  it('前一個上班日 10:00，早於客戶那張', () => {
    expect(dueStaff(bk(), at('2026-12-15T09:00'))).toBeNull();
    expect(dueStaff(bk(), at('2026-12-15T10:00'))).toBe('ask');
  });
  it('週一的拍攝上週五問，週六的也是週五', () => {
    expect(staffDay({ scheduledDate: '2026-12-21' })).toBe('2026-12-18');
    expect(staffDay({ scheduledDate: '2026-12-19' })).toBe('2026-12-18');
  });
  it('16:00 沒確認催一次，之後不再追', () => {
    expect(dueStaff(asked(), at('2026-12-15T15:00'))).toBeNull();
    expect(dueStaff(asked(), at('2026-12-15T16:00'))).toBe('remind');
    expect(dueStaff(asked({ remindedAt: at('2026-12-15T16:00').toISOString() }), at('2026-12-15T17:00'))).toBeNull();
  });
  it('確認過、已取消、晚上都不發', () => {
    expect(dueStaff(asked({ confirmedAt: 'x' }), at('2026-12-15T16:00'))).toBeNull();
    expect(dueStaff(bk({ status: 'cancelled' }), at('2026-12-15T10:00'))).toBeNull();
    expect(dueStaff(bk(), at('2026-12-15T21:00'))).toBeNull();
  });
  it('臨時約的馬上問', () => expect(dueStaff(bk(), at('2026-12-15T18:00'))).toBe('ask'));
  it('切正式後，測試時按的確認不算', () => {
    const b = asked({ confirmedAt: 'x', test: true });
    expect(dueStaff(dropTestState(b, true), at('2026-12-15T17:00'))).toBe('ask');
    expect(confirmBadge(b)).toBeNull();
  });
});

describe('按鈕資料', () => {
  const buttons = (m: any) => m.contents.footer.contents.map((c: any) => c.action);
  it('卡片上的按鈕都解得回來', () => {
    const [go, pick] = buttons(buildStaffCheckMessage({ booking: bk(), vendorName: 'X', kind: 'ask', hasClientGroup: true, now: at('2026-12-15T10:00') }));
    expect(parseStaffPostback(go.data)).toEqual({ action: 'go', bookingId: 'b1', slot: '202612161400' });
    expect(parseStaffPostback(pick.data)?.action).toBe('pick');
    const [set] = buttons(buildMoveConfirmMessage(bk(), 'X', { date: '2026-12-17', time: '15:30' }, at('2026-12-15T10:00')));
    expect(parseStaffPostback(set.data)).toMatchObject({ action: 'set', date: '2026-12-17', time: '15:30' });
  });
  it('亂寫的不認', () => {
    expect(parseStaffPostback('shootstaff=set&b=b1&s=20261216')).toBeNull();
    expect(parsePicked('2026-12-17')).toBeNull();
    expect(parsePicked('2026-12-17T15:30')).toEqual({ date: '2026-12-17', time: '15:30' });
  });
  it('整天的行程：選單預設不會早於現在（LINE 會拒收）', () => {
    const [, pick] = buttons(buildStaffCheckMessage({ booking: bk({ startTime: undefined }), vendorName: 'X', kind: 'ask', hasClientGroup: true, now: at('2026-12-16T11:00') }));
    expect(pick.initial >= pick.min).toBe(true);
  });
});

describe('LINE 改時間', () => {
  const tt = (o: any = {}) => bk({ timetreeUuid: 'u', title: 'X拍攝', bookedByUid: 't', bookedByName: 't', createdAt: 'x', ...o });
  const sync = (b: any, when: string, title = 'X拍攝') =>
    planShootSync({ uuid: 'u', action: 'upsert', title, vendorName: 'X', startAt: at(when).getTime() }, 'v1', [b], '2026-12-15', 'now');
  const moved = { ...tt(), ...moveUpdate(tt(), { date: '2026-12-17', time: '15:00' }, '藏鏡人', at('2026-12-15T11:00')) };

  it('已到期限＝順便確認；改到很後面＝到時再問', () => {
    const near = moveUpdate(tt(), { date: '2026-12-16', time: '16:00' }, 'A', at('2026-12-15T11:00'));
    expect(near.staffConfirm.confirmedAt).toBeTruthy();
    expect(moved.staffConfirm.confirmedAt).toBeUndefined();
  });
  it('TimeTree 重送舊時間不會蓋回來，但標題會更新', () => {
    expect(sync(moved, '2026-12-16T14:00').op).toBe('none');
    const r: any = sync(moved, '2026-12-16T14:00', 'X拍攝-Kai');
    expect(r.data.title).toBe('X拍攝-Kai');
    expect(r.data.scheduledDate).toBeUndefined();
  });
  it('改錯了可以從回覆的卡片改回原本時間，之後 TimeTree 照常同步', () => {
    const btn: any = buildMovedMessage(moved as any, 'X', 'n', at('2026-12-15T11:05')).contents.footer.contents[0];
    expect(parseStaffPostback(btn.action.data)).toMatchObject({ action: 'pick', slot: '202612171500' });
    const back: any = { ...moved, ...moveUpdate(moved as any, { date: '2026-12-16', time: '14:00' }, 'A', at('2026-12-15T11:05')) };
    expect(back.timeOverride).toBeNull();
    expect((sync(back, '2026-12-18T09:00') as any).data).toMatchObject({ scheduledDate: '2026-12-18', startTime: '09:00' });
  });
  it('藏鏡人卡片提醒到 TimeTree 確認預約時間', () => {
    const m = buildStaffCheckMessage({ booking: bk() as any, vendorName: 'X', kind: 'ask', hasClientGroup: true, now: at('2026-12-15T10:00') });
    expect(JSON.stringify(m)).toContain('請至 TimeTree');
  });
  it('連改兩次，記的仍是 TimeTree 那個舊時間', () => {
    const twice = moveUpdate(moved, { date: '2026-12-18', time: '10:00' }, 'A', at('2026-12-15T12:00'));
    expect(twice.timeOverride).toEqual({ from: '2026-12-16 14:00' });
  });
  it('TimeTree 補改成一樣或改成別的時間 → 以 TimeTree 為準、解除保護', () => {
    expect(slotOf(moved)).toBe('2026-12-17 15:00');
    expect((sync(moved, '2026-12-17T15:00') as any).data).toEqual({ timeOverride: null });
    expect((sync(moved, '2026-12-20T09:00') as any).data).toMatchObject({ scheduledDate: '2026-12-20', startTime: '09:00', timeOverride: null });
  });
});

describe('回覆藏鏡人：客戶何時收到', () => {
  it('前一天中午、已過的下個整點、來不及', () => {
    expect(nextClientNotice(bk(), at('2026-12-15T10:20'))).toEqual(at('2026-12-15T12:00'));
    expect(nextClientNotice(bk(), at('2026-12-15T16:20'))).toEqual(at('2026-12-15T17:00'));
    expect(nextClientNotice(bk({ startTime: '08:00' }), at('2026-12-15T22:20'))).toBeNull();
  });
});

describe('還沒拍就被誤標完成的場次', () => {
  const b: any = bk({ status: 'completed', timetreeUuid: 'u', title: 'X拍攝' });
  const go = (action: any, when: string, today: string) => planShootSync({ uuid: 'u', action, title: 'X拍攝', vendorName: 'X', startAt: at(when).getTime() }, 'v1', [b], today, 'now') as any;
  it('TimeTree 改期、刪除照樣同步', () => {
    expect(go('upsert', '2026-12-18T09:00', '2026-12-15').data).toMatchObject({ scheduledDate: '2026-12-18', startTime: '09:00', status: 'booked' });
    expect(go('delete', '2026-12-16T14:00', '2026-12-15').data.status).toBe('cancelled');
  });
  it('真的拍完的不動', () => expect(go('upsert', '2026-12-18T09:00', '2026-12-16').op).toBe('none'));
});
