import { useEffect, useMemo, useState } from 'react';
import {
  collection, doc, onSnapshot, query, where, writeBatch,
} from 'firebase/firestore';
import { db, auth } from '../firebase';
import {
  Asset, DURATION_TIER_LABEL, EDITOR_FEE_BY_TIER, EDITOR_INVOICING_ENABLED, Editor, EditorInvoice, UserProfile, Vendor,
} from '../types';
import { useLiveCollection } from '../lib/liveData';
import { customFeeRule, describeFeeRule } from '../lib/editorFeeRule';
import { useEditorFeeRules } from '../lib/editorFeeRulesStore';
import { isInternalWork } from '../lib/editorRoster';
import {
  billingMonthOptions, buildInvoiceItems, getAssetFee, getBillableEditorId, getBillingMonth,
  groupByVendor, listBillable, monthLabel, sumItems, defaultBillingMonth,
} from '../lib/editorBilling';
import {
  Receipt, Send, CheckCircle2, FileText, Ban, Wallet, CalendarDays, ShieldCheck,
} from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { InvoiceProgress } from './BillingProgress';
import toast from 'react-hot-toast';

const money = (n: number) => `$${n.toLocaleString()}`;

function StatusBadge({ status }: { status: EditorInvoice['status'] }) {
  if (status === 'paid') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-green-50 text-green-700 text-[13px] font-bold border border-green-200">
        <CheckCircle2 size={10} /> 已請款
      </span>
    );
  }
  if (status === 'void') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-gray-50 text-gray-500 text-[13px] font-bold border border-black/5">
        <Ban size={10} /> 已作廢
      </span>
    );
  }
  if (status === 'approved') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 text-[13px] font-bold border border-blue-200">
        <ShieldCheck size={10} /> 主管已審核，待放行
      </span>
    );
  }
  if (status === 'released') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-teal-50 text-teal-700 text-[13px] font-bold border border-teal-200">
        <ShieldCheck size={10} /> 款項已放行，準備付款
      </span>
    );
  }
  if (status === 'payment_processing') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-purple-50 text-purple-700 text-[13px] font-bold border border-purple-200">
        <Wallet size={10} /> 付款處理中
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 text-[13px] font-bold border border-amber-200">
      <Send size={10} /> 已送出，待主管審核
    </span>
  );
}

export default function EditorInvoicePage({ userProfile }: { userProfile: UserProfile | null }) {
  const vendorIds = userProfile?.assignedVendorIds || [];
  const vendorIdsKey = [...vendorIds].sort().join(',');
  const myEditorId = userProfile?.linkedEditorId;

  const [vendors, setVendors] = useState<Vendor[]>([]);
  // 跟工作台一樣兩個來源：我負責的 IP ＋ 逐支指名給我的片。
  // 少了第二條，幫別的 IP 剪的片會剪了卻請不到款。
  const [vendorAssets, setVendorAssets] = useState<Asset[]>([]);
  const [assignedAssets, setAssignedAssets] = useState<Asset[]>([]);
  const [invoices, setInvoices] = useState<EditorInvoice[]>([]);
  const [month, setMonth] = useState<string>(format(new Date(), 'yyyy-MM'));
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  // 送出後金額就凍結、而且是錢的事，所以中間一定要有一道「停下來看清楚」的關卡
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [ack, setAck] = useState(false);
  const [doneInfo, setDoneInfo] = useState<{ month: string; count: number; total: number } | null>(null);

  useEffect(() => {
    if (vendorIds.length === 0) { setVendors([]); setVendorAssets([]); return; }
    const unsubs = vendorIds.flatMap(vid => [
      onSnapshot(doc(db, 'vendors', vid), snap => {
        setVendors(prev => {
          const others = prev.filter(v => v.id !== vid);
          return snap.exists() ? [...others, { id: snap.id, ...snap.data() } as Vendor] : others;
        });
      }),
      onSnapshot(query(collection(db, 'assets'), where('vendorId', '==', vid)), snap => {
        setVendorAssets(prev => {
          const others = prev.filter(a => a.vendorId !== vid);
          return [...others, ...snap.docs.map(d => ({ id: d.id, ...d.data() } as Asset))];
        });
      }),
    ]);
    return () => unsubs.forEach(u => u());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vendorIdsKey]);

  // ⚠️ 這個 where 不能省。Firestore 規則是逐文件評估的，剪輯師只讀得到 editorId 是自己的單，
  // 沒有把查詢範圍先收斂到自己身上的話，整個查詢會直接 permission-denied（不是回空陣列）。
  useEffect(() => {
    if (!myEditorId) { setInvoices([]); return; }
    const unsub = onSnapshot(
      query(collection(db, 'editorInvoices'), where('editorId', '==', myEditorId)),
      snap => setInvoices(snap.docs.map(d => ({ id: d.id, ...d.data() } as EditorInvoice))),
      err => console.warn('讀取請款單失敗（規則可能尚未部署）', err)
    );
    return () => unsub();
  }, [myEditorId]);

  // 逐片指名給我的素材。跟上面那條一樣，where 不能省。
  useEffect(() => {
    if (!myEditorId) { setAssignedAssets([]); return; }
    const unsub = onSnapshot(
      query(collection(db, 'assets'), where('editorId', '==', myEditorId)),
      snap => setAssignedAssets(snap.docs.map(d => ({ id: d.id, ...d.data() } as Asset))),
      err => console.warn('讀取指派給我的素材失敗', err)
    );
    return () => unsub();
  }, [myEditorId]);

  const assets = useMemo(() => {
    const m = new Map<string, Asset>();
    for (const a of vendorAssets) m.set(a.id!, a);
    for (const a of assignedAssets) m.set(a.id!, a);
    return [...m.values()];
  }, [vendorAssets, assignedAssets]);

  // 指名給我、但 IP 不在我範圍內的片讀不到 vendor 文件，退回素材上的名稱快照。
  // 這裡特別重要：請款單上印「未知 IP」會被凍進單子裡，事後改不掉。
  const vendorName = (vendorId: string) =>
    vendors.find(v => v.id === vendorId)?.name
    || assets.find(a => a.vendorId === vendorId && a.vendorName)?.vendorName
    || '未知 IP';

  // 只算掛在我名下的片：素材可逐支覆寫剪輯師，別人的片不該進我的請款單。
  // ⚠️ 刻意**不排除 archived**：業主不用那支片時我們會封存，但剪輯師已經剪完也上傳了，
  //    錢照算。用不用是我們的事，不是他的事。
  const roster = useLiveCollection<Editor>('editors');
  // 自己的剪輯費設定（只讀得到自己那份）
  const myFeeRules = useEditorFeeRules(myEditorId);
  const myAssets = useMemo(
    () => assets.filter(a =>
      a.type === 'video' &&
      // 內部剪的片不請款（使用者 10-21）
      !isInternalWork(a, vendors, roster) &&
      // 12-02 收緊：一律用 getBillableEditorId（凍結的請款歸屬 → 逐支指派 → IP 預設）判斷是不是我的，
      // 以前「兩個欄位都空就算我的」會讓多位剪輯師共用的 IP 裡、跟著別人預設的片也算進我的清單
      (!myEditorId || getBillableEditorId(a, vendors) === myEditorId)
    ),
    [assets, myEditorId, vendors, roster]
  );

  // 打開時停在哪個月（2026-11）：上個月還有片沒送單就停上個月（月初請的是上個月的帳），否則本月。只選一次。
  const [autoMonthDone, setAutoMonthDone] = useState(false);
  useEffect(() => {
    if (autoMonthDone || myAssets.length === 0) return;
    setMonth(defaultBillingMonth(m => listBillable(myAssets, m).length > 0));
    setAutoMonthDone(true);
  }, [autoMonthDone, myAssets]);

  // 新付款的單跳一次視窗（2026-11）。看過的記在這台裝置（localStorage），被擋的話最多就是再跳一次
  const [seenPaid, setSeenPaid] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('seenPaidInvoices') || '[]'); } catch { return []; }
  });
  const paidPopup = invoices.find(i => i.status === 'paid' && i.paidAt && Date.now() - parseISO(i.paidAt).getTime() < 30 * 864e5 && !seenPaid.includes(i.id!)) || null;
  const closePaidPopup = () => {
    if (!paidPopup) return;
    const next = [...seenPaid, paidPopup.id!];
    setSeenPaid(next);
    try { localStorage.setItem('seenPaidInvoices', JSON.stringify(next)); } catch { /* ignore */ }
  };

  const monthOptions = useMemo(() => billingMonthOptions(myAssets), [myAssets]);
  const billable = useMemo(() => listBillable(myAssets, month), [myAssets, month]);
  const groups = useMemo(() => groupByVendor(billable, vendorName), [billable, vendors]);

  // 剪輯費照長度分級（60 秒以下 750／以上 900，2026-10-08 確認），特殊情況由主管在「應付對帳」逐片調整。
  // 所以剪輯師這頁**只顯示金額、不能自己改**——金額只有一個來源 getAssetFee()（分級價或主管指定）。
  const feeOf = (a: Asset) => getAssetFee(a);
  const chosen = billable.filter(a => selected[a.id!]);
  const chosenTotal = chosen.reduce((acc, a) => acc + feeOf(a), 0);
  const billableTotal = billable.reduce((acc, a) => acc + feeOf(a), 0);

  const monthInvoices = invoices
    .filter(i => i.billingMonth === month && i.status !== 'void')
    .sort((a, b) => (b.submittedAt || '').localeCompare(a.submittedAt || ''));

  const toggleAll = (list: Asset[], on: boolean) => {
    setSelected(prev => {
      const next = { ...prev };
      for (const a of list) next[a.id!] = on;
      return next;
    });
  };

  const submit = async () => {
    if (!auth.currentUser || !myEditorId) { toast.error('這個帳號還沒對應到剪輯師，請聯繫管理員'); return; }
    if (chosen.length === 0) { toast.error('請先勾選要請款的片'); return; }

    setSubmitting(true);
    try {
      const overrides: Record<string, number> = {};
      for (const a of chosen) overrides[a.id!] = feeOf(a);
      const items = buildInvoiceItems(chosen, vendors, overrides);
      const nowIso = new Date().toISOString();

      const batch = writeBatch(db);
      const invoiceRef = doc(collection(db, 'editorInvoices'));
      const payload: EditorInvoice = {
        editorId: myEditorId,
        editorName: userProfile?.displayName || userProfile?.username || '',
        submittedByUid: auth.currentUser.uid,
        billingMonth: month,
        items,
        itemCount: items.length,
        totalAmount: sumItems(items),
        status: 'submitted',
        submittedAt: nowIso,
        createdAt: nowIso,
      };
      batch.set(invoiceRef, payload);

      // 同一批把金額寫回素材：這樣後台對帳時「單上的金額」跟「素材上的金額」永遠一致，
      // 對不上就代表有人動過手腳。editorInvoiceId 是防重複請款的鎖，規則只允許 unset→set。
      for (const a of chosen) {
        batch.update(doc(db, 'assets', a.id!), {
          editorFee: overrides[a.id!],
          editorInvoiceId: invoiceRef.id,
        });
      }

      await batch.commit();
      setSelected({});
      setConfirmOpen(false);
      setAck(false);
      // 用完成視窗取代 toast：對帳是一個月一次的儀式性動作，一閃而過的提示不足以讓人放心
      setDoneInfo({ month, count: items.length, total: payload.totalAmount });
    } catch (error) {
      console.error('Submit invoice failed:', error);
      toast.error('送出失敗。若持續發生請聯繫管理員（可能是權限規則尚未部署）');
    } finally {
      setSubmitting(false);
    }
  };

  if (!EDITOR_INVOICING_ENABLED) {
    return (
      <div className="readability-surface bg-white rounded-3xl shadow-sm border border-black/5 p-12 text-center space-y-3">
        <Receipt size={30} className="mx-auto text-[#5A5A40]" />
        <h3 className="text-lg font-bold serif text-[#5A5A40]">請款功能準備中</h3>
        <p className="text-sm text-gray-500">目前仍沿用原本對帳方式；資料盤點完成後會由公司通知正式啟用。</p>
      </div>
    );
  }

  if (vendorIds.length === 0) {
    return (
      <div className="bg-white rounded-3xl shadow-sm border border-black/5 p-12 flex flex-col items-center justify-center text-center space-y-4">
        <div className="w-16 h-16 bg-[#5A5A40]/10 rounded-2xl flex items-center justify-center text-[#5A5A40]">
          <Receipt size={28} />
        </div>
        <div>
          <h3 className="text-lg font-bold serif text-[#5A5A40]">我的請款</h3>
          <p className="text-sm text-amber-600 bg-amber-50 px-4 py-2 rounded-xl mt-3">
            目前尚未被指派任何廠商，請聯繫管理員設定。
          </p>
        </div>
      </div>
    );
  }

  return (
    // readability-surface：手機點擊區 44px、桌面 24px、輸入框 16px（避免 iOS 自動放大整頁）。
    <div className="readability-surface space-y-4">
      {/* 付款通知（2026-11）：董事按付款完成／放行後，剪輯師這頁最上面要一眼看到金額 */}
      {(() => {
        const recentPaid = invoices.filter(i => i.status === 'paid' && i.paidAt && Date.now() - parseISO(i.paidAt).getTime() < 30 * 864e5)
          .sort((a, b) => (b.paidAt || '').localeCompare(a.paidAt || ''));
        const released = invoices.filter(i => i.status === 'released' || i.status === 'payment_processing');
        if (recentPaid.length === 0 && released.length === 0) return null;
        return (
          <div className="space-y-2">
            {recentPaid.map(i => (
              <div key={i.id} className="rounded-2xl border-2 border-green-200 bg-gradient-to-r from-green-50 to-white px-5 py-4 flex items-center gap-4">
                <span className="w-11 h-11 rounded-full bg-green-600 text-white flex items-center justify-center shrink-0"><CheckCircle2 size={22} /></span>
                <div className="min-w-0">
                  <p className="text-[13px] font-bold text-green-700">{format(parseISO(i.paidAt!), 'M/d')} 已付款</p>
                  <p className="text-[17px] font-bold text-[#1a1a1a]">{monthLabel(i.billingMonth)}剪輯費 <span className="tabular-nums text-green-700">${i.totalAmount.toLocaleString()}</span>・{i.itemCount} 支</p>
                </div>
              </div>
            ))}
            {released.map(i => (
              <div key={i.id} className="rounded-2xl border-2 border-teal-200 bg-gradient-to-r from-teal-50 to-white px-5 py-4 flex items-center gap-4">
                <span className="w-11 h-11 rounded-full bg-teal-600 text-white flex items-center justify-center shrink-0"><Wallet size={20} /></span>
                <div className="min-w-0">
                  <p className="text-[13px] font-bold text-teal-700">帳務已放行，準備匯款</p>
                  <p className="text-[17px] font-bold text-[#1a1a1a]">{monthLabel(i.billingMonth)}剪輯費 <span className="tabular-nums text-teal-700">${i.totalAmount.toLocaleString()}</span>・{i.itemCount} 支</p>
                </div>
              </div>
            ))}
          </div>
        );
      })()}
      {paidPopup && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={closePaidPopup}>
          <div className="bg-white w-full max-w-sm rounded-3xl p-6 text-center shadow-2xl" onClick={e => e.stopPropagation()}>
            <div className="mx-auto w-16 h-16 rounded-full bg-green-100 text-green-600 flex items-center justify-center"><CheckCircle2 size={34} /></div>
            <p className="mt-4 text-[15px] font-bold text-green-700">剪輯費已付款</p>
            <p className="mt-1 text-[32px] font-bold tabular-nums">${paidPopup.totalAmount.toLocaleString()}</p>
            <p className="text-[15px] text-gray-500">{monthLabel(paidPopup.billingMonth)}・{paidPopup.itemCount} 支{paidPopup.paidAt ? `・${format(parseISO(paidPopup.paidAt), 'M/d')} 付款` : ''}</p>
            <button onClick={closePaidPopup} className="mt-5 w-full py-3.5 rounded-xl bg-[#5A5A40] text-white text-[16px] font-bold">知道了</button>
          </div>
        </div>
      )}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold serif text-[#5A5A40] flex items-center gap-2">
            <Receipt size={20} /> 我的請款
          </h2>
          <p className="text-sm text-gray-500 mt-1">
            按過「完成這支」的片就會出現在這裡。核對金額後勾選送出，我們收到就會請你填勞報單。
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <div className="bg-white px-4 py-2 rounded-2xl border border-black/5 shadow-sm">
            <p className="text-[13px] font-bold text-gray-500">本月可請款</p>
            <p className="text-lg font-bold leading-none text-[#5A5A40]">
              {billable.length} <span className="text-sm font-normal text-gray-500">支</span>
            </p>
          </div>
          <div className="bg-white px-4 py-2 rounded-2xl border border-[#5A5A40]/20 shadow-sm">
            <p className="text-[13px] font-bold text-gray-500">金額合計</p>
            <p className="text-lg font-bold leading-none text-[#5A5A40]">{money(billableTotal)}</p>
          </div>
        </div>
      </div>

      {/* 月份切換：月初回頭送上個月的單是常態，不能只給本月 */}
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[13px] font-bold text-gray-500 w-10 shrink-0">月份</span>
        {monthOptions.map(m => (
          <button
            key={m}
            onClick={() => { setMonth(m); setSelected({}); }}
            className={month === m
              ? 'px-3 py-1 rounded-full text-[13px] font-bold bg-[#5A5A40] text-white'
              : 'px-3 py-1 rounded-full text-[13px] font-bold bg-white border border-black/5 text-gray-500 hover:text-[#5A5A40]'}
          >
            {monthLabel(m)}
            <span className="ml-1 opacity-60">{m.slice(0, 4)}</span>
          </button>
        ))}
      </div>

      {/* 可請款清單，依 IP 分組 */}
      <div className="bg-white rounded-3xl shadow-sm border border-black/5 overflow-hidden">
        <div className="px-5 pt-4 pb-3 border-b border-black/5 flex items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-[#5A5A40] flex items-center gap-2">
              <CalendarDays size={14} /> {monthLabel(month)}可請款清單
              <span className="text-[13px] font-bold px-2 py-0.5 rounded-full bg-black/5 text-gray-500">
                {billable.length}
              </span>
            </h3>
            <p className="text-[13px] text-gray-500 mt-0.5">
              {(() => { const r = customFeeRule(myEditorId ? myFeeRules[myEditorId] : null); return r ? describeFeeRule(r) : `${DURATION_TIER_LABEL.under60} ${money(EDITOR_FEE_BY_TIER.under60)}、${DURATION_TIER_LABEL.over60} ${money(EDITOR_FEE_BY_TIER.over60)}`; })()}，特殊金額以主管確認為準。
              送出後金額就凍結，金額有問題請先聯絡對接 PM 調整再送出。
            </p>
          </div>
          {billable.length > 0 && (
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => toggleAll(billable, true)}
                className="px-3 py-1 rounded-full text-[13px] font-bold bg-white border border-black/5 text-gray-500 hover:text-[#5A5A40]"
              >
                全選
              </button>
              <button
                onClick={() => toggleAll(billable, false)}
                className="px-3 py-1 rounded-full text-[13px] font-bold bg-white border border-black/5 text-gray-500 hover:text-[#5A5A40]"
              >
                清除
              </button>
            </div>
          )}
        </div>

        {billable.length === 0 ? (
          <div className="p-10 text-center text-gray-500 italic text-sm">
            {monthLabel(month)}沒有可請款的片。按過「完成這支」的片才會出現在這裡。
          </div>
        ) : (
          <div className="divide-y divide-black/5">
            {groups.map(g => (
              <div key={g.vendorId}>
                <div className="px-5 py-2 bg-black/[0.015] flex items-center justify-between">
                  <span className="text-[13px] font-bold text-[#5A5A40]">{g.vendorName}</span>
                  <span className="text-[13px] text-gray-500">
                    {g.assets.length} 支 · {money(g.assets.reduce((acc, a) => acc + feeOf(a), 0))}
                  </span>
                </div>
                {g.assets.map(a => (
                  <label
                    key={a.id}
                    className="flex items-center gap-3 px-5 py-3 hover:bg-black/[0.015] cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={!!selected[a.id!]}
                      onChange={e => setSelected(prev => ({ ...prev, [a.id!]: e.target.checked }))}
                      className="w-4 h-4 accent-[#5A5A40] shrink-0"
                    />
                    <div className="flex-1 min-w-0">
                      <p className="text-base text-gray-600 truncate">{a.title}</p>
                      <p className="text-[13px] text-gray-500 mt-0.5">
                        {a.cloudUploadedAt ? `${format(parseISO(a.cloudUploadedAt), 'MM/dd')} 上傳雲端` : ''}
                      </p>
                    </div>
                    <span className="shrink-0 text-base font-bold text-[#5A5A40] tabular-nums">
                      {money(feeOf(a))}
                    </span>
                  </label>
                ))}
              </div>
            ))}
          </div>
        )}

        {billable.length > 0 && (
          <div className="px-5 py-3 border-t border-black/5 bg-white flex items-center justify-between gap-3 flex-wrap">
            <p className="text-sm text-gray-500">
              已勾選 <span className="font-bold text-[#5A5A40]">{chosen.length}</span> 支 ·
              合計 <span className="font-bold text-[#5A5A40]">{money(chosenTotal)}</span>
            </p>
            <button
              onClick={() => { setAck(false); setConfirmOpen(true); }}
              disabled={chosen.length === 0}
              className="flex items-center gap-1.5 bg-[#5A5A40] text-white px-5 py-2 rounded-xl text-sm font-bold shadow-sm hover:bg-[#4a4a35] transition-all disabled:opacity-40"
            >
              <Send size={14} />
              送出請款
            </button>
          </div>
        )}
      </div>

      {/* 已送出的單：讓剪輯師自己查得到「這個月我請了沒、請了多少」 */}
      <div className="bg-white rounded-3xl shadow-sm border border-black/5 overflow-hidden">
        <div className="px-5 pt-4 pb-3 border-b border-black/5">
          <h3 className="text-base font-bold text-[#5A5A40] flex items-center gap-2">
            <FileText size={14} /> {monthLabel(month)}已送出的請款單
            <span className="text-[13px] font-bold px-2 py-0.5 rounded-full bg-black/5 text-gray-500">
              {monthInvoices.length}
            </span>
          </h3>
          <p className="text-[13px] text-gray-500 mt-0.5">送出後金額不能再改，如果有錯請聯繫我們。</p>
        </div>
        {monthInvoices.length === 0 ? (
          <div className="p-10 text-center text-gray-500 italic text-sm">
            {monthLabel(month)}還沒送出任何請款單
          </div>
        ) : (
          <div className="divide-y divide-black/5">
            {monthInvoices.map(inv => (
              <div key={inv.id} className="px-5 py-3 space-y-2">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-base font-bold text-[#5A5A40] flex items-center gap-1.5">
                      <Wallet size={14} /> {money(inv.totalAmount)}
                    </span>
                    <span className="text-[13px] text-gray-500">{inv.itemCount} 支</span>
                    <StatusBadge status={inv.status} />
                  </div>
                  <span className="text-[13px] text-gray-500">
                    {inv.submittedAt ? `${format(parseISO(inv.submittedAt), 'MM/dd HH:mm')} 送出` : ''}
                  </span>
                </div>
                {inv.status !== 'void' && (
                  <div className="rounded-2xl bg-[#F5F5F0]/60 px-3 sm:px-5 py-4"><InvoiceProgress inv={inv} /></div>
                )}
                <div className="text-[13px] text-gray-500 leading-relaxed">
                  {inv.items.map(it => `${it.vendorName}｜${it.title}（${money(it.amount)}）`).join('　')}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 送出前的防呆：把整份金額攤開再確認一次。錢的事不能只靠一顆按鈕。 */}
      {confirmOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-3xl shadow-xl w-full max-w-lg max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-6 pt-5 pb-4 border-b border-black/5">
              <h3 className="text-lg font-bold serif text-[#5A5A40] flex items-center gap-2">
                <ShieldCheck size={18} /> 確認 {monthLabel(month)} 請款金額
              </h3>
              <p className="text-[13px] text-gray-500 mt-1">
                送出後金額就凍結，無法自行修改。請逐項核對，若有問題請先聯絡對接 PM。
              </p>
            </div>

            <div className="px-6 py-3 overflow-y-auto flex-1">
              <div className="divide-y divide-black/5">
                {chosen.map(a => (
                  <div key={a.id} className="py-2 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[13px] font-bold text-[#5A5A40]">{vendorName(a.vendorId)}</p>
                      <p className="text-sm text-gray-600 truncate">{a.title}</p>
                      <p className="text-[13px] text-gray-500">
                        {a.cloudUploadedAt ? `${format(parseISO(a.cloudUploadedAt), 'MM/dd')} 上傳雲端` : ''}
                      </p>
                    </div>
                    <span className="text-base font-bold text-[#5A5A40] shrink-0">{money(feeOf(a))}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="px-6 py-4 border-t border-black/5 bg-black/[0.015] space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm text-gray-500">{monthLabel(month)}請款合計（{chosen.length} 支）</span>
                <span className="text-2xl font-bold text-[#5A5A40]">{money(chosenTotal)}</span>
              </div>

              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={ack}
                  onChange={e => setAck(e.target.checked)}
                  className="w-4 h-4 accent-[#5A5A40] mt-0.5 shrink-0"
                />
                <span className="text-sm text-gray-600 leading-relaxed">
                  我已重新確認以上支數與金額無誤，了解送出後即凍結、不能自行修改。
                </span>
              </label>

              <div className="flex items-center justify-end gap-2">
                <button
                  onClick={() => { setConfirmOpen(false); setAck(false); }}
                  disabled={submitting}
                  className="px-4 py-2 rounded-xl text-sm font-bold bg-white border border-black/10 text-gray-500 hover:text-[#5A5A40] disabled:opacity-40"
                >
                  再檢查一次
                </button>
                <button
                  onClick={submit}
                  disabled={!ack || submitting}
                  className="flex items-center gap-1.5 bg-[#5A5A40] text-white px-5 py-2 rounded-xl text-sm font-bold shadow-sm hover:bg-[#4a4a35] transition-all disabled:opacity-40"
                >
                  <Send size={14} />
                  {submitting ? '送出中...' : '確認送出'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 完成視窗：對帳是一個月一次的事，要讓剪輯師明確知道「這個月結束了」 */}
      {doneInfo && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-3xl shadow-xl w-full max-w-sm overflow-hidden">
            <div className="px-6 py-8 flex flex-col items-center text-center space-y-3">
              <div className="w-16 h-16 bg-green-50 rounded-2xl flex items-center justify-center text-green-600">
                <CheckCircle2 size={30} />
              </div>
              <h3 className="text-lg font-bold serif text-[#5A5A40]">
                已完成 {monthLabel(doneInfo.month)} 對帳流程
              </h3>
              <p className="text-base text-gray-600">
                已送出 <span className="font-bold text-[#5A5A40]">{doneInfo.count}</span> 支，
                合計 <span className="font-bold text-[#5A5A40]">{money(doneInfo.total)}</span>
              </p>
              <p className="text-[13px] text-gray-500 leading-relaxed">
                我們收到後會請你填寫勞報單。<br />
                金額已凍結，如需更正請聯絡對接 PM。
              </p>
            </div>
            <div className="px-6 pb-5">
              <button
                onClick={() => setDoneInfo(null)}
                className="w-full bg-[#5A5A40] text-white px-5 py-2.5 rounded-xl text-sm font-bold shadow-sm hover:bg-[#4a4a35] transition-all"
              >
                知道了
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
