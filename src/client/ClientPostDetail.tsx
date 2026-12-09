import React, { useEffect, useRef, useState } from 'react';
import { Copy, ExternalLink, MessageSquare, PenLine, X } from 'lucide-react';
import { VideoSteps } from '../components/VideoProgressSteps';
import { CAPTION_MAX_LEN } from '../lib/captionReview';
import { ClientPost, clientDayLabel } from '../lib/clientPortal';
import { ACTION, StagePill, hhmm, stageOf } from './shared';

/**
 * 單篇詳情：五站進度、審片、文案。業主能做的三件事都在這裡——
 * 審片通過、文案 OK、改文案（存檔即視為確認；改之前的版本伺服器會留底並通知小編）。
 * 影片要修改不在這裡填，請業主回 LINE 群組講（使用者 11-16 這一版不做意見欄）。
 */
export default function ClientPostDetail({ post, act, onClose, tiktokUrl = '' }: {
  post: ClientPost;
  /** 這個 IP 的 TikTok 帳號首頁（TikTok 拿不到單篇網址，11-18 改連首頁） */
  tiktokUrl?: string;
  /** 送出動作；成功後上層會重新抓資料 */
  act: (path: string, body: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(post.caption);
  const [videoBroken, setVideoBroken] = useState(false);
  // 留言給小編（11-18：取代 LINE「要修改後 10 分鐘內打字」）
  const [commenting, setCommenting] = useState(false);
  const [comment, setComment] = useState('');
  const [copied, setCopied] = useState(false);
  const copyCaption = async () => {
    try { await navigator.clipboard.writeText(post.caption); setCopied(true); window.setTimeout(() => setCopied(false), 2000); }
    catch { window.alert('這支手機不能直接複製，請長按文字選取'); }
  };

  // 開著詳情時背景不要跟著捲（iPhone 上手指在面板外滑會捲到後面的清單）
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  // 改字時鍵盤會蓋住畫面下半（iPhone／LINE 內建瀏覽器不會自己縮畫面）：
  // 面板高度跟著「鍵盤以外看得到的高度」走，底部的「改好了」按鈕才會貼在鍵盤上方
  // （12-09 業主反映改完文案找不到按鈕）
  const [viewH, setViewH] = useState<number | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!editing || !vv) { setViewH(null); return; }
    // 只有鍵盤真的蓋住一截才調（電腦版視窗不動）
    const sync = () => {
      const covered = window.innerHeight - vv.height > 80;
      setViewH(covered ? vv.height : null);
      if (covered) window.scrollTo(0, 0);
    };
    sync();
    vv.addEventListener('resize', sync);
    return () => vv.removeEventListener('resize', sync);
  }, [editing]);

  // 文字框跟著內容長高，不要框裡面再捲一層（捲到哪裡都看不到底）
  const draftRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = draftRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 4}px`;
  }, [draft, editing]);
  const startEdit = () => { setDraft(post.caption); setCommenting(false); setEditing(true); };
  const draftChanged = draft.trim() !== post.caption.trim();
  // 送出後原地說一聲「收到了」，不然業主不知道到底有沒有存進去
  const [justSaved, setJustSaved] = useState(false);
  const saveDraft = async () => {
    if (await run('edit', '/edit', { postId: post.id, content: draft.trim() })) setJustSaved(true);
  };
  const s = stageOf(post);
  // TikTok 一律連帳號首頁，不放單篇（小編手貼的單篇網址常失效，業主點不開會一直問）
  const showTikTok = post.status === 'published' && post.platforms.includes('TikTok') && !!tiktokUrl;
  const postLinks = post.links.filter(l => l.pf !== 'TikTok');
  const day = clientDayLabel(post.scheduledAt.slice(0, 10)) || '上片日未定';

  const run = async (name: string, path: string, body: Record<string, unknown>, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return false;
    setBusy(name);
    try {
      await act(path, body);
      setEditing(false);
      setCommenting(false);
      setComment('');
      return true;
    } catch (e: any) {
      window.alert(`${e?.message || '送出失敗'}，請再試一次或在 LINE 群組告訴我們`);
      return false;
    } finally {
      setBusy('');
    }
  };

  const sectionTitle = 'text-[15px] font-bold text-gray-500 mb-2 tracking-wide';
  const btn = 'flex-1 py-3 rounded-lg text-[18px] font-bold whitespace-nowrap disabled:opacity-50 transition-colors';

  const captionWaiting = post.captionState === 'waiting' && post.status !== 'published';
  // 文案在等業主時排第一、加框（11-18 使用者：文案審核是最重要的，要明顯）
  const captionSection = (
          <section className={captionWaiting ? 'rounded-xl border-2 border-[#5A5A40] bg-[#5A5A40]/[0.03] p-4 -mx-1' : ''}>
            {captionWaiting ? (
              <div className="mb-3">
                <div className="flex items-center gap-2 text-[19px] font-bold text-[#5A5A40]"><PenLine size={18} />文案等您確認</div>
                <p className="text-[16px] text-gray-600 mt-1">沒問題請按「文案 OK」；要改可以按「我要修改」自己改字（存檔就算確認），或按「請我們代為修改」，寫下要改的地方。</p>
              </div>
            ) : <div className={sectionTitle}>文案</div>}
            {post.captionState === 'preparing' ? (
              <p className="text-[17px] text-gray-400 bg-[#F7F7F3] border border-[#ECEAE1] rounded-lg p-4">文案準備中，寫好會傳給您確認。</p>
            ) : !post.caption.trim() ? (
              // 已發布但系統裡沒記文案（11-16 正式資料 CWORKS 一篇），不要秀一個空白框
              <p className="text-[17px] text-gray-400 bg-[#F7F7F3] border border-[#ECEAE1] rounded-lg p-4">這篇沒有記錄文案。</p>
            ) : editing ? (
              <>
                <p className="flex items-center gap-1.5 text-[16px] font-bold text-[#5A5A40] mb-2"><PenLine size={16} />直接在框裡改字，改好按下方「送出」</p>
                <textarea ref={draftRef} value={draft} onChange={e => setDraft(e.target.value)} maxLength={CAPTION_MAX_LEN} rows={6} autoFocus
                  className="w-full rounded-lg border-2 border-[#5A5A40] p-4 text-[18px] leading-relaxed resize-none overflow-hidden" />
                <div className="text-right text-[15px] text-gray-400">{draft.length}／{CAPTION_MAX_LEN}</div>
              </>
            ) : (
              <>
                <div className="relative">
                  <div className="text-[18px] leading-relaxed whitespace-pre-wrap break-words bg-[#F7F7F3] border border-[#ECEAE1] rounded-lg p-4 pr-20 select-text">{post.caption}</div>
                  <button type="button" onClick={copyCaption}
                    className="absolute top-2 right-2 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-white border border-[#E4E2D8] text-[15px] font-bold text-gray-600 hover:bg-[#FAFAF7] whitespace-nowrap">
                    <Copy size={13} /> {copied ? '已複製' : '複製'}
                  </button>
                </div>
                {post.captionState === 'revising' && (
                  <p className="text-[16px] font-bold text-gray-600 bg-[#F7F7F3] rounded-lg px-3 py-2.5 mt-3">已收到您的意見，我們修改好會再傳給您確認。</p>
                )}
                {post.captionState === 'waiting' && (
                  <div className="flex gap-3 mt-3">
                    <button type="button" disabled={!!busy} className={`${btn} ${ACTION.primary}`}
                      onClick={() => run('ok', '/approve', { postId: post.id }, '確定這篇文案沒問題嗎？')}>
                      {busy === 'ok' ? '送出中…' : '文案 OK'}
                    </button>
                    <button type="button" disabled={!!busy} className={`${btn} ${ACTION.secondary}`} onClick={startEdit}>我要修改</button>
                  </div>
                )}
                {post.captionState === 'approved' && (
                  <div className="mt-3">
                    <div className="text-[16px] font-bold text-[#5A5A40] whitespace-nowrap">{justSaved ? '✓ 已收到您改好的文案，會照這版發布' : post.editedAfterApproval ? '✓ 您已確認・之後我們有微調文字' : '✓ 您已確認'}</div>
                    <button type="button" disabled={!!busy} className={`${btn} ${ACTION.secondary} w-full mt-2 inline-flex items-center justify-center gap-1.5`} onClick={startEdit}>
                      <PenLine size={17} />自己修改文案
                    </button>
                  </div>
                )}
                {/* 不想自己動手改字：留言告訴小編要改哪裡（記在這一篇上，不會跟群組聊天混在一起） */}
                {commenting ? (
                  <div className="mt-4 rounded-lg border border-[#E4E2D8] p-3">
                    <div className="text-[16px] font-bold text-gray-700 mb-2">請寫下要修改的地方，我們改好會再請您確認</div>
                    <textarea value={comment} onChange={e => setComment(e.target.value)} maxLength={2000} rows={4} autoFocus
                      placeholder="例如：第二段的價格改成 39,900；最後一句拿掉"
                      className="w-full rounded-lg border-2 border-[#5A5A40] p-3 text-[18px] leading-relaxed" />
                    <div className="flex gap-3 mt-2">
                      <button type="button" disabled={!!busy || !comment.trim()} className={`${btn} ${ACTION.primary}`}
                        onClick={() => run('comment', '/comment', { postId: post.id, text: comment.trim() })}>
                        {busy === 'comment' ? '送出中…' : '送出修改意見'}
                      </button>
                      <button type="button" disabled={!!busy} className={`${btn} ${ACTION.secondary}`} onClick={() => { setCommenting(false); setComment(''); }}>取消</button>
                    </div>
                  </div>
                ) : (post.captionState === 'waiting' || post.captionState === 'revising' || post.captionState === 'approved') && (
                  <button type="button" onClick={() => setCommenting(true)}
                    className="mt-3 inline-flex items-center gap-1.5 text-[16px] font-bold text-[#5A5A40] underline underline-offset-2">
                    <MessageSquare size={15} /> {post.captionState === 'revising' ? '補充修改意見' : post.captionState === 'approved' ? '還有想調整的地方' : '請我們代為修改'}
                  </button>
                )}
              </>
            )}
          </section>
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-end md:items-center justify-center md:p-6" onClick={onClose}>
      {/* 手機：從頂部下方 12px 開始、固定撐滿（11-19 使用者：LINE 內建瀏覽器上下各有工具列，92% 高度看起來從畫面一半才開始，很怪）；
          電腦維持置中視窗 */}
      <div className="bg-white w-full md:max-w-xl rounded-t-2xl md:rounded-2xl h-[calc(100dvh-0.75rem)] md:h-auto md:max-h-[92dvh] flex flex-col overflow-hidden"
        style={viewH ? { height: viewH - 12, maxHeight: viewH - 12, marginBottom: Math.max(0, window.innerHeight - viewH) } : undefined}
        onClick={e => e.stopPropagation()}>
        <div className="shrink-0 px-5 pt-5 pb-4 border-b border-[#E4E2D8]">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-[16px] text-gray-500 whitespace-nowrap">{day} {hhmm(post)}{post.platforms.length ? `・${post.platforms.join('／')}` : ''}</div>
              <h2 className="text-[22px] font-bold leading-snug mt-1 break-words">{post.title || '（未命名）'}</h2>
            </div>
            <button type="button" onClick={onClose} aria-label="關閉" className="shrink-0 p-2 -m-1 rounded-full text-gray-400 hover:bg-black/5"><X size={22} /></button>
          </div>
          <div className="mt-4"><VideoSteps current={s.current} /></div>
          <div className="mt-3"><StagePill post={post} /></div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-5 space-y-6 pb-[calc(1.25rem+env(safe-area-inset-bottom))]">
          {captionWaiting && captionSection}
          {post.video && (
            <section>
              <div className={sectionTitle}>影片{post.video.version > 1 ? `（第 ${post.video.version} 版）` : ''}</div>
              <div className="rounded-lg overflow-hidden bg-black mx-auto aspect-[9/16] max-h-[46vh]">
                {post.video.kind === 'r2'
                  // 播放網址 6 小時後失效（R2 簽名）：頁面開著放太久再按播放會失敗，請業主重新整理
                  ? (videoBroken
                    ? <div className="w-full h-full flex items-center justify-center p-6 text-center text-white/80 text-[17px]">影片暫時播不出來，請重新整理這一頁再試一次</div>
                    : <video controls playsInline preload="metadata" src={post.video.url} onError={() => setVideoBroken(true)} className="w-full h-full object-contain bg-black" />)
                  : <iframe src={post.video.url} allow="autoplay; fullscreen" allowFullScreen className="w-full h-full border-0" title="影片預覽" />}
              </div>
              <div className="flex gap-3 mt-3">
                <button type="button" disabled={!!busy} className={`${btn} ${ACTION.primary}`}
                  onClick={() => run('video', '/video-approve', { assetId: post.video!.assetId }, '確定這支影片審核通過嗎？')}>
                  {busy === 'video' ? '送出中…' : '影片審核通過'}
                </button>
              </div>
              <p className="text-[16px] text-gray-500 mt-2">影片要修改的地方，請直接在 LINE 群組告訴我們。</p>
            </section>
          )}

          {/* 等業主審片、但系統裡沒有審片檔：舊流程是剪輯師直接把片丟到 LINE 群組（11-16 正式資料大發超哥 3 支）。
              不能叫業主看一個不存在的播放器，也不能讓他沒看片就按通過 */}
          {!post.video && post.flow === 'client_review' && post.status !== 'published' && (
            <section>
              <div className={sectionTitle}>影片</div>
              <p className="text-[17px] text-gray-600 bg-[#F7F7F3] border border-[#ECEAE1] rounded-lg p-4">這支影片已在 LINE 群組傳給您，看完請直接在群組回覆我們。</p>
            </section>
          )}

          {!captionWaiting && captionSection}

          {(postLinks.length > 0 || showTikTok) && (
            <section>
              <div className={sectionTitle}>已發布</div>
              <div className="flex flex-wrap gap-2">
                {postLinks.map(l => (
                  <a key={l.pf} href={l.url} target="_blank" rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-[#5A5A40] text-white text-[17px] font-bold whitespace-nowrap hover:bg-[#4A4A34]">
                    <ExternalLink size={16} /> 看 {l.pf} 貼文
                  </a>
                ))}
                {showTikTok && (
                  <a href={tiktokUrl} target="_blank" rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-[#5A5A40] text-white text-[17px] font-bold whitespace-nowrap hover:bg-[#4A4A34]">
                    <ExternalLink size={16} /> 到 TikTok 帳號看
                  </a>
                )}
              </div>
            </section>
          )}
        </div>

        {/* 改字中：送出鈕固定在面板底部，不用捲到文字框下面找 */}
        {editing && (
          <div className="shrink-0 border-t border-[#E4E2D8] bg-white px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
            <div className="flex gap-3">
              <button type="button" disabled={!!busy || !draft.trim()} className={`${btn} ${ACTION.primary}`} onClick={saveDraft}>
                {busy === 'edit' ? '送出中…' : '改好了，送出'}
              </button>
              <button type="button" disabled={!!busy} className={`${btn} ${ACTION.secondary} !flex-none px-6`} onClick={() => { setDraft(post.caption); setEditing(false); }}>取消</button>
            </div>
            <p className="text-[14px] text-gray-500 mt-1.5 text-center">{draftChanged ? '送出後就算您確認這一版，我們會照這版發布' : '還沒改到字；直接送出等於確認原本的文案'}</p>
          </div>
        )}
      </div>
    </div>
  );
}
