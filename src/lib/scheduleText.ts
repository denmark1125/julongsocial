/**
 * 「複製排程文字」（2026-12-08，不用 PM 也能跑 ⑤）。
 * PM 以前每月手打一份排程貼到客戶群組的 LINE 記事本；LINE 不讓機器人寫記事本，
 * 所以系統產生一模一樣格式的文字，同事按一下複製、自己貼上。
 *
 * 使用者定的規則（12-08）：
 * - 一次列一整個月份（例：12 月），發布了沒都列
 * - 片名用素材檔名，截固定字數；這篇還沒掛片才用排程標題
 * - 狀態：已發布 ✅已發布／沒片 🔸約時間拍畫面／待剪或客戶要改 🔥剪輯中／剪好了 🔹剪輯完畢
 * - 下面列「剪輯完畢待發布影片」：剪好、還沒被任何一篇排走的片
 * - 不要備註欄
 */
import { deriveFlowStage, type Asset, type Post } from '../types';
import { buildPostIndex, isAssetSelectable } from './vendorStatus';

export const SCHEDULE_TITLE_MAX = 15; // 片名最多幾個字，超過截斷加「…」

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

type PostLike = Pick<Post, 'id' | 'vendorId' | 'scheduledAt' | 'title' | 'status'> & Partial<Pick<Post, 'assetId'>>;
type AssetLike = Pick<Asset, 'id' | 'vendorId' | 'title' | 'status' | 'usedInPostId' | 'voidedAt'>
  & Partial<Pick<Asset, 'type' | 'stage' | 'approved' | 'flowStage' | 'plannedPostId' | 'createdAt'>>;

export function clipTitle(t: string, max = SCHEDULE_TITLE_MAX): string {
  const chars = Array.from(String(t || '').replace(/\s+/g, ' ').trim());
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function dayLabel(scheduledAt: string): string {
  const [y, m, d] = scheduledAt.slice(0, 10).split('-').map(Number);
  return `${m}/${String(d).padStart(2, '0')}(${WEEK[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
}

const isFinishedFlow = (a: AssetLike) => ['client_review', 'to_upload', 'ready'].includes(deriveFlowStage(a as any));

/** 這篇掛的片：貼文直接掛的，或「排上片日」指到這篇的 */
function assetForPost(p: PostLike, assets: AssetLike[]): AssetLike | null {
  if (p.assetId && p.assetId !== 'to_be_added') {
    const a = assets.find(x => x.id === p.assetId && !x.voidedAt);
    if (a) return a;
  }
  return assets.find(x => x.plannedPostId === p.id && !x.voidedAt) || null;
}

export function statusMark(p: PostLike, a: AssetLike | null): string {
  if (p.status === 'published') return '✅已發布';
  if (!a) return '🔸約時間拍畫面';
  return isFinishedFlow(a) ? '🔹剪輯完畢' : '🔥剪輯中';
}

/**
 * 某個 IP 某個月份的排程文字。
 * posts / assets 可以直接丟全部（這裡會照 vendorId、月份篩）；allPosts 用來判斷片有沒有被排走（含別的月份）。
 */
export function buildScheduleText(opts: {
  vendorId: string;
  month: string; // YYYY-MM
  posts: PostLike[];
  assets: AssetLike[];
}): string {
  const { vendorId, month } = opts;
  const vendorPosts = opts.posts.filter(p => p.vendorId === vendorId);
  const vendorAssets = opts.assets.filter(a => a.vendorId === vendorId);
  const monthPosts = vendorPosts
    .filter(p => String(p.scheduledAt || '').startsWith(month))
    .sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt)));

  const lines: string[] = [`➤ ${Number(month.slice(5, 7))}月排程`];
  if (!monthPosts.length) lines.push('（本月尚無排程）');
  for (const p of monthPosts) {
    const a = assetForPost(p, vendorAssets);
    lines.push(`${dayLabel(String(p.scheduledAt))} ${clipTitle(a?.title || p.title || '未命名')} ${statusMark(p, a)}`);
  }

  // 剪好、還沒被任何一篇排走的片（掛在草稿上也算被排走，跟排程選單同一條判斷）
  const index = buildPostIndex(vendorPosts as any);
  // 「排上片日」指到某篇（那篇還在）＝已經排走
  const planned = new Set(vendorAssets.filter(a => a.plannedPostId && index.allPostIds.has(a.plannedPostId)).map(a => a.id));
  const waiting = vendorAssets
    .filter(a => (a.type ?? 'video') === 'video' && isAssetSelectable(a as any, index) && !planned.has(a.id) && isFinishedFlow(a))
    .sort((x, y) => String(x.createdAt || '').localeCompare(String(y.createdAt || '')));
  if (waiting.length) {
    lines.push('', '➤ 剪輯完畢待發布影片：');
    waiting.forEach((a, i) => lines.push(`${i + 1}. ${clipTitle(a.title || '未命名')}`));
  }
  return lines.join('\n');
}
