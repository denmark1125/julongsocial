import { useEffect, useState } from 'react';
import { addDoc, collection, deleteDoc, doc, getDocs, setDoc, updateDoc } from 'firebase/firestore';
import { auth, db } from '../firebase';
import { Editor, EditorFeeRule, EditorKind, EDITOR_KIND_LABEL } from '../types';
import { customFeeRule, DEFAULT_FEE_RULE, describeFeeRule, feeRuleError, TIER_TEMPLATE } from '../lib/editorFeeRule';
import { useEditorFeeRules } from '../lib/editorFeeRulesStore';
import { assignableEditors, editorKind } from '../lib/editorRoster';
import { X, UserMinus, Trash2, ChevronDown, ChevronRight } from 'lucide-react';
import toast from 'react-hot-toast';

/**
 * 剪輯師管理（2026-10-21 使用者定義）：
 * - 只有兩種：外包（要請款）、內部（自己員工，不請款）。
 * - 做過片的人離職不刪除：先把他手上沒做完的片、他負責的 IP 改派，再標離職、停用登入（後端 /api/editors/:id/leave）。
 * - 從沒做過任何片的人（建錯的、沒合作成的）可以真的刪掉，連登入帳號一起（2026-11-30，後端 /api/editors/:id/delete 會再擋一次）。
 * - 新增外包後，到「員工管理」幫他開登入帳號，再到 IP 卡片指定剪輯師。
 */
async function callEditorApi(id: string, action: 'leave' | 'review-folder' | 'delete', body: Record<string, unknown>) {
  const idToken = await auth.currentUser?.getIdToken();
  if (!idToken) throw new Error('認證已過期，請重新登入');
  const res = await fetch(`/api/editors/${encodeURIComponent(id)}/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `伺服器回 ${res.status}`);
  return data;
}

type LineGroup = { id: string; groupName?: string; leftAt?: string | null };

type LeavePreview = { assets: { id: string; title: string; vendorName: string }[]; vendors: { id: string; name: string }[] };

/**
 * LINE 群組（2026-10-22）：每位剪輯師選一個群組，他交片送審、每 2 個上班日的審片提醒都發到那裡。
 * 選「不通知」＝關掉。群組清單是機器人所在的群組（webhook 記的 line_groups），只有主管看得到、改得到。
 */
export default function EditorRosterModal({ editors, onClose, canManage = false }: { editors: Editor[]; onClose: () => void; canManage?: boolean }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<EditorKind>('external');
  const [leaving, setLeaving] = useState<Editor | null>(null);
  const [preview, setPreview] = useState<LeavePreview | null>(null);
  const [toId, setToId] = useState('');
  const [busy, setBusy] = useState(false);
  const [groups, setGroups] = useState<LineGroup[]>([]);
  const [folderEdit, setFolderEdit] = useState<{ id: string; link: string } | null>(null);
  // 已離職的平常收起來，名單只看在職的
  const [showLeft, setShowLeft] = useState(false);

  useEffect(() => {
    if (!canManage) return;
    getDocs(collection(db, 'line_groups'))
      .then(snap => setGroups(snap.docs.map(d => ({ id: d.id, ...d.data() } as LineGroup)).filter(g => !g.leftAt)))
      .catch(() => setGroups([]));
  }, [canManage]);

  const add = async () => {
    if (!name.trim()) return;
    try {
      await addDoc(collection(db, 'editors'), { name: name.trim(), kind, createdAt: new Date().toISOString() });
      setName('');
      toast.success(kind === 'external' ? '已新增外包剪輯師。要讓他用系統，請到「員工管理」開登入帳號' : '已新增內部剪輯師');
    } catch {
      toast.error('新增失敗');
    }
  };

  const changeKind = async (e: Editor, next: EditorKind) => {
    if (editorKind(e) === next) return;
    const msg = next === 'internal'
      ? `把 ${e.name} 改成「內部」？\n\n改了之後他剪的片不會再進請款（已送出的請款單不受影響）。`
      : `把 ${e.name} 改成「外包」？\n\n改了之後他上傳雲端的片會進請款。`;
    if (!window.confirm(msg)) return;
    try {
      await updateDoc(doc(db, 'editors', e.id!), { kind: next });
      toast.success('已更新');
    } catch {
      toast.error('更新失敗');
    }
  };

  const openLeave = async (e: Editor) => {
    setLeaving(e); setPreview(null); setToId('');
    try {
      setPreview(await callEditorApi(e.id!, 'leave', { dryRun: true }));
    } catch (err: any) {
      toast.error(err.message || '讀取失敗');
      setLeaving(null);
    }
  };

  const confirmLeave = async () => {
    if (!leaving) return;
    setBusy(true);
    try {
      const r = await callEditorApi(leaving.id!, 'leave', { toEditorId: toId });
      toast.success(`${leaving.name} 已設為離職，改派 ${r.movedAssets} 支片、${r.movedVendors} 個 IP`);
      setLeaving(null);
    } catch (err: any) {
      toast.error(err.message || '設定離職失敗');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (e: Editor) => {
    setBusy(true);
    try {
      // 先問後端能不能刪（做過片的不能刪），能刪才跳確認
      const p = await callEditorApi(e.id!, 'delete', { dryRun: true });
      const extra = [
        p.hasLogin ? '他的登入帳號會一起刪掉' : '',
        p.vendors?.length ? `會從 ${p.vendors.join('、')} 的負責剪輯師拿掉` : '',
      ].filter(Boolean).join('，');
      if (!window.confirm(`刪除剪輯師 ${e.name}？

他沒有做過任何片，刪了不會影響任何紀錄。${extra ? `
${extra}。` : ''}
刪除後無法復原。`)) return;
      await callEditorApi(e.id!, 'delete', {});
      toast.success(`已刪除 ${e.name}`);
    } catch (err: any) {
      toast.error(err.message || '刪除失敗');
    } finally {
      setBusy(false);
    }
  };

  const active = assignableEditors(editors);
  const left = editors.filter(e => e.leftAt).sort((a, b) => (b.leftAt || '').localeCompare(a.leftAt || ''));
  const targets = assignableEditors(editors.filter(e => e.id !== leaving?.id));

  // 群組改到「LINE 串接管理」統一設定（2026-10-30），這裡只顯示目前綁哪個，免得兩個地方各改各的
  const groupRow = (e: Editor) => {
    const current = e.lineGroupId || '';
    const name = groups.find(g => g.id === current)?.groupName;
    return (
      <div className="flex items-center gap-2 mt-2 text-[13px] text-gray-500">
        <span className="shrink-0 font-bold whitespace-nowrap">LINE 群組</span>
        <span className="truncate">{current ? (name || '（機器人已不在這群）') : '不通知'}</span>
        <span className="shrink-0 text-gray-400 whitespace-nowrap">・到「LINE 串接管理」修改</span>
      </div>
    );
  };

  // 審片資料夾（2026-10-30）：剪輯師送審的片放哪個「OO剪輯影片審核區」。沒設＝謝謝剪輯影片審核區
  const saveFolder = async () => {
    if (!folderEdit) return;
    setBusy(true);
    try {
      const r = await callEditorApi(folderEdit.id, 'review-folder', { link: folderEdit.link });
      toast.success(r.cleared ? '已改回預設的謝謝剪輯影片審核區' : `已設定：${r.name}`);
      setFolderEdit(null);
    } catch (err: any) {
      toast.error(err.message || '設定失敗');
    } finally {
      setBusy(false);
    }
  };

  const folderRow = (e: Editor) => folderEdit?.id === e.id ? (
    <div className="flex items-center gap-2 mt-2">
      <input
        type="text" autoFocus placeholder="貼上 Google 雲端資料夾連結（留空＝用預設）" value={folderEdit.link}
        onChange={ev => setFolderEdit({ id: e.id!, link: ev.target.value })}
        className="flex-1 min-w-0 px-2 py-1 text-sm bg-white rounded-lg border border-black/10"
      />
      <button type="button" onClick={saveFolder} disabled={busy} className="shrink-0 text-sm font-bold text-white bg-[#5A5A40] px-3 py-1 rounded-lg disabled:opacity-40 whitespace-nowrap">儲存</button>
      <button type="button" onClick={() => setFolderEdit(null)} disabled={busy} className="shrink-0 text-sm font-bold text-gray-500 px-2 py-1 whitespace-nowrap">取消</button>
    </div>
  ) : (
    <div className="flex items-center gap-2 mt-1 text-[13px] text-gray-500">
      <span className="shrink-0 font-bold whitespace-nowrap">審片資料夾</span>
      <span className="truncate">{e.reviewFolderName || '謝謝剪輯影片審核區（預設）'}</span>
      <button type="button" onClick={() => setFolderEdit({ id: e.id!, link: '' })} className="shrink-0 font-bold text-[#5A5A40] hover:underline whitespace-nowrap">設定</button>
    </div>
  );

  // 剪輯費（12-02 使用者：每個剪輯師算法不一樣）：一支固定金額，或照秒數分很多級。只有外包、只有主管看得到
  type FeeForm = { id: string; mode: 'fixed' | 'tiers'; amount: string; tiers: { sec: string; amt: string }[]; top: string };
  const [feeEdit, setFeeEdit] = useState<FeeForm | null>(null);
  const { rules: feeRules } = useEditorFeeRules(canManage ? 'all' : null);
  const openFee = (e: Editor) => {
    // 12-02 使用者：沒特別分秒數就只填一個金額 → 還沒設過的人一打開就是「單一金額」，分級要另外點開
    const own = customFeeRule(feeRules[e.id!]);
    const r = own || DEFAULT_FEE_RULE;
    const tiers = r.mode === 'tiers' ? r.tiers : TIER_TEMPLATE.mode === 'tiers' ? TIER_TEMPLATE.tiers : [];
    setFeeEdit({
      id: e.id!, mode: own ? own.mode : 'fixed',
      amount: r.mode === 'fixed' ? String(r.amount) : '',
      tiers: tiers.slice(0, -1).map(t => ({ sec: String(t.maxSeconds), amt: String(t.amount) })),
      top: String(tiers[tiers.length - 1]?.amount ?? ''),
    });
  };
  const feeFromForm = (f: FeeForm): EditorFeeRule => f.mode === 'fixed'
    ? { mode: 'fixed', amount: Number(f.amount) }
    : { mode: 'tiers', tiers: [...f.tiers.map(t => ({ maxSeconds: Number(t.sec), amount: Number(t.amt) })), { maxSeconds: null, amount: Number(f.top) }] };
  const saveFeeRule = async (reset = false) => {
    if (!feeEdit) return;
    const rule = feeFromForm(feeEdit);
    // ⚠️ Number('') 是 0：空白格子不擋的話會存成 0 元，所以先檢查每一格都有填
    const blank = feeEdit.mode === 'fixed'
      ? feeEdit.amount.trim() === ''
      : feeEdit.top.trim() === '' || feeEdit.tiers.some(t => t.sec.trim() === '' || t.amt.trim() === '');
    const err = reset ? null : blank ? '每一格都要填' : feeRuleError(rule);
    if (err) { toast.error(err); return; }
    setBusy(true);
    try {
      // 存在 editorFeeRules（只有主管和本人讀得到），不放 editors（全部登入者都讀得到）
      if (reset) await deleteDoc(doc(db, 'editorFeeRules', feeEdit.id));
      else await setDoc(doc(db, 'editorFeeRules', feeEdit.id), {
        ...rule, updatedAt: new Date().toISOString(), updatedBy: auth.currentUser?.uid || '',
      });
      toast.success(reset ? '已改回公司預設' : '已儲存剪輯費。之後送審的片照新價格算');
      setFeeEdit(null);
    } catch {
      toast.error('儲存失敗');
    } finally {
      setBusy(false);
    }
  };
  const numInput = (value: string, onChange: (v: string) => void, w = 'w-20') => (
    <input type="number" min={0} inputMode="numeric" value={value} onChange={ev => onChange(ev.target.value)}
      className={`${w} px-2 py-1 text-sm bg-white rounded-lg border border-black/10 tabular-nums`} />
  );
  const feeRow = (e: Editor) => {
    if (editorKind(e) !== 'external') return null;
    const rule = customFeeRule(feeRules[e.id!]);
    if (feeEdit?.id !== e.id) return (
      <div className="flex items-center gap-2 mt-1 text-[13px] text-gray-500">
        <span className="shrink-0 font-bold whitespace-nowrap">剪輯費</span>
        <span className="truncate">{describeFeeRule(rule || DEFAULT_FEE_RULE)}{rule ? '' : '（公司預設）'}</span>
        <button type="button" onClick={() => openFee(e)} className="shrink-0 font-bold text-[#5A5A40] hover:underline whitespace-nowrap">設定</button>
      </div>
    );
    const f = feeEdit;
    const set = (patch: Partial<FeeForm>) => setFeeEdit({ ...f, ...patch });
    return (
      <div className="mt-2 p-3 bg-white rounded-xl border border-black/10 space-y-2 text-sm">
        {f.mode === 'fixed' ? (
          <div className="flex items-center gap-3 whitespace-nowrap">
            <span className="flex items-center gap-2">每支 {numInput(f.amount, v => set({ amount: v }), 'w-24')} 元</span>
            <button type="button" onClick={() => set({ mode: 'tiers' })} className="font-bold text-[#5A5A40] hover:underline">要照秒數分級？</button>
          </div>
        ) : (
          <div className="space-y-1.5">
            {f.tiers.map((t, i) => (
              <div key={i} className="flex items-center gap-2 whitespace-nowrap">
                {i > 0 && <span className="text-gray-400">{f.tiers[i - 1].sec || '?'}～</span>}
                {numInput(t.sec, v => set({ tiers: f.tiers.map((x, j) => j === i ? { ...x, sec: v } : x) }), 'w-16')} 秒{i === 0 ? '以下' : ''}
                {numInput(t.amt, v => set({ tiers: f.tiers.map((x, j) => j === i ? { ...x, amt: v } : x) }))} 元
                <button type="button" onClick={() => set({ tiers: f.tiers.filter((_, j) => j !== i) })} className="text-gray-400 hover:text-red-600" title="刪掉這一級"><X size={14} /></button>
              </div>
            ))}
            <div className="flex items-center gap-2 whitespace-nowrap">
              <span>{f.tiers.length ? `${f.tiers[f.tiers.length - 1].sec || '?'} 秒以上` : '不分長度'}</span>
              {numInput(f.top, v => set({ top: v }))} 元
            </div>
            <div className="flex items-center gap-4">
              <button type="button" onClick={() => set({ tiers: [...f.tiers, { sec: '', amt: '' }] })} className="font-bold text-[#5A5A40] hover:underline">＋ 加一級</button>
              <button type="button" onClick={() => set({ mode: 'fixed' })} className="font-bold text-gray-500 hover:underline">改回單一金額</button>
            </div>
          </div>
        )}
        <p className="text-[13px] text-gray-500">改了只影響之後送審的片；已送審、已請款的金額不會變（要改請到應付對帳逐支調）。</p>
        <div className="flex items-center gap-2 pt-1">
          <button type="button" onClick={() => saveFeeRule()} disabled={busy} className="text-sm font-bold text-white bg-[#5A5A40] px-3 py-1 rounded-lg disabled:opacity-40 whitespace-nowrap">儲存</button>
          {rule && <button type="button" onClick={() => saveFeeRule(true)} disabled={busy} className="text-sm font-bold text-gray-500 px-2 py-1 whitespace-nowrap hover:text-[#5A5A40]">改回公司預設</button>}
          <button type="button" onClick={() => setFeeEdit(null)} disabled={busy} className="text-sm font-bold text-gray-500 px-2 py-1 whitespace-nowrap">取消</button>
        </div>
      </div>
    );
  };

  const deleteButton = (e: Editor) => (
    <button
      type="button"
      onClick={() => remove(e)}
      disabled={busy}
      title="只有沒做過任何片的人可以刪除"
      className="flex items-center gap-1 text-sm font-bold text-gray-400 hover:text-red-600 px-2 py-1 rounded-lg hover:bg-white whitespace-nowrap disabled:opacity-40"
    >
      <Trash2 size={14} /> 刪除
    </button>
  );

  const row = (e: Editor) => (
    <div key={e.id} className="p-3 bg-[#F5F5F0] rounded-xl">
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <span className="font-bold text-[#5A5A40] truncate">{e.name}</span>
        {e.linkedUserUid && !e.leftAt && (
          <span className="shrink-0 px-2 py-0.5 rounded-full bg-green-100 text-green-700 text-[13px] font-bold border border-green-200 whitespace-nowrap">有登入</span>
        )}
      </div>
      {e.leftAt ? (
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-[13px] text-gray-400 whitespace-nowrap">{e.leftAt.slice(0, 10)} 離職</span>
          {canManage && deleteButton(e)}
        </div>
      ) : (
        <div className="flex items-center gap-2 shrink-0">
          <select
            value={editorKind(e)}
            onChange={ev => changeKind(e, ev.target.value as EditorKind)}
            className="text-sm font-bold bg-white rounded-lg border border-black/10 px-2 py-1"
          >
            <option value="external">外包</option>
            <option value="internal">內部</option>
          </select>
          <button
            type="button"
            onClick={() => openLeave(e)}
            className="flex items-center gap-1 text-sm font-bold text-gray-500 hover:text-red-600 px-2 py-1 rounded-lg hover:bg-white whitespace-nowrap"
          >
            <UserMinus size={14} /> 離職
          </button>
          {canManage && deleteButton(e)}
        </div>
      )}
    </div>
    {canManage && !e.leftAt && groupRow(e)}
    {canManage && !e.leftAt && folderRow(e)}
    {canManage && !e.leftAt && feeRow(e)}
    </div>
  );

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4" onMouseDown={() => !busy && onClose()}>
      <div className="bg-white rounded-3xl w-full max-w-lg shadow-2xl overflow-hidden max-h-[90vh] flex flex-col" onMouseDown={e => e.stopPropagation()}>
        <div className="p-6 border-b border-gray-100 flex justify-between items-center bg-[#F5F5F0]/50">
          <h3 className="text-xl font-bold serif text-[#5A5A40]">剪輯師管理</h3>
          <button onClick={onClose} className="p-2 hover:bg-white rounded-full transition-colors"><X size={20} /></button>
        </div>

        {leaving ? (
          <div className="p-6 space-y-4 overflow-y-auto">
            <h4 className="text-lg font-bold text-[#5A5A40]">{leaving.name} 離職</h4>
            {!preview ? (
              <p className="text-gray-500">讀取他手上的片…</p>
            ) : (
              <>
                <div className="text-[15px] text-gray-700 space-y-1">
                  <p>還沒完成的片：<b>{preview.assets.length}</b> 支</p>
                  <p>他負責的 IP：<b>{preview.vendors.length ? preview.vendors.map(v => v.name).join('、') : '沒有'}</b></p>
                  <p className="text-sm text-gray-500">已上傳雲端、已請款的片不動，紀錄照樣顯示他的名字。{leaving.linkedUserUid ? '他的登入帳號會停用。' : ''}</p>
                </div>
                {preview.assets.length > 0 && (
                  <ul className="max-h-40 overflow-y-auto text-sm text-gray-600 bg-[#F5F5F0] rounded-xl p-3 space-y-1">
                    {preview.assets.map(a => <li key={a.id} className="truncate">{a.vendorName}｜{a.title}</li>)}
                  </ul>
                )}
                <label className="block">
                  <span className="text-sm font-bold text-gray-700">這些片和 IP 改給</span>
                  <select value={toId} onChange={e => setToId(e.target.value)} className="mt-1 w-full p-3 bg-[#F5F5F0] rounded-xl border-none">
                    <option value="">內部剪輯（先不指定是誰）</option>
                    {targets.external.length > 0 && <optgroup label="外包">{targets.external.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</optgroup>}
                    {targets.internal.length > 0 && <optgroup label="內部">{targets.internal.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</optgroup>}
                  </select>
                </label>
                <div className="flex gap-3 pt-2">
                  <button type="button" onClick={() => setLeaving(null)} disabled={busy} className="flex-1 py-3 rounded-xl bg-gray-100 text-gray-700 font-bold disabled:opacity-40">取消</button>
                  <button type="button" onClick={confirmLeave} disabled={busy} className="flex-1 py-3 rounded-xl bg-red-600 text-white font-bold disabled:opacity-40">
                    {busy ? '處理中…' : '確定離職'}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="p-6 space-y-5 overflow-y-auto">
            <div className="flex gap-2">
              <input
                type="text" placeholder="輸入剪輯師姓名" value={name} onChange={e => setName(e.target.value)}
                className="flex-1 min-w-0 p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-[#5A5A40]"
              />
              <select value={kind} onChange={e => setKind(e.target.value as EditorKind)} className="p-3 bg-[#F5F5F0] rounded-xl border-none font-bold">
                <option value="external">{EDITOR_KIND_LABEL.external}</option>
                <option value="internal">{EDITOR_KIND_LABEL.internal}</option>
              </select>
              <button onClick={add} className="bg-[#5A5A40] text-white px-4 rounded-xl font-bold hover:bg-[#4a4a35] whitespace-nowrap">新增</button>
            </div>
            <p className="text-sm text-gray-500 -mt-2">外包要請款；內部是自己的員工，不請款。</p>
            {canManage && (
              <p className="text-sm text-gray-500 -mt-3">LINE 群組：剪輯師交片送審、審片提醒會發到選的群組；選「不通知」就關掉。群組要先把聚浪機器人邀進去、在群裡講一句話才會出現在選單。審片資料夾：他送審的片會存進這個資料夾（底下自動分 年/月/IP），要用公司 Google 帳號建立或共用給公司帳號。</p>
            )}

            {(['external', 'internal'] as const).map(k => (
              <section key={k} className="space-y-2">
                <h4 className="text-sm font-bold text-gray-500">{EDITOR_KIND_LABEL[k]}（{active[k].length}）</h4>
                {active[k].length ? active[k].map(row) : <p className="text-sm text-gray-400">沒有</p>}
              </section>
            ))}
            {left.length > 0 && (
              <section className="space-y-2">
                <button type="button" onClick={() => setShowLeft(v => !v)} className="flex items-center gap-1 text-sm font-bold text-gray-400 hover:text-gray-600">
                  {showLeft ? <ChevronDown size={14} /> : <ChevronRight size={14} />} 已離職（{left.length}）
                </button>
                {showLeft && left.map(row)}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
