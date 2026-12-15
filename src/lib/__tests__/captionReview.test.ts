import { describe, expect, it } from 'vitest';
import {
  buildCaptionReviewMessage, buildCaptionReviewMessages, canSendCaption, captionDateLabel, captionPostbackData,
  captionStatus, parseCaptionPostback, shiftMonth, isMonthKey, CAPTION_CARDS_MAX, captionCoverFileId, captionPreviewToken,
} from '../captionReview';

const post = (over: any = {}) => ({ id: 'p1', title: '農三代的學習之路', content: '其實經營農場真的沒那麼簡單！\n#又生農場', status: 'draft', scheduledAt: '2026-11-14T20:00', platforms: ['IG', 'FB'], clientConfirmed: false, ...over });
const card = (over: any = {}) => ({ postId: 'p1', vendorName: '又生農場', title: '農三代的學習之路', content: '文案', scheduledAt: '2026-11-14T20:00', platforms: ['IG', 'FB'], pageUrl: 'https://x.test/c/tok?m=2026-11&p=p1', ...over });

describe('captionStatus', () => {
  it('照流程一步一步走', () => {
    expect(captionStatus(post({ content: '  ' }))).toBe('empty');
    expect(captionStatus(post())).toBe('unsent');
    expect(captionStatus(post({ captionReview: { sentAt: '2026-11-10T01:00:00.000Z' } }))).toBe('sent');
    expect(captionStatus(post({ captionReview: { sentAt: '2026-11-10T01:00:00.000Z', changeRequestedAt: '2026-11-10T02:00:00.000Z' } }))).toBe('change_requested');
    expect(captionStatus(post({ clientConfirmed: true, captionReview: { approvedVia: 'line', approvedContent: post().content } }))).toBe('approved');
    expect(captionStatus(post({ clientConfirmed: true, captionReview: { approvedVia: 'page_edit', approvedContent: post().content } }))).toBe('client_edited');
    expect(captionStatus(post({ status: 'published' }))).toBe('published');
  });

  it('改完再送一次：舊的「要修改」不算，回到等業主', () => {
    expect(captionStatus(post({ captionReview: { changeRequestedAt: '2026-11-10T02:00:00.000Z', sentAt: '2026-11-11T01:00:00.000Z' } }))).toBe('sent');
  });

  it('業主確認後小編又改了文案 → 標出來', () => {
    expect(captionStatus(post({ clientConfirmed: true, captionReview: { approvedVia: 'line', approvedContent: '舊的' } }))).toBe('changed_after');
  });

  it('小編手動打勾（沒有確認當下的文案）一律算已確認，不誤報改過', () => {
    expect(captionStatus(post({ clientConfirmed: true }))).toBe('approved');
  });
});

describe('canSendCaption', () => {
  it('沒文案或已發布不能送', () => {
    expect(canSendCaption(post())).toBe(true);
    expect(canSendCaption(post({ content: '' }))).toBe(false);
    expect(canSendCaption(post({ status: 'published' }))).toBe(false);
  });
});

describe('captionDateLabel', () => {
  it('台灣時間字面值，不做時區換算', () => {
    expect(captionDateLabel('2026-11-14T20:00')).toBe('11/14（六）20:00');
    expect(captionDateLabel('2026-11-03')).toBe('11/3（二）');
    expect(captionDateLabel('')).toBe('');
  });
});

describe('postback', () => {
  it('編出去解得回來', () => {
    expect(parseCaptionPostback(captionPostbackData('ok', 'AbC123xyz'))).toEqual({ action: 'ok', postId: 'AbC123xyz' });
    expect(parseCaptionPostback(captionPostbackData('fix', 'AbC123xyz'))).toEqual({ action: 'fix', postId: 'AbC123xyz' });
  });
  it('別的功能的 postback、亂塞的字串都不認', () => {
    expect(parseCaptionPostback('cap=delete&p=x')).toBeNull();
    expect(parseCaptionPostback('cap=ok&p=a/b')).toBeNull();
    expect(parseCaptionPostback('action=other')).toBeNull();
    expect(parseCaptionPostback(undefined)).toBeNull();
  });
  it('不超過 LINE 的 300 字上限', () => {
    expect(captionPostbackData('fix', 'x'.repeat(64)).length).toBeLessThanOrEqual(300);
  });
});

describe('buildCaptionReviewMessage', () => {
  const bytes = (m: any) => Buffer.byteLength(JSON.stringify(m), 'utf8');

  it('一篇＝一張卡，文案全文都在；兩顆按鈕：確認（postback）＋我要修改（開網頁，不在 LINE 收意見）', () => {
    const m: any = buildCaptionReviewMessage([card({ content: '第一行\n第二行 #tag' })]);
    expect(m.contents.type).toBe('bubble');
    expect(JSON.stringify(m.contents.body)).toContain('第一行\\n第二行 #tag');
    const actions = m.contents.footer.contents.map((b: any) => b.action);
    expect(actions.map((a: any) => a.type)).toEqual(['postback', 'uri', 'clipboard']);
    expect(parseCaptionPostback(actions[0].data)).toEqual({ action: 'ok', postId: 'p1' });
    expect(actions[1].label).toContain('我要修改');
    expect(actions[1].uri).toContain('p=p1');
    expect(actions[2].clipboardText).toBe('第一行\n第二行 #tag');
  });

  it('複製文案：1,000 字以內直接複製；超過（LINE 上限）改開網頁，不放會讓整則被拒的按鈕', () => {
    const ok: any = buildCaptionReviewMessage([card({ content: '字'.repeat(1000) })]);
    const a1 = ok.contents.footer.contents.map((b: any) => b.action).find((a: any) => a.label.includes('複製文案'));
    expect(a1.type).toBe('clipboard');
    expect(a1.clipboardText).toHaveLength(1000);
    const long: any = buildCaptionReviewMessage([card({ content: '字'.repeat(1001) })]);
    const actions = long.contents.footer.contents.map((b: any) => b.action);
    expect(actions.some((a: any) => a.type === 'clipboard')).toBe(false);
    const a2 = actions.find((a: any) => a.label.includes('複製文案'));
    expect(a2.type).toBe('uri');
    expect(a2.uri).toContain('p=p1');
  });

  it('第二次送審標「修改版」', () => {
    const m: any = buildCaptionReviewMessage([card({ sendCount: 2 })]);
    expect(m.contents.header.contents[0].text).toContain('修改版');
  });

  it('2,200 字（IG 上限）的文案：全文不截斷，單張不超過 LINE 的 30KB', () => {
    const m: any = buildCaptionReviewMessage([card({ content: '字'.repeat(2199) + '尾' })]);
    expect(JSON.stringify(m)).toContain('字'.repeat(2199) + '尾');
    expect(bytes(m.contents)).toBeLessThan(30_000);
  });

  it('上片時間寫「預計」，並說明確認後才排程', () => {
    const m: any = buildCaptionReviewMessage([card({ scheduledAt: '2026-11-21T20:00' })]);
    expect(m.contents.header.contents[1].text).toContain('預計 11/21（六）20:00 上片');
    expect(JSON.stringify(m.contents.body)).toContain('確認後，我們才會排程發布');
  });

  it('12 篇長文案一起送：全文都在、拆成幾則，每則不超過 50KB、最多 4 則；超過 12 篇只取前 12', () => {
    const items = Array.from({ length: 15 }, (_, i) => card({ postId: `p${i}`, content: '字'.repeat(2200), title: '題'.repeat(60) }));
    const ms: any[] = buildCaptionReviewMessages(items);
    expect(ms.length).toBeGreaterThan(1);
    expect(ms.length).toBeLessThanOrEqual(4);
    const cards = ms.flatMap(m => m.contents.type === 'carousel' ? m.contents.contents : [m.contents]);
    expect(cards).toHaveLength(CAPTION_CARDS_MAX);
    for (const m of ms) expect(bytes(m.contents)).toBeLessThan(50_000);
    expect(JSON.stringify(cards[11])).toContain('字'.repeat(2200));
  });

  it('按鈕文字與 altText 不超過 LINE 上限（label 40、displayText 300、altText 400）', () => {
    const m: any = buildCaptionReviewMessage([card({ title: '題'.repeat(500), vendorName: '名'.repeat(200) })]);
    expect(m.altText.length).toBeLessThanOrEqual(400);
    for (const b of m.contents.footer.contents) {
      expect(b.action.label.length).toBeLessThanOrEqual(40);
      if (b.action.displayText) expect(b.action.displayText.length).toBeLessThanOrEqual(300);
    }
  });

  it('沒有東西可送回 null', () => {
    expect(buildCaptionReviewMessage([])).toBeNull();
  });
});

describe('月份', () => {
  it('切換與格式檢查', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(isMonthKey('2026-11')).toBe(true);
    expect(isMonthKey('2026-13')).toBe(false);
    expect(isMonthKey('../x')).toBe(false);
  });
});

describe('文案卡片封面＋看影片（12-02）', () => {
  it('封面檔：成片夾 → 送客戶副本 → 審片檔 → 舊片單檔連結；資料夾連結不算', () => {
    expect(captionCoverFileId({ finishedFiles: [{ id: 'F1' }, { id: 'F2' }], reviewFiles: [{ fileId: 'R1' }] })).toBe('F2');
    expect(captionCoverFileId({ clientCopies: [{ id: 'C1' }], reviewFiles: [{ fileId: 'R1' }] })).toBe('C1');
    expect(captionCoverFileId({ reviewFiles: [{ fileId: 'R1' }, { fileId: 'R2' }] })).toBe('R2');
    expect(captionCoverFileId({ url: 'https://drive.google.com/file/d/abc-DEF_1/view?usp=x' })).toBe('abc-DEF_1');
    expect(captionCoverFileId({ url: 'https://drive.google.com/drive/folders/xyz' })).toBeNull();
    expect(captionCoverFileId(null)).toBeNull();
  });

  it('看影片：預覽頁還放得出來才給（R2 還在，或業主還沒通過）', () => {
    expect(captionPreviewToken({ flowStage: 'client_review', reviewFiles: [{ previewToken: 't1', fileId: 'R' }] })).toBe('t1');
    expect(captionPreviewToken({ flowStage: 'to_upload', reviewFiles: [{ previewToken: 't1', r2Key: 'k' }] })).toBe('t1');
    expect(captionPreviewToken({ flowStage: 'ready', reviewFiles: [{ previewToken: 't1', fileId: 'R' }] })).toBeNull();
    expect(captionPreviewToken({ clientApprovedAt: '2026-12-01', reviewFiles: [{ previewToken: 't1' }] })).toBeNull();
    expect(captionPreviewToken({ finishedFiles: [{ id: 'F' }] })).toBeNull();
  });

  it('有封面：片名左邊放小圖；有影片多一顆「看影片」；沒片跟以前一樣', () => {
    const withCover = JSON.stringify(buildCaptionReviewMessage([card({ coverUrl: 'https://x.test/c/tok/cover/a1?f=F', videoUrl: 'https://x.test/v/t1' })]));
    expect(withCover).toContain('"type":"image"');
    expect(withCover).toContain('https://x.test/c/tok/cover/a1?f=F');
    expect(withCover).toContain('▶ 看影片');
    const coverOnly = JSON.stringify(buildCaptionReviewMessage([card({ coverUrl: 'https://x.test/c/tok/cover/a1' })]));
    expect(coverOnly).toContain('"type":"image"');
    expect(coverOnly).not.toContain('看影片');
    const plain = JSON.stringify(buildCaptionReviewMessage([card()]));
    expect(plain).not.toContain('"type":"image"');
    expect(plain).not.toContain('看影片');
  });
});

describe('按 OK 不再替客戶發一句話（12-04）', () => {
  it('OK 按鈕沒有 displayText，只留小助理的確認回覆', () => {
    const m: any = buildCaptionReviewMessage([card()]);
    expect(m.contents.footer.contents[0].action.displayText).toBeUndefined();
  });
});
