import { describe, it, expect } from 'vitest';
import { buildScheduleText, clipTitle } from '../scheduleText';
import { FLOW_STAGE_COMPAT } from '../../types';

const post = (id: string, scheduledAt: string, over: any = {}) =>
  ({ id, vendorId: 'v', scheduledAt, title: `排程${id}`, status: 'draft', ...over });
// stage／approved 要跟 flowStage 對得起來，系統才採信 flowStage（見 deriveFlowStage）
const asset = (id: string, over: any = {}) =>
  ({ id, vendorId: 'v', title: `片${id}`, status: 'used', type: 'video', ...(over.flowStage ? (FLOW_STAGE_COMPAT as any)[over.flowStage] : {}), ...over });

describe('複製排程文字', () => {
  it('一整個月份、照日期排、發布了也列', () => {
    const t = buildScheduleText({
      vendorId: 'v', month: '2026-12',
      posts: [
        post('b', '2026-12-10T20:00', { assetId: 'B' }),
        post('a', '2026-12-03T20:00', { assetId: 'A', status: 'published' }),
        post('x', '2026-11-30T20:00'), // 別的月份
        post('y', '2026-12-05T20:00', { vendorId: 'other' }), // 別的 IP
      ],
      assets: [asset('A', { flowStage: 'ready', usedInPostId: 'a' }), asset('B', { flowStage: 'ready', usedInPostId: 'b' })],
    });
    expect(t.split('\n')).toEqual(['➤ 12月排程', '12/03(四) 片A ✅已發布', '12/10(四) 片B 🔹剪輯完畢']);
  });

  it('四種狀態', () => {
    const t = buildScheduleText({
      vendorId: 'v', month: '2026-12',
      posts: [
        post('1', '2026-12-01T20:00', { assetId: 'E' }),
        post('2', '2026-12-02T20:00', { assetId: 'R' }),
        post('3', '2026-12-03T20:00', { assetId: 'C' }),
        post('4', '2026-12-04T20:00', { status: 'pending', assetId: 'to_be_added' }),
        post('5', '2026-12-05T20:00'), // 片是從「排上片日」指過來的
      ],
      assets: [
        asset('E', { flowStage: 'to_edit', usedInPostId: '1' }),
        asset('R', { flowStage: 'revising', usedInPostId: '2' }),
        asset('C', { flowStage: 'client_review', usedInPostId: '3' }),
        asset('P', { flowStage: 'to_edit', status: 'available', plannedPostId: '5' }),
      ],
    });
    expect(t).toContain('12/01(二) 片E 🔥剪輯中');
    expect(t).toContain('12/02(三) 片R 🔥剪輯中');
    expect(t).toContain('12/03(四) 片C 🔹剪輯完畢');
    expect(t).toContain('12/04(五) 排程4 🔸約時間拍畫面');
    expect(t).toContain('12/05(六) 片P 🔥剪輯中');
  });

  it('剪輯完畢待發布：剪好、沒被排走、沒作廢的影片', () => {
    const t = buildScheduleText({
      vendorId: 'v', month: '2026-12',
      posts: [post('d', '2026-12-09T20:00', { assetId: 'USED' })],
      assets: [
        asset('FREE', { status: 'available', flowStage: 'ready', createdAt: '2026-01' }),
        asset('REVIEW', { status: 'available', flowStage: 'client_review', createdAt: '2026-02' }),
        asset('USED', { flowStage: 'ready', usedInPostId: 'd' }), // 掛在草稿＝被排走
        asset('RAW', { status: 'available', flowStage: 'to_edit' }), // 還沒剪好
        asset('VOID', { status: 'available', flowStage: 'ready', voidedAt: 'x' }),
        asset('PLAN', { status: 'available', flowStage: 'ready', plannedPostId: 'd' }),
        asset('ARCH', { status: 'archived', flowStage: 'ready' }),
        asset('IMG', { status: 'available', flowStage: 'ready', type: 'image' }),
      ],
    });
    expect(t).toContain('➤ 剪輯完畢待發布影片：\n1. 片FREE\n2. 片REVIEW');
    expect(t).not.toMatch(/片(RAW|VOID|PLAN|ARCH|IMG)$/m);
  });

  it('沒有待發布的片就不列那一段；沒有排程要寫出來', () => {
    const t = buildScheduleText({ vendorId: 'v', month: '2027-01', posts: [], assets: [] });
    expect(t).toBe('➤ 1月排程\n（本月尚無排程）');
  });

  it('片名截固定字數', () => {
    expect(clipTitle('一二三四五六七八九十一二三四五六')).toBe('一二三四五六七八九十一二三四五…');
    expect(clipTitle('  短  標題 ')).toBe('短 標題');
  });
});
