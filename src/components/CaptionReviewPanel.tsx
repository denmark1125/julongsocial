import React, { useState } from 'react';
import { CheckSquare, Send, Square, Trash2 } from 'lucide-react';
import { Post } from '../types';
import { CAPTION_STATUS_LABEL, CaptionStatus, canSendCaption, captionStatus } from '../lib/captionReview';
import { diffChangesInContext, diffText } from '../lib/textDiff';
import type { CaptionSendTarget } from './CaptionSendConfirm';
import { addManualFeedback, applyFeedbackAsCaption, removeFeedback, sendCaptionReview } from '../lib/captionReviewClient';

/** 狀態標籤的顏色。跟文案頁業主看到的顏色同一套：橘＝等業主、綠＝確認、紅＝業主要改 */
export const CAPTION_STATUS_STYLE: Record<CaptionStatus, string> = {
  published: 'bg-gray-100 text-gray-500',
  empty: 'bg-gray-100 text-gray-500',
  unsent: 'bg-gray-100 text-gray-600',
  sent: 'bg-amber-50 text-amber-700',
  change_requested: 'bg-rose-50 text-rose-700',
  approved: 'bg-emerald-50 text-emerald-700',
  client_edited: 'bg-emerald-50 text-emerald-700',
  changed_after: 'bg-amber-50 text-amber-700',
};

export function CaptionStatusChip({ post, className = '' }: { post: Post; className?: string }) {
  const s = captionStatus(post);
  return <span className={`inline-block px-2 py-0.5 rounded-lg text-[12px] font-bold whitespace-nowrap ${CAPTION_STATUS_STYLE[s]} ${className}`}>{CAPTION_STATUS_LABEL[s]}</span>;
}

/**
 * 貼文管理表格「客戶確認」那一格（11-18 第二版：使用者嫌勾選框＋色塊＋飛機疊三層很亂）。
 * 只放勾選框＋一行小字狀態；送審的飛機改放「操作」欄，跟複製／編輯／刪除排在一起（CaptionSendIcon）。
 */
/** 一行小字的審文案狀態（表格與手機卡片共用；沒什麼好講的回 null） */
export function CaptionStatusText({ post, showUnsent = true, className = '' }: { post: Post; showUnsent?: boolean; className?: string }) {
  const s = captionStatus(post);
  const cr = post.captionReview || {};
  const line: { text: string; cls: string } | null =
    s === 'sent' ? { text: '等業主確認', cls: 'text-amber-600' }
      : s === 'change_requested' ? { text: '業主要修改', cls: 'text-rose-600' }
        : s === 'changed_after' ? { text: '確認後有改過', cls: 'text-amber-600' }
          : (s === 'approved' || s === 'client_edited') && cr.approvedAt ? { text: `${(cr.approvedByName || '業主').slice(0, 6)} ${mmdd(cr.approvedAt).split(' ')[0]} 確認`, cls: 'text-green-700' }
            : s === 'unsent' && showUnsent ? { text: '未送審', cls: 'text-gray-400' }
              : null;
  return line ? <span className={`text-[12px] font-bold whitespace-nowrap ${line.cls} ${className}`}>{line.text}</span> : null;
}

export function CaptionConfirmCell({ post, onToggle }: { post: Post; onToggle: () => void }) {
  return (
    <div className="flex flex-col items-center gap-1">
      <button aria-label="切換業主審核" onClick={onToggle}>
        {post.clientConfirmed ? <CheckSquare className="text-green-500" size={20} /> : <Square className="text-gray-300" size={20} />}
      </button>
      <CaptionStatusText post={post} />
    </div>
  );
}

/**
 * 「操作」欄的送審飛機（跟複製／編輯／刪除同一排同一種樣式）。
 * 沒文案＝灰色按不了；已發布＝留同寬空白（後面的按鈕每列才對得齊）。
 */
export function CaptionSendIcon({ post, onSend, size = 16 }: { post: Post; onSend: () => void; size?: number }) {
  if (post.status === 'published') return <span aria-hidden className="inline-block p-2"><span className="block" style={{ width: size, height: size }} /></span>;
  if (!canSendCaption(post)) {
    return <span title="先寫文案才能送業主審" className="inline-block p-2 text-gray-300 cursor-not-allowed"><Send size={size} /></span>;
  }
  const s = captionStatus(post);
  const again = !!post.captionReview?.sentAt;
  const urge = s === 'unsent' || s === 'change_requested' || s === 'changed_after';
  return (
    <button type="button" onClick={onSend} aria-label="送業主審文案"
      title={s === 'change_requested' ? '業主要修改：改好後再送一次給業主' : again ? '再送一次給業主審文案' : '送業主審文案'}
      className="relative p-2 text-[#5A5A40] hover:bg-[#5A5A40]/10 rounded-lg transition-colors">
      <Send size={size} />
      {urge && <span className={`absolute top-1 right-1 w-2 h-2 rounded-full ${s === 'unsent' ? 'bg-amber-500' : 'bg-rose-500'}`} />}
    </button>
  );
}

const mmdd = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/**
 * 一筆修改紀錄：上面列「改了哪幾處」（刪掉的紅色刪除線 → 加上的綠底），
 * 下面可展開整篇對照（沒變的字灰色、改的地方標色），不用自己兩篇對著找。
 */
function HistoryItem({ who, at, before, after }: { who: string; at: string; before: string; after: string }) {
  const [full, setFull] = useState(false);
  const parts = diffText(before, after);
  const changes = diffChangesInContext(before, after);
  const del = (t: string) => <span className="bg-rose-50 text-rose-700 line-through decoration-rose-400 rounded px-0.5">{t}</span>;
  const add = (t: string) => <span className="bg-emerald-50 text-emerald-800 font-bold rounded px-0.5">{t}</span>;
  return (
    <div className="bg-white rounded-xl border border-black/5 p-3">
      <div className="text-[12px] text-gray-400">{who}・{at}・{changes.length ? `改了 ${changes.length} 處` : '沒有改字'}</div>
      {changes.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {changes.slice(0, 8).map((c, k) => (
            <li key={k} className="text-[13px] leading-relaxed whitespace-pre-wrap break-words pl-2 border-l-2 border-gray-200">
              {/* 前後文灰色，改的地方：刪掉的紅色刪除線、加上的綠底 */}
              <span className="text-gray-400">{c.pre && `…${c.pre}`}</span>{c.del && del(c.del)}{c.add && add(c.add)}<span className="text-gray-400">{c.post && `${c.post}…`}</span>
            </li>
          ))}
          {changes.length > 8 && <li className="text-[12px] text-gray-400">…還有 {changes.length - 8} 處，請看整篇對照</li>}
        </ul>
      )}
      <button type="button" onClick={() => setFull(v => !v)} className="mt-2 text-[12px] font-bold text-[#5A5A40] underline underline-offset-2">
        {full ? '收起整篇對照' : '看整篇對照'}
      </button>
      {full && (
        <div className="mt-2 text-[13px] text-gray-500 whitespace-pre-wrap break-words leading-relaxed">
          {parts.map((p, k) => p.type === 'same' ? <span key={k}>{p.text}</span> : <React.Fragment key={k}>{p.type === 'del' ? del(p.text) : add(p.text)}</React.Fragment>)}
        </div>
      )}
    </div>
  );
}

/**
 * 貼文上的「業主審文案」區塊（2026-11-16）：狀態、送審、業主意見、修改紀錄。
 * 放在貼文詳情與貼文編輯視窗裡。規格見 src/lib/captionReview.ts。
 *
 * - `unsaved`：編輯視窗裡文案還沒存檔 → 不能送審（送出去的是資料庫裡那一版，會跟畫面上不一樣）。
 * - `onApplyText`：有帶＝「用這段取代文案」只把文字放進編輯視窗的輸入框，由使用者自己按儲存；
 *   沒帶＝直接改資料庫。
 */
export default function CaptionReviewPanel({ post, vendor, unsaved = false, onApplyText }: {
  post: Post;
  /** 要帶整個廠商（名稱＋群組＋是否開放業主審文案），送審視窗才知道會不會真的發給業主 */
  vendor: CaptionSendTarget;
  unsaved?: boolean;
  onApplyText?: (text: string) => void;
}) {
  const [note, setNote] = useState('');
  const cr = post.captionReview || {};
  const status = captionStatus(post);
  const sendable = canSendCaption(post) && !unsaved;
  const feedback = cr.feedback || [];
  const history = cr.history || [];

  return (
    <div className="rounded-2xl border border-black/5 bg-gray-50 p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-bold text-gray-500 whitespace-nowrap">業主審文案</span>
        <CaptionStatusChip post={post} />
        {cr.sentAt && <span className="text-[12px] text-gray-400 whitespace-nowrap">送審 {mmdd(cr.sentAt)}{(cr.sendCount || 1) > 1 ? `・第 ${cr.sendCount} 次` : ''}</span>}
        {post.clientConfirmed && cr.approvedAt && <span className="text-[12px] text-gray-400 whitespace-nowrap">{cr.approvedByName || '業主'} {mmdd(cr.approvedAt)} 確認</span>}
      </div>

      {status === 'changed_after' && <p className="text-[13px] text-amber-700">業主確認之後文案有再改過。小改不用重送；改了意思請再送一次。</p>}
      {unsaved && <p className="text-[13px] text-gray-500">文案有改動，請先按儲存再送審。</p>}

      {post.status !== 'published' && (
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={!sendable} onClick={() => void sendCaptionReview([post], vendor)}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-[14px] font-bold bg-[#5A5A40] text-white disabled:opacity-40 whitespace-nowrap">
            <Send size={14} /> {cr.sentAt ? '再送一次給業主' : '送業主審文案'}
          </button>
        </div>
      )}

      {feedback.length > 0 && (
        <div className="space-y-2">
          <div className="text-[13px] font-bold text-rose-700">業主意見</div>
          {feedback.map((f, i) => (
            <div key={`${f.at}-${i}`} className="bg-white rounded-xl border border-black/5 p-3">
              <div className="text-[12px] text-gray-400">{f.byName}・{mmdd(f.at)}</div>
              <div className="text-[14px] whitespace-pre-wrap break-words mt-1">{f.text}</div>
              {post.status !== 'published' && (
                <div className="flex flex-wrap gap-3 mt-2">
                  <button type="button" className="text-[13px] font-bold text-[#5A5A40] underline underline-offset-2 whitespace-nowrap"
                    onClick={() => {
                      if (!window.confirm('用業主這段文字取代整篇文案嗎？（原本的文案會留在修改紀錄）')) return;
                      if (onApplyText) onApplyText(f.text); else void applyFeedbackAsCaption(post, f.text);
                    }}>
                    用這段取代文案
                  </button>
                  <button type="button" className="inline-flex items-center gap-1 text-[13px] text-gray-400 whitespace-nowrap"
                    onClick={() => { if (window.confirm('刪除這則意見？')) void removeFeedback(post, f); }}>
                    <Trash2 size={12} /> 刪除
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {post.status !== 'published' && (
        <div className="flex gap-2">
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="業主在群組直接講的意見，可以貼在這裡留紀錄"
            className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-white border border-black/10 text-[14px]" />
          <button type="button" disabled={!note.trim()} onClick={() => { void addManualFeedback(post, note); setNote(''); }}
            className="px-3 py-2 rounded-xl text-[14px] font-bold bg-white border border-black/10 text-gray-600 disabled:opacity-40 whitespace-nowrap">
            貼上
          </button>
        </div>
      )}

      {history.length > 0 && (
        <details>
          <summary className="text-[13px] font-bold text-gray-500 cursor-pointer">修改紀錄（{history.length}）</summary>
          <div className="space-y-2 mt-2">
            {/* 11-19 使用者：要看得出改了哪裡 → 跟「下一版」逐字比對，刪掉的紅色刪除線、加上的綠底 */}
            {history.map((h, i) => ({ h, after: h.after ?? (i + 1 < history.length ? history[i + 1].before : String(post.content || '')) }))
              .reverse().map(({ h, after }, i) => <React.Fragment key={`${h.at}-${i}`}><HistoryItem who={h.by === 'client' ? '業主改字' : `${h.byName || '小編'}套用業主意見`} at={mmdd(h.at)} before={h.before || ''} after={after} /></React.Fragment>)}
          </div>
        </details>
      )}
    </div>
  );
}
