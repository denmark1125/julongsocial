/**
 * 業主審文案（2026-11-16 使用者要求）。
 *
 * 流程：片出來 → 小編在貼文寫文案 → 按「送業主審文案」→ 客戶 LINE 群組收到卡片（全文＋兩顆按鈕）
 *      → 業主按「文案 OK」＝ posts.clientConfirmed=true；按「要修改」＝接著在群組打字，系統收成「業主意見」。
 *      願意點連結的業主另有客戶端 /c/<代碼>（src/client/）：上片行事曆、五站進度、審片、確認／修改文案。
 * 所有 IP 同一張卡片、同一個流程，不做特例。
 *
 * ⚠️ 純函式、不 import 任何東西：server.ts 在 Vercel 原生 ESM 下載入，lib 裡沒寫 .js 的 import 會整支掛掉。
 * ⚠️ 業主在 LINE 打的字**不會自動蓋掉文案**：可能是整篇新文案，也可能只是「第二行改成…」，系統分不出來。
 *    一律存成意見（captionReview.feedback），由小編決定要不要套用。
 * ⚠️ 「業主確認了沒」的唯一來源仍然是 posts.clientConfirmed（發布擋關、發布稽核都看它），
 *    這裡的 captionReview 只是補充「怎麼確認的、有沒有意見」，不要另外發明第二個確認欄位。
 */

export interface CaptionFeedback {
  at: string;
  byName: string;
  text: string;
  /** line＝業主按「要修改」後在群組打的；manual＝小編手動貼上的 */
  via: 'line' | 'manual';
}

export interface CaptionHistoryEntry {
  at: string;
  by: 'client' | 'staff';
  byName?: string;
  /** 改之前的文案 */
  before: string;
  /** 改之後的文案（11-19 起才有；舊紀錄用下一筆的 before／目前文案推） */
  after?: string;
}

export interface CaptionReview {
  sentAt?: string;
  sentByUid?: string;
  sentByName?: string;
  /** 第幾次送審（第 2 次起卡片標「修改版」） */
  sendCount?: number;
  approvedAt?: string;
  /** line＝LINE 卡片按鈕；page＝文案頁按鈕；page_edit＝業主在文案頁改字後存檔 */
  approvedVia?: 'line' | 'page' | 'page_edit';
  approvedByName?: string;
  /** 業主確認當下的文案，用來判斷「確認後小編有沒有再改」 */
  approvedContent?: string;
  changeRequestedAt?: string;
  changeRequestedByName?: string;
  feedback?: CaptionFeedback[];
  history?: CaptionHistoryEntry[];
}

export type CaptionStatus =
  | 'published' | 'empty' | 'unsent' | 'sent' | 'change_requested'
  | 'approved' | 'client_edited' | 'changed_after';

interface PostLike {
  id?: string;
  title?: string;
  content?: string;
  status?: string;
  scheduledAt?: string;
  platforms?: string[];
  clientConfirmed?: boolean;
  captionReview?: CaptionReview;
}

/** 這篇文案現在在哪一步。小編端的標籤與文案頁的顏色都從這裡來 */
export function captionStatus(p: PostLike): CaptionStatus {
  if (p.status === 'published') return 'published';
  if (!String(p.content || '').trim()) return 'empty';
  const cr = p.captionReview || {};
  if (p.clientConfirmed) {
    if (cr.approvedContent != null && cr.approvedContent !== (p.content || '')) return 'changed_after';
    return cr.approvedVia === 'page_edit' ? 'client_edited' : 'approved';
  }
  if (cr.changeRequestedAt && (!cr.sentAt || cr.changeRequestedAt >= cr.sentAt)) return 'change_requested';
  return cr.sentAt ? 'sent' : 'unsent';
}

/** 小編端看的標籤 */
export const CAPTION_STATUS_LABEL: Record<CaptionStatus, string> = {
  published: '已發布',
  empty: '還沒寫文案',
  unsent: '未送審',
  sent: '已送審・等業主',
  change_requested: '業主要修改',
  approved: '業主已確認',
  client_edited: '業主已改字並確認',
  changed_after: '確認後有改過',
};

/** 可以送審嗎：有文案、還沒發布 */
export function canSendCaption(p: PostLike): boolean {
  return p.status !== 'published' && !!String(p.content || '').trim();
}

/** IG 文案上限 */
export const CAPTION_MAX_LEN = 2200;
/**
 * 卡片一律放文案全文、不截斷（11-18 使用者：業主審的就是全文，不能叫他另外開網頁）。
 * 2,200 字一張約 7KB，遠低於單張 30KB；多篇時一則 carousel 的 50KB 裝不下就拆成好幾則（同一次推播最多 5 則）。
 */
const CAROUSEL_MAX_BYTES = 45_000;
/** LINE clipboard 動作的 clipboardText 上限（字元） */
const LINE_CLIPBOARD_MAX = 1000;
// LINE 一次推播最多 5 則；測試模式前面會多一則「［測試］…」，所以卡片最多 4 則
const PUSH_MESSAGES_MAX = 4;
/** LINE carousel 一則最多 12 張 */
export const CAPTION_CARDS_MAX = 12;

const BRAND = '#5A5A40';
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

/** '2026-11-14T20:00' → '11/14（六）20:00'；沒排時間的回空字串。scheduledAt 是台灣時間的字面值，不做時區換算 */
export function captionDateLabel(scheduledAt?: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(String(scheduledAt || ''));
  if (!m) return '';
  const dow = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return `${Number(m[2])}/${Number(m[3])}（${WEEK[dow]}）${m[4] ? `${m[4]}:${m[5]}` : ''}`;
}

/* ───────────── LINE 按鈕（postback） ───────────── */

export type CaptionPostback = { action: 'ok' | 'fix'; postId: string };

export const captionPostbackData = (action: 'ok' | 'fix', postId: string) => `cap=${action}&p=${postId}`;

export function parseCaptionPostback(data: unknown): CaptionPostback | null {
  const m = /^cap=(ok|fix)&p=([A-Za-z0-9_-]{1,64})$/.exec(String(data || ''));
  return m ? { action: m[1] as 'ok' | 'fix', postId: m[2] } : null;
}

/* ───────────── LINE 卡片 ───────────── */

export interface CaptionCardInfo {
  postId: string;
  vendorName: string;
  title: string;
  content: string;
  scheduledAt?: string;
  platforms?: string[];
  /** 第幾次送審 */
  sendCount?: number;
  /** 文案頁上這一篇的網址 */
  pageUrl: string;
  /** 影片封面小圖（有掛片、雲端已產好縮圖才有）。12-02：業主靠封面認是哪支片 */
  coverUrl?: string;
  /** 「看影片」按鈕（只有審片預覽頁還放得出來時才有） */
  videoUrl?: string;
}

/**
 * 這支片拿來當封面的雲端檔：成片夾的檔 → 送客戶夾的副本 → 最新一版審片檔 → 舊片的單一檔案連結。
 * 優先序跟 src/lib/finishedLink.ts 一樣（那支在瀏覽器跑，這支給後端）。
 */
export function captionCoverFileId(a: any): string | null {
  if (!a) return null;
  const last = (xs: any[] | undefined) => (Array.isArray(xs) && xs.length ? xs[xs.length - 1] : null);
  const id = last(a.finishedFiles)?.id || last(a.clientCopies)?.id || last(a.reviewFiles)?.fileId
    || String(a.url || '').match(/drive\.google\.com\/file\/d\/([\w-]+)/)?.[1];
  return id ? String(id) : null;
}

/**
 * 「看影片」：審片預覽頁 /v/<代碼> 還能播才給。
 * 預覽頁播的是 R2 那份（片定案上傳雲端就刪）或審核區的檔（業主通過就關掉公開連結），
 * 所以 R2 還在、或業主還沒通過，才放得出來；其他情況只放封面，不給一顆點了看不到的按鈕。
 */
export function captionPreviewToken(a: any): string | null {
  const rev = Array.isArray(a?.reviewFiles) && a.reviewFiles.length ? a.reviewFiles[a.reviewFiles.length - 1] : null;
  if (!rev?.previewToken) return null;
  const approved = !!a.clientApprovedAt || ['to_upload', 'ready'].includes(String(a.flowStage || ''));
  return rev.r2Key || !approved ? String(rev.previewToken) : null;
}

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);

function captionBubble(info: CaptionCardInfo) {
  const when = captionDateLabel(info.scheduledAt);
  // 時間是「預計」：文案確認之後才會排程發布（11-18 使用者：寫「20:00 發布」像已經定了）
  const sub = [when ? `預計 ${when} 上片` : '上片日未定', (info.platforms || []).join('／')].filter(Boolean).join('・');
  const full = String(info.content || '').trim();
  return {
    type: 'bubble',
    size: 'mega',
    // 11-19：文案放進淺米色底框跟說明分開；標題列拿掉 emoji（按鈕的 ✅ 保留，見 footer）
    header: {
      type: 'box', layout: 'vertical', backgroundColor: BRAND, paddingAll: '18px', paddingBottom: '16px',
      contents: [
        { type: 'text', text: `${info.vendorName || ''}｜文案確認${(info.sendCount || 1) > 1 ? '（修改版）' : ''}`, color: '#FFFFFF', weight: 'bold', size: 'md', wrap: true },
        { type: 'text', text: sub, color: '#DCDACB', size: 'sm', margin: 'sm', wrap: true },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', paddingAll: '18px', paddingBottom: '8px',
      contents: [
        // 有封面：左邊小圖、右邊片名（業主靠封面認片，12-02）；沒片就跟以前一樣只有片名
        info.coverUrl
          ? { type: 'box', layout: 'horizontal', spacing: 'lg', contents: [
              { type: 'box', layout: 'vertical', width: '84px', flex: 0, cornerRadius: '8px', backgroundColor: '#E8E6DC',
                contents: [{ type: 'image', url: info.coverUrl, size: 'full', aspectRatio: '3:4', aspectMode: 'cover',
                  ...(info.videoUrl ? { action: { type: 'uri', label: '看影片', uri: info.videoUrl } } : {}) }] },
              { type: 'text', text: info.title || '(未命名)', weight: 'bold', size: 'lg', wrap: true, color: '#1F1F1A', gravity: 'center', flex: 1 },
            ] }
          : { type: 'text', text: info.title || '(未命名)', weight: 'bold', size: 'lg', wrap: true, color: '#1F1F1A' },
        { type: 'box', layout: 'vertical', margin: 'lg', backgroundColor: '#F6F5EF', cornerRadius: '10px', paddingAll: '14px',
          contents: [{ type: 'text', text: full, size: 'md', color: '#33332B', wrap: true, lineSpacing: '6px' }] },
        { type: 'text', text: '文案確認後，我們才會排程發布。要改字或留言，請按「我要修改」到網頁上操作。', size: 'xs', color: '#8A8A7A', wrap: true, margin: 'lg' },
      ],
    },
    // 按鈕維持 LINE 原生樣式＋圖示（11-19 使用者：自己畫的橄欖綠色塊看不清楚，舊的綠色＋✅ 比較清楚）
    footer: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        { type: 'button', style: 'primary', color: '#2F9E5B', height: 'sm',
          action: { type: 'postback', label: '✅ 文案確認，可以發布', data: captionPostbackData('ok', info.postId) } }, // 12-04 拿掉 displayText：客戶一按群組就多一句「文案 OK…」，跟小助理的確認回覆重複；只留系統真的記下才發的那則
        // 改文案一律到網頁（11-18 使用者：LINE 卡片的字不能複製；「按要修改後 10 分鐘內的話收成意見」業主跟別人聊天會錯亂）
        { type: 'button', style: 'secondary', height: 'sm',
          action: { type: 'uri', label: '✏️ 我要修改（改字或留言）', uri: info.pageUrl } },
        // 12-08：業主（縈寶）會把文案貼到自己的貼文，但卡片上的字不能長按複製 → 給一顆「複製文案」。
        // LINE 複製按鈕上限 1,000 字、超過整則推播會被拒（且電腦版 LINE 不支援複製按鈕），
        // 所以太長的改開網頁，網頁上文案框右上角有「複製」
        ...(!full ? [] : [full.length <= LINE_CLIPBOARD_MAX
          ? { type: 'button', style: 'link', height: 'sm',
              action: { type: 'clipboard', label: '📋 複製文案', clipboardText: full } }
          : { type: 'button', style: 'link', height: 'sm',
              action: { type: 'uri', label: '📋 複製文案（開網頁）', uri: info.pageUrl } }]),
        ...(info.videoUrl ? [{ type: 'button', style: 'link', height: 'sm',
          action: { type: 'uri', label: '▶ 看影片', uri: info.videoUrl } }] : []),
      ],
    },
  };
}

/**
 * 一篇＝一張卡；多篇＝左右滑。全文不截斷，所以一則 carousel 裝不下（50KB）時拆成好幾則，
 * 一次推播送出（最多 5 則、只扣一次額度）。超過 12 篇的呼叫端要先切。
 */
export function buildCaptionReviewMessages(items: CaptionCardInfo[]) {
  const list = items.slice(0, CAPTION_CARDS_MAX);
  if (!list.length) return [];
  const enc = new TextEncoder();
  const bubbles = list.map(i => { const b = captionBubble(i); return { info: i, b, size: enc.encode(JSON.stringify(b)).length }; });
  const groups: typeof bubbles[] = [];
  for (const x of bubbles) {
    const g = groups[groups.length - 1];
    if (g && g.reduce((n, y) => n + y.size, 0) + x.size <= CAROUSEL_MAX_BYTES) g.push(x); else groups.push([x]);
  }
  const total = list.length;
  return groups.slice(0, PUSH_MESSAGES_MAX).map(g => g.length === 1
    ? { type: 'flex', altText: clip(`文案確認：${g[0].info.vendorName}｜${g[0].info.title}`, 300), contents: g[0].b }
    : { type: 'flex', altText: clip(`文案確認：${g[0].info.vendorName} ${total} 篇，請左右滑逐篇確認`, 300), contents: { type: 'carousel', contents: g.map(x => x.b) } });
}

/** 舊介面：只回第一則（測試與單篇用） */
export function buildCaptionReviewMessage(items: CaptionCardInfo[]) {
  return buildCaptionReviewMessages(items)[0] || null;
}

/** 業主按完按鈕後機器人在群組回的那句（回覆不扣額度） */
export function captionReplyText(kind: 'ok' | 'already' | 'fix' | 'received' | 'published' | 'gone' | 'wrong_group', p?: PostLike): string {
  const name = p ? `${captionDateLabel(p.scheduledAt) ? `${captionDateLabel(p.scheduledAt)} ` : ''}《${clip(p.title || '未命名', 30)}》` : '';
  switch (kind) {
    case 'ok': return `${name}文案已確認，謝謝！我們會依排程發布。`;
    case 'already': return `${name}文案先前已經確認過了，謝謝！`;
    // 舊卡片（11-18 以前送的）還有「要修改」按鈕：改成請業主開網頁改，不再收群組訊息
    case 'fix': return `好的！${name}請點卡片下方的「開啟客戶端」，在網頁上直接改字或留言給我們，這樣才不會漏掉。`;
    case 'received': return '收到，已轉給小編，改好會再傳一次給您確認。';
    case 'published': return `${name}已經發布了，要調整請直接告訴我們。`;
    case 'gone': return '這篇貼文已經不在排程裡了，請直接告訴我們要確認哪一篇。';
    case 'wrong_group': return '這張卡片不是這個群組的，按鈕在這裡沒有作用。';
  }
}

/* ───────────── 月份（客戶端 /c/<代碼>?m=YYYY-MM 用）───────────── */

export const shiftMonth = (ym: string, delta: number) => {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

export const isMonthKey = (s: unknown): s is string => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));
