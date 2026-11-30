import { describe, expect, it } from 'vitest';
import { isOnEditorDesk } from '../assetFlow';
import { buildEditorQueue } from '../editorQueue';
import { editorQueueView } from '../companyQueue';
import { assetEditorOwner, vendorEditorIds, vendorIdsForEditor } from '../editorRoster';
import { asset, day, demand } from './fixtures';

// 2026-11-30 一個 IP 多位剪輯師：又生農場謝謝（預設）＋思誼。
// 使用者定義：誰負責誰看得到；沒指派的片＝預設那位的；沒片的日子只有預設看得到（不然思誼會覺得「怎麼不發案給我」）。
const XIE = 'xie';
const SIYI = 'siyi';
const ys = { id: 'ys', editorId: XIE, editorIds: [XIE, SIYI] };
const defaultOf = (vid: string) => (vid === 'ys' ? XIE : undefined);

describe('負責名單', () => {
  it('預設那位一定在名單裡、排第一、不重複', () => {
    expect(vendorEditorIds({ editorId: XIE, editorIds: [SIYI, XIE] })).toEqual([XIE, SIYI]);
  });
  it('舊資料沒有 editorIds＝只有預設', () => {
    expect(vendorEditorIds({ editorId: XIE })).toEqual([XIE]);
    expect(vendorEditorIds(undefined)).toEqual([]);
  });
  it('帳號看得到的 IP：預設或其中一位負責人', () => {
    const vendors = [ys, { id: 'hz', editorId: XIE }, { id: 'zr', editorId: 'other' }];
    expect(vendorIdsForEditor(vendors, SIYI)).toEqual(['ys']);
    expect(vendorIdsForEditor(vendors, XIE)).toEqual(['ys', 'hz']);
  });
  it('片歸誰：逐支指派優先，沒指派給預設', () => {
    expect(assetEditorOwner({ vendorId: 'ys', editorId: SIYI }, [ys])).toBe(SIYI);
    expect(assetEditorOwner({ vendorId: 'ys' }, [ys])).toBe(XIE);
  });
});

describe('isOnEditorDesk（多位剪輯師）', () => {
  const unassigned = asset({ vendorId: 'ys', id: 'u' });
  const toSiyi = asset({ vendorId: 'ys', id: 's', editorId: SIYI });
  it('沒指派的片只有預設看得到', () => {
    expect(isOnEditorDesk(unassigned, XIE, defaultOf)).toBe(true);
    expect(isOnEditorDesk(unassigned, SIYI, defaultOf)).toBe(false);
  });
  it('指派給思誼的片只有思誼看得到', () => {
    expect(isOnEditorDesk(toSiyi, SIYI, defaultOf)).toBe(true);
    expect(isOnEditorDesk(toSiyi, XIE, defaultOf)).toBe(false);
  });
});

describe('editorQueueView（多位剪輯師）', () => {
  const demands = [demand('ys', day(12, 1)), demand('ys', day(12, 3)), demand('ys', day(12, 5))];
  const siyiRaw = asset({ vendorId: 'ys', id: 's', editorId: SIYI, editOrder: 1 });
  const xieRaw = asset({ vendorId: 'ys', id: 'x', editOrder: 2 });
  const all = buildEditorQueue({ demands, pendingAssets: [siyiRaw, xieRaw] });

  it('非預設的人：只看到自己的片，沒片的日子不顯示', () => {
    const view = editorQueueView(all, a => a.id === 's', { isDefaultFor: () => false });
    expect(view.rows.map(r => r.asset?.id)).toEqual(['s']);
    expect(view.rows.some(r => r.kind === 'no_material')).toBe(false);
  });

  it('預設的人：自己的片＋沒片的日子', () => {
    const view = editorQueueView(all, a => a.id === 'x', { isDefaultFor: () => true });
    expect(view.rows.filter(r => r.kind === 'to_edit').map(r => r.asset?.id)).toEqual(['x']);
    expect(view.rows.some(r => r.kind === 'no_material')).toBe(true);
  });
});
