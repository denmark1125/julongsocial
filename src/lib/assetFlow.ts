import { differenceInCalendarDays } from 'date-fns';
import {
  Asset,
  AssetFlowStage,
  FlowLogEntry,
  Post,
  FLOW_STAGE_COMPAT,
  FLOW_STALE_DAYS,
  deriveFlowStage,
} from '../types';

// 交棒鏈的唯一推進入口。剪輯師後台跟「製作進度」看板都必須走這裡，
// 兩邊各自 updateDoc 的話 stage/approved 遲早會跟 flowStage 不一致，
// 那就等於回到「查不出球在誰手上」的老問題。

// 正常的交棒路徑（UI 只會提供這些按鈕）：
//   to_edit / revising --剪輯師「交片送審」--> client_review
//   client_review --小編回填業主結果--> to_upload（通過）或 revising（要改）
//   to_upload --剪輯師「上傳雲端」--> ready
// 素材資料庫的「取消審核」是管理端的例外路徑（ready -> client_review），
// 所以這裡不做轉移白名單檢查，改由各頁面只顯示合理的按鈕來約束。
//
// ⚠️「上傳雲端」不是交棒鏈上的一棒，是一條獨立的軸（見 buildCloudUploadUpdate）。
// 實務上我們是在 LINE 上請剪輯師上傳，他上傳完就該能立刻標記，不該卡在我們有沒有空
// 回後台點「業主通過」。而且「已上傳」是請款的認定依據，必須由剪輯師自己掌握。
// 所以：業主通過與否 = 我們寫；已不已上傳 = 剪輯師寫；兩者都成立才是 ready（可排程）。

const FLOW_LOG_LIMIT = 20;

export interface AdvanceFlowOptions {
  byUid?: string;
  byName?: string;
  note?: string; // 業主退回原因
  now?: Date;
}

export interface CloudUploadOptions extends AdvanceFlowOptions {
  /**
   * 這支片的請款歸屬 ＝ 按下「已上傳雲端」的那位剪輯師（users/{uid}.linkedEditorId）。
   * 對應 firestore.rules 的 billableEditorIsSelf()：剪輯師只能寫成自己。
   * 沒帶就不寫，維持 getBillableEditorId() 的 fallback（逐支指派 → 廠商預設剪輯師）。
   */
  billableEditorId?: string;
}

/**
 * 業主通過後去哪：外包剪的要等剪輯師上傳雲端（＝請款依據）才算可排程；
 * **內部剪輯**不請款、也不會出現在任何剪輯師工作台，沒有人會去按上傳雲端，
 * 所以業主一通過就直接可排程（2026-11-03 使用者回報：內部剪的片永遠卡在「待上傳雲端」，小編排不到）。
 * internal 由呼叫端用 isInternalWork(asset, vendors, editors) 算好傳進來。
 */
export function getClientApprovalTarget(asset: Pick<Asset, 'cloudUploadedAt'>, internal = false): 'to_upload' | 'ready' {
  return asset.cloudUploadedAt || internal ? 'ready' : 'to_upload';
}

/** 業主是否已通過。不能只看 approved：to_upload 代表已通過、但尚未上傳，approved 仍為 false。 */
export function isClientApproved(
  asset: Pick<Asset, 'stage' | 'approved' | 'flowStage'> & Partial<Pick<Asset, 'legacySettlementStatus' | 'cloudUploadedAt'>>
): boolean {
  // 系統外已結案的片早就發布／結清了，業主當然同意過。不放行的話這批會永遠掛在「待審核」。
  if (isClosedOutsideSystem(asset)) return true;
  const stage = deriveFlowStage(asset);
  return stage === 'to_upload' || stage === 'ready';
}

/**
 * 系統外已結案：流程在這套系統上線前（或沒按按鈕）就走完，剪輯費也在系統外付過，
 * 只是從沒按過「上傳雲端」。由管理端盤點成「舊制已結清」。
 *
 * 這種片不該再出現在任何待辦：剪輯師工作台、製作進度、素材資料庫的待審核。
 * ⚠️ 不要為了讓它消失去補 cloudUploadedAt —— 那會讓它變成可請款，等於重複付錢。
 */
export function isClosedOutsideSystem(asset: Partial<Pick<Asset, 'legacySettlementStatus' | 'cloudUploadedAt'>>): boolean {
  return asset.legacySettlementStatus === 'paid' && !asset.cloudUploadedAt;
}

/** 剪輯流程走完了：剪輯師已按上傳雲端（＝請款依據），或已是可排程（ready） */
export function isFlowFinished(asset: Pick<Asset, 'cloudUploadedAt'> & Partial<Pick<Asset, 'flowStage' | 'stage' | 'approved'>>): boolean {
  return !!asset.cloudUploadedAt || deriveFlowStage(asset as Asset) === 'ready';
}

/**
 * 這支片該不該出現在剪輯師的工作台（我的剪輯任務／我的所有片）。實際放哪一欄由 bucketOf 決定。
 *
 * ⚠️ **不看貼文狀態。** 以前有一條「掛的貼文已排程／已發布就整支不顯示」，結果片還在業主審核、
 *    還沒上傳雲端就被小編排程，剪輯師就再也看不到 → 按不到上傳雲端 → 沒有請款依據（2026-10-21 祥濱
 *    「潮寮里重陽九九敬老餐會」；全庫 11 支這樣、另 15 支做完沒請款的也從「已完成」消失）。
 *    使用者定的規則：剪了就要付錢，排程／發布都不能讓片消失；「已完成」留到請完款為止（見 isBillable）。
 */
export function isOnEditorDesk(
  a: Pick<Asset, 'type' | 'voidedAt' | 'editorId' | 'internalEdit' | 'status' | 'cloudUploadedAt' | 'legacySettlementStatus'> & Partial<Pick<Asset, 'vendorId'>>,
  myEditorId: string | undefined,
  /**
   * 這家 IP 的預設剪輯師（vendor.editorId）。有給的話，**沒逐支指派的片只有預設那位看得到**
   *（2026-11-30 一個 IP 多位剪輯師：又生農場謝謝＋思誼，思誼只該看到派給她的片）。
   * 沒給＝舊行為（沒指派的片，負責這家的人都看得到），只剩測試在用。
   */
  vendorDefaultEditor?: (vendorId: string) => string | undefined,
): boolean {
  const mineOrUnassigned = !myEditorId
    || (a.editorId ? a.editorId === myEditorId
      : !vendorDefaultEditor || vendorDefaultEditor(a.vendorId || '') === myEditorId);
  return a.type === 'video' &&
    // 作廢的片不該再出現在剪輯師的工作台，也不會進他的請款清單（見 isBillable）
    !a.voidedAt &&
    mineOrUnassigned &&
    // 內部自己剪的片不進任何外包剪輯師的待辦。
    // ⚠️ 這條一定要有：editorId 空的片本來是「每個被指派這家 IP 的人都看得到」。
    !a.internalEdit &&
    // 封存＝業主不用這支，我們丟進暫存區。已經上傳過的仍要留著（那是他的請款依據），
    // 還沒做完就被封存的則不該再出現在他的待辦裡。
    (a.status !== 'archived' || !!a.cloudUploadedAt) &&
    // 從沒上傳過、但已被後台盤點成「舊制已結清」＝當年在系統外就領過錢了，這支已經結案。
    // 沒有這條的話那批片會永遠掛在待辦裡（沒人會去按上傳雲端，按了反而變成重複請款）。
    !isClosedOutsideSystem(a);
}

/**
 * 成片已在素材資料庫按過「標記完成」（在系統外發布，沒掛貼文）＝已經用掉，不是可排程庫存。
 * 只拿來判斷「可排程」欄：還沒上傳雲端的片就算標完成，剪輯師仍要按上傳才能請款，不能藏。
 */
export function isMarkedDoneManually(asset: Pick<Asset, 'status'> & Partial<Pick<Asset, 'usedInPostId'>>): boolean {
  return asset.status === 'used' && !asset.usedInPostId;
}

/**
 * 產生推進到下一棒要寫進 Firestore 的欄位。
 * 一定會連帶寫入 FLOW_STAGE_COMPAT 對應的 stage/approved，
 * 讓 vendorStatus 的庫存/欠片計算不受 flowStage 影響（尤其 revising 必須把 stage 寫回 'raw'，
 * 否則被退回的片會像過去一樣從剪輯師的清單裡消失）。
 */
export function buildFlowUpdate(
  asset: Pick<Asset, 'stage' | 'approved' | 'flowStage' | 'revisionCount' | 'flowLog' | 'cloudUploadedAt'>,
  to: AssetFlowStage,
  opts: AdvanceFlowOptions = {}
): Record<string, unknown> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const from = deriveFlowStage(asset);
  const compat = FLOW_STAGE_COMPAT[to];

  const entry: FlowLogEntry = { from, to, at: nowIso };
  if (opts.byUid) entry.byUid = opts.byUid;
  if (opts.byName) entry.byName = opts.byName;
  if (opts.note) entry.note = opts.note;

  const update: Record<string, unknown> = {
    flowStage: to,
    flowSince: nowIso,
    stage: compat.stage,
    approved: compat.approved,
    flowLog: [...(asset.flowLog ?? []), entry].slice(-FLOW_LOG_LIMIT),
  };

  if (to === 'revising') {
    update.revisionCount = (asset.revisionCount ?? 0) + 1;
    update.revisionNote = opts.note ?? '';
  }
  if (to === 'ready') {
    // 只在還沒上傳過時補戳。剪輯師可能早在業主審核期間就上傳了，
    // 那個日期是請款月份的認定依據，絕不能被業主通過的時間蓋掉。
    if (!asset.cloudUploadedAt) update.cloudUploadedAt = nowIso;
  }
  // 剪輯師交片：沿用既有的 submittedBy/submittedAt，不另造欄位。
  // ⚠️ 只有從「待剪／修改中」進來才算交片。取消審核（ready/to_upload → client_review）、取消上傳也會回到這一棒，
  //    以前沒擋，主管按一次取消審核就把送審人改成主管、送審時間改成當下（大發 8891 那支就是這樣被改掉的）。
  if (to === 'client_review' && opts.byUid && (from === 'to_edit' || from === 'revising')) {
    update.submittedBy = opts.byUid;
    update.submittedAt = nowIso;
  }

  return update;
}

/** 剪輯師在「業主審核中」按上傳、因而視同業主通過時，寫進 flowLog 的註記。撤回上傳靠它判斷要退回哪一棒 */
export const UPLOAD_IMPLIES_APPROVAL_NOTE = '已上傳雲端（視同業主通過）';

/**
 * 剪輯師標記「已上傳雲端」（不論系統代傳或自己傳好只標記，都走這裡）。
 *
 * 2026-10-15 改：上傳＝業主通過。公司實際流程是「我們審片沒問題 → 剪輯師才上傳」，
 * 剪輯師會按上傳就代表已經過審，所以 client_review 也直接進 ready（可排程、會送客戶資料夾）。
 * 8/11 起原本設計成兩條獨立的軸（client_review 時只記上傳事實、棒次不動），
 * 但那不是當初溝通的流程，同事得再回後台按一次「待審核」才會變綠，常常漏按。
 * - client_review → ready，flowLog 記 UPLOAD_IMPLIES_APPROVAL_NOTE（撤回時退回業主審核中）
 * - to_upload（業主先通過了）→ ready
 * - 其他（理論上按不到）→ 只記上傳事實，棒次不動
 *
 * 上傳日期 cloudUploadedAt 是請款月份的唯一認定依據，所以只寫一次、之後不覆蓋。
 */
export function buildCloudUploadUpdate(
  asset: Pick<Asset, 'stage' | 'approved' | 'flowStage' | 'revisionCount' | 'flowLog' | 'cloudUploadedAt' | 'billableEditorId'>,
  opts: CloudUploadOptions = {}
): Record<string, unknown> {
  const current = deriveFlowStage(asset);

  // 計費歸屬在「上傳的這一刻」定案，不能等到請款時才回頭查 vendor.editorId ——
  // 那是即時值，換過剪輯師之後舊片的錢就會算到新人頭上。
  // 只在還沒定案時寫：重新上傳不該改寫已經凍結的歸屬。
  const billing: Record<string, unknown> =
    !asset.billableEditorId && opts.billableEditorId
      ? { billableEditorId: opts.billableEditorId }
      : {};

  // 業主已通過 → 這一按就補齊最後一個條件，直接可排程
  if (current === 'to_upload') {
    return { ...buildFlowUpdate(asset, 'ready', opts), ...billing };
  }
  // 業主審核中 → 剪輯師上傳＝審過了（見上方說明），一起補齊
  if (current === 'client_review') {
    return { ...buildFlowUpdate(asset, 'ready', { ...opts, note: UPLOAD_IMPLIES_APPROVAL_NOTE }), ...billing };
  }

  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const entry: FlowLogEntry = {
    from: current,
    to: current, // 棒次沒動，只是補上一個事實
    at: nowIso,
    note: '已上傳雲端',
  };
  if (opts.byUid) entry.byUid = opts.byUid;
  if (opts.byName) entry.byName = opts.byName;

  return {
    // ⚠️ 這裡必須用 `||` 不能用 `??`：取消上傳寫回去的是**空字串**（見 buildCloudUploadUndoUpdate），
    // 而 `??` 只擋 null/undefined。用 `??` 的話「上傳 → 取消 → 再上傳」會讓 cloudUploadedAt
    // 永遠停在 ''，那支片就再也算不出請款月份、永遠請不到款。
    // 走 ready 的那條路（buildFlowUpdate 第 81 行）用的是 `!asset.cloudUploadedAt`，本來就沒這個洞；
    // 兩條路的判斷方式必須一致。
    cloudUploadedAt: asset.cloudUploadedAt || nowIso,
    flowLog: [...(asset.flowLog ?? []), entry].slice(-FLOW_LOG_LIMIT),
    ...billing,
  };
}

/**
 * 剪輯師取消「已上傳雲端」（按錯了、或上傳到一半發現檔案不對）。
 *
 * 跟 buildCloudUploadUpdate 對稱的反向動作。之所以非有不可：cloudUploadedAt 一旦寫下去，
 * 依 firestore.rules 那支素材就**永遠刪不掉**（allow delete 要求它為空），連工程師都不行。
 * 沒有這條反向路徑，剪輯師按錯一次就得來找我們處理。
 *
 * ⚠️ 呼叫端必須自己先擋掉「已納入請款單」的片（editorInvoiceId 有值）——
 * 那是帳務凍結，不是流程問題。
 */
export function buildCloudUploadUndoUpdate(
  asset: Pick<Asset, 'stage' | 'approved' | 'flowStage' | 'revisionCount' | 'flowLog' | 'cloudUploadedAt'>,
  opts: AdvanceFlowOptions = {}
): Record<string, unknown> {
  const current = deriveFlowStage(asset);
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();

  // ready 的定義是「業主過了 **且** 已上傳」，少一個條件就不該再留在 ready，
  // 否則它會繼續待在可排程庫存裡，小編排下去才發現雲端根本沒檔案。
  // 退回哪一棒看當初怎麼進 ready 的：是上傳順便視同通過的 → 通過也一起收回（業主審核中）；
  // 是我們先按通過、剪輯師後傳的 → 保留通過（待上傳）。
  if (current === 'ready') {
    const enteredReady = [...(asset.flowLog ?? [])].reverse().find(e => e.to === 'ready');
    const back = enteredReady?.note === UPLOAD_IMPLIES_APPROVAL_NOTE ? 'client_review' : 'to_upload';
    return {
      ...buildFlowUpdate(asset, back, { ...opts, note: '取消上傳雲端' }),
      cloudUploadedAt: '',
    };
  }

  // 還沒到 ready（業主還在審）：棒次本來就沒因為上傳而動過，這裡也只要把事實抹掉
  const entry: FlowLogEntry = {
    from: current,
    to: current,
    at: nowIso,
    note: '取消上傳雲端',
  };
  if (opts.byUid) entry.byUid = opts.byUid;
  if (opts.byName) entry.byName = opts.byName;

  return {
    cloudUploadedAt: '',
    flowLog: [...(asset.flowLog ?? []), entry].slice(-FLOW_LOG_LIMIT),
  };
}

/**
 * 撤回誤按的「交片送審／轉為成片」。只適用於尚在 client_review、且還沒有進入
 * 上傳、請款、排程的素材；呼叫端必須先做這三項檢查。
 */
export function buildSubmitUndoUpdate(
  asset: Pick<Asset, 'stage' | 'approved' | 'flowStage' | 'revisionCount' | 'flowLog' | 'cloudUploadedAt'>,
  opts: AdvanceFlowOptions = {}
): Record<string, unknown> {
  return {
    ...buildFlowUpdate(asset, 'to_edit', { ...opts, note: opts.note || '撤回誤按送審' }),
    submittedAt: '',
    submittedBy: '',
  };
}

/** 卡在目前這一棒幾天。沒有 flowSince 的舊資料退回用 submittedAt / createdAt 估。 */
export function getFlowDaysStuck(
  asset: Pick<Asset, 'flowSince' | 'submittedAt' | 'createdAt'>,
  now: Date = new Date()
): number {
  const ref = asset.flowSince || asset.submittedAt || asset.createdAt;
  if (!ref) return 0;
  const parsed = new Date(ref);
  if (Number.isNaN(parsed.getTime())) return 0;
  return Math.max(0, differenceInCalendarDays(now, parsed));
}

/** 這一棒是不是卡太久了（看板轉紅、LINE 催件的判斷依據） */
export function isFlowStale(
  asset: Pick<Asset, 'stage' | 'approved' | 'flowStage' | 'flowSince' | 'submittedAt' | 'createdAt'>,
  now: Date = new Date()
): boolean {
  const stage = deriveFlowStage(asset);
  return getFlowDaysStuck(asset, now) >= FLOW_STALE_DAYS[stage];
}

export interface FlowDueInfo {
  scheduledAt: string;
  /**
   * 這個日期哪來的。'post'＝掛在貼文上（帶時分），'planned'＝同事在排片頁確認的上片日（只有日期）。
   * ⚠️ 畫面要用它決定印不印時間：plannedAirDate 沒有時分，硬印會變成「10/06 00:00 要上」。
   */
  source: 'post' | 'planned';
  daysUntil: number;
  /** 發布日已到/已過，但這支還沒走到可排程 */
  overdue: boolean;
  /** 三天內就要上了 */
  imminent: boolean;
}

/**
 * 這支素材掛在哪張貼文上、那張貼文哪天要發。
 * 這是「快到發布日卻還沒片」能提早發現的依據——
 * 過去要等小編排程時才會發現，那時候已經來不及了。
 */
export function getFlowDueInfo(
  asset: Pick<Asset, 'id' | 'usedInPostId' | 'stage' | 'approved' | 'flowStage' | 'plannedAirDate'>,
  posts: Pick<Post, 'id' | 'scheduledAt' | 'status'>[],
  now: Date = new Date()
): FlowDueInfo | null {
  // 來源一：已經掛在有排程日期的貼文上。
  // 來源二：同事在排片頁確認的「預計上片日」。
  //
  // ⚠️ 沒有來源二的話，這支函式對**待剪素材永遠回 null** —— 待剪片根本掛不上貼文
  //    （PostManagement 的素材下拉硬篩 stage==='finished'），所以 sortFlowColumn 裡
  //    「逾期 +5000／即將到期 +2000」對待剪片恆為 0，整個排序實際上只是在比誰卡最久。
  //    這是 2026-09-17 查出來的老問題，排片功能就是為了補上這個來源。
  const found = (() => {
    if (asset.usedInPostId) {
      const post = posts.find(p => p.id === asset.usedInPostId);
      if (post?.scheduledAt) return { scheduledAt: post.scheduledAt, source: 'post' as const };
    }
    return asset.plannedAirDate ? { scheduledAt: asset.plannedAirDate, source: 'planned' as const } : null;
  })();
  if (!found) return null;
  const { scheduledAt, source } = found;
  const due = new Date(scheduledAt);
  if (Number.isNaN(due.getTime())) return null;

  const daysUntil = differenceInCalendarDays(due, now);
  const settled = deriveFlowStage(asset) === 'ready';
  return {
    scheduledAt,
    source,
    daysUntil,
    overdue: !settled && daysUntil < 0,
    imminent: !settled && daysUntil >= 0 && daysUntil <= 3,
  };
}

/**
 * 卡超過這個天數，就不再把它當成「最該先做的那一支」。
 *
 * 卡這麼久幾乎都不是剪輯師沒動手（素材難產、業主失聯、這檔根本還沒定案），
 * 而舊的排序是「卡越久分數越高」，等於讓這種片永遠佔住第一頁——
 * 每頁只有 5 支，一個長期難產的 IP 就能把其他 IP 真正該剪的片整批擠到第二頁去。
 */
export const FLOW_STUCK_SINK_DAYS = 30;

/**
 * 看板欄內排序：急件 → 逾期/即將到期 → 卡最久 → 發布日最近。
 * 不再用全域 manualPriorityRank 決定順序（拖一筆會覆寫整份清單、且永不清除，
 * 反而讓新進的急件永遠排在舊清單後面）。
 */
export function sortFlowColumn(
  assets: Asset[],
  posts: Pick<Post, 'id' | 'scheduledAt' | 'status'>[],
  now: Date = new Date()
): Asset[] {
  const weight = (a: Asset): number => {
    const due = getFlowDueInfo(a, posts, now);
    const stuck = getFlowDaysStuck(a, now);

    // 沒被標急件、也沒有任何排程在等它，卻卡了一個月以上 → 沉到最後面。
    // ⚠️ 兩道逃生門是刻意的：標成急件、或小編真的把它排進某則有日期的貼文，
    //    它就立刻回到正常權重浮上來。「沉底」永遠只代表「現在沒人在等它」，
    //    不是把片藏起來——它還在清單裡，只是不再壓著別人。
    // 仍然照卡的天數排（越久越後面），這樣它們彼此之間的順序是穩定的，不會每次重整亂跳。
    if (!a.isUrgent && !due && stuck >= FLOW_STUCK_SINK_DAYS) return -stuck;

    let w = 0;
    if (a.isUrgent) w += 10000;
    if (due?.overdue) w += 5000;
    else if (due?.imminent) w += 2000;
    if (isFlowStale(a, now)) w += 1000;
    return w + Math.min(stuck, 90);
  };
  return [...assets].sort((x, y) => weight(y) - weight(x));
}
