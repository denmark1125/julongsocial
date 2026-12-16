import type { PublishAudit } from './lib/publishAudit.js';
import type { CaptionReview } from './lib/captionReview.js';

export interface BillingService {
  name: string;
  price: number;
  unit: string; // e.g., '月', '次'
}

export interface BillingContract {
  id?: string;
  vendorId: string;
  services: BillingService[];
  billingDay: number; // 1-31
  totalAmount: number;
  status: 'active' | 'paused' | 'ended';
  startDate: string; // YYYY-MM-DD
  endDate?: string; // YYYY-MM-DD
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BillingRecord {
  id?: string;
  vendorId: string;
  contractId: string;
  billingMonth: string; // YYYY-MM
  dueDate: string; // YYYY-MM-DD
  amount: number;
  status: 'pending' | 'paid' | 'overdue';
  paidAt?: string;
  notes?: string;
  createdAt: string;
}

// ─── 應付：剪輯師請款 ─────────────────────────────────────
// 方向跟上面的 BillingContract/BillingRecord 相反：那是客戶付我們，這是我們付剪輯師。
// 計費錨點是 Asset.cloudUploadedAt（剪輯師自己按「上傳雲端」的那一刻），
// 不是建檔日也不是發布日 —— 老闆定的規則就是「成片上傳雲端＝這支可以請款」。

/**
 * 剪輯費分級。60 秒是分界，由剪輯師在「交片送審」時標記，管帳（manager 以上）可再修改。
 * 特殊情況（剪輯漲價、這支價格不一樣）由主管在「應付對帳」逐片指定金額（寫進 editorFee，優先於分級價）。
 *
 * 為什麼要有分級而不是只留一個預設價：2026-09-11 之前只有 DEFAULT_EDITOR_FEE 一個值，
 * 「<60 秒 750、>60 秒 900」只寫在這行註解裡，實際上每支都算 900，要靠剪輯師在請款頁
 * 一支一支手改成 750 —— 等於規則存在於人的記憶裡，系統完全不知道。
 */
export type DurationTier = 'under60' | 'over60';

export const EDITOR_FEE_BY_TIER: Record<DurationTier, number> = {
  under60: 750,   // 60 秒以下。2026-10-05 一度改成 700（PR #17），2026-10-08 使用者更正：正確是 750
  over60: 900,    // 60 秒（含）以上。2026-09-11～10-03 這裡誤寫成 950，未付款的單已用 scripts/fix-fee-950.mjs 更正
};

export const DURATION_TIER_LABEL: Record<DurationTier, string> = {
  under60: '60 秒以下',
  over60: '60 秒以上',
};

/**
 * 沒有分級也沒有自訂金額時的退路，只會發生在 2026-09-11 之前建的舊素材。
 * ⚠️ 不要拿這個值當新片的預設：新片一定有 durationTier，走 EDITOR_FEE_BY_TIER。
 */
export const DEFAULT_EDITOR_FEE = 900;

/**
 * 這個月份之前上傳的片一律不進請款清單。
 * 交棒鏈上線後、請款功能上線前那段期間按過「上傳雲端」的片會有 cloudUploadedAt 但從沒經過請款流程，
 * 沒有這道閘，剪輯師第一次打開請款頁會看到一整串歷史片並全部勾起來送出。
 */
// 2026-08 是這套請款功能真正上線的月份，也就是計費的起點。
// 這道閘擋掉的是「上線前就有 cloudUploadedAt」的存量片——那些是用舊的 LINE＋勞報單流程
// 結清的，不該再湧進系統的第一張請款單。
// ⚠️ 這個值只有在整套功能重新上線時才需要動，平常不要改：往前調會讓已經結清的舊片重新變成可請款。
export const EDITOR_BILLING_START_MONTH = '2026-08';

/**
 * 新舊帳的精確切點（台北時間）。這個時間以前上傳的片不會因為「剛好同月」就自動進請款，
 * 必須先由管理端逐支標成 legacySettlementStatus=unpaid；已用舊制付過的標成 paid。
 */
// 2026-10-13 從 08-21 移到 10-06：謝謝 9 月（含 10/2～10/5 上傳）改用人工請款單結清，
// 10/6 起上傳的才走系統。表上最晚 10/5 23:36 上傳、表外最早 10/6 13:54，剛好切開。
export const EDITOR_BILLING_CUTOVER_AT = '2026-10-06T00:00:00+08:00';
/**
 * 「從沒上傳過雲端的舊帳」用建檔日判斷，維持原本的 08-21。
 * ⚠️ 不能跟著 EDITOR_BILLING_CUTOVER_AT 移：移到 10-06 會把 10/6 前建檔、還在剪的片全部當成舊帳彈出來。
 */
export const LEGACY_NEVER_UPLOADED_CUTOFF = '2026-08-21T00:00:00+08:00';
/** 最後一道人工開關。2026-10-07 開通：舊帳盤點完（待盤點 0 支）、60 秒以下 700 與請款頁金額唯讀已上線。 */
export const EDITOR_INVOICING_ENABLED = true;
export type LegacySettlementStatus = 'paid' | 'unpaid' | 'needs_review';

/**
 * 請款單明細＝送單當下的快照。
 * 之所以整份複製而不是只存 assetId：片名可能被改、IP 可能改名、素材甚至可能被刪，
 * 已經送出去的單不能被這些後續變動污染。
 */
export interface EditorInvoiceItem {
  assetId: string;
  vendorId: string;
  vendorName: string;      // 快照
  title: string;           // 快照
  cloudUploadedAt: string; // 快照（ISO）
  amount: number;          // 凍結金額
}

export interface EditorInvoice {
  id?: string;
  editorId: string;        // → editors/{id}
  editorName: string;      // 快照，剪輯師改名或被刪都不影響舊單
  submittedByUid: string;  // 送單的登入帳號 → users/{uid}
  billingMonth: string;    // YYYY-MM，取自 cloudUploadedAt 所屬月份（本地時區）
  items: EditorInvoiceItem[];
  itemCount: number;       // = items.length，列表/統計不用展開陣列
  totalAmount: number;     // = sum(items.amount)，凍結
  // released＝會長已核發（2026-11）：主管核准後還要會長核發，主管才能開始付款
  status: 'submitted' | 'approved' | 'released' | 'payment_processing' | 'paid' | 'void';
  submittedAt: string;
  note?: string;
  approvedAt?: string;
  approvedByUid?: string;
  /** 董事款項放行（2026-11） */
  releasedAt?: string;
  releasedByUid?: string;
  processingAt?: string;
  processingByUid?: string;
  paidAt?: string;
  paidByUid?: string;
  voidedAt?: string;
  voidReason?: string;
  createdAt: string;
}

// chairman＝會長（老闆的老闆）：只看欠片／剪輯費核發／行事曆三頁的精簡畫面（2026-11）
export type UserRole = 'engineer' | 'manager' | 'employee' | 'editor' | 'chairman';

export interface UserProfile {
  uid: string;
  username: string;
  email?: string;
  role: UserRole;
  displayName?: string;
  lineUserId?: string; // Linked LINE User ID
  canEditDeficitBaseline?: boolean; // 工程師以外的人要能校正「起始欠片」，需工程師個別開權限；只有工程師能勾選/取消這個欄位
  isCameraPerson?: boolean; // 藏鏡人：勾選後才會出現在廠商管理的藏鏡人指派名單裡
  assignedVendorIds?: string[]; // 剪輯師(role='editor')帳號能存取的廠商範圍，只有 role='editor' 時有意義；其他角色一律看得到全部
  // 這是從 linkedEditorId 自動同步出來的快照(廠商管理改了「負責剪輯師」就會自動更新)，不要手動編輯，
  // 唯一維護入口是廠商管理的「負責剪輯師」欄位。
  linkedEditorId?: string; // 對應到 editors/{id}，剪輯師登入帳號代表哪一位剪輯師標籤
  createdAt: string;
}

export interface LineUser {
  id?: string;
  lineUserId: string;
  linePictureUrl?: string;
  lineDisplayName?: string;
  UserId?: string; // Linked system user UID
  createdAt: string;
}

export interface LineConnection {
  id?: string;
  lineUserId?: string;
  linePictureUrl?: string;
  lineDisplayName?: string;
  UserId?: string; // Linked system user UID (empty string if not linked)
  createdAt?: string;
  [key: string]: any; // Allow other fields like 'timestamp' or 'isBound'
}

export interface VersionLog {
  id?: string;
  version: string;
  content: string;
  date: string;
  createdBy: string;
}

export interface SocialAccount {
  platform: string;
  username: string;
  /**
   * @deprecated 2026-08-19 起密碼改存 `vendorSecrets/{vendorId}`，見 VendorSecrets。
   * 這個欄位只為了讀舊資料而保留（尚未回填的廠商），新的存檔一律不寫它。
   * 讀密碼請走 VendorManagement 的 resolvePassword()，不要直接讀這裡。
   */
  password?: string;
}

/**
 * 客戶社群帳號的密碼，獨立成一個 collection（文件 id ＝ vendorId）。
 *
 * 為什麼不留在 vendor 文件裡：**Firestore 沒有欄位級讀取控制**。密碼只要跟廠商資料同一份
 * 文件，任何讀得到 vendor 的人就一定讀得到密碼——而 EditorAssetQueue.tsx 對每個指派廠商
 * 開的是整份文件訂閱（`{ ...snap.data() }`），所以外包剪輯師的瀏覽器裡一直都有客戶的
 * IG/FB/TikTok 明碼密碼。2026-08-19 實測：主要剪輯師負責 11 家，可讀到 11 組。
 *
 * 邊界跟 billingContracts 一致：擋 editor，內部角色照舊（小編要用客戶帳號發文）。
 */
export interface VendorSecrets {
  id?: string;
  /** key ＝ socialAccountKey(帳號)，value ＝ 明碼密碼 */
  passwords: Record<string, string>;
  updatedAt: string;
  updatedBy: string;
}

/**
 * 密碼在 VendorSecrets.passwords 裡的 key。用 platform+username 而不是陣列索引：
 * 索引會因為刪除/重排而錯位，把 A 帳號的密碼配到 B 帳號上。
 * 每次存檔都整份重建這張表，所以改帳號名稱不會留下孤兒。
 */
export function socialAccountKey(acc: Pick<SocialAccount, 'platform' | 'username'>): string {
  return `${acc.platform}␟${acc.username}`;
}

/**
 * 系統內建的發布平台。以前這份清單直接寫死在 PostManagement 的兩個選擇器裡，
 * 現在廠商管理也要用同一份，所以收成唯一出處。
 * 這裡沒有的（客戶自己的官網、小紅書…）走廠商的自訂平台，不要為了單一客戶往這裡加。
 */
export const STANDARD_PLATFORMS = ['IG', 'FB', 'TikTok', 'YT', 'LINE'];

/**
 * 這個 IP 預設發到哪些平台，依內容形式分開存。
 *
 * 為什麼要有這個：小編每次新增貼文都要重點一次平台，而這件事建檔時就已經知道了。
 * 漏點的後果不是少一個標籤——貼文詳情的「逐平台標記已發布」是照 post.platforms 畫的，
 * 平台錯了那張核可清單就是錯的，她得回頭改才對得起來。
 *
 * ⚠️ 這是**預設值不是限制**：帶進表單之後小編仍然可以逐篇增減，
 *    改了不會回頭動廠商設定，也不會影響已經存過的貼文。
 */
export interface VendorDefaultPlatforms {
  video: string[];
  post: string[];
}

/**
 * 這個廠商這種內容形式預設發哪些平台。
 *
 * 取值順序：
 * 1. `defaultPlatforms`（廠商資料卡上明確設定的，最高層級）
 * 2. 退回「發布習慣」裡那排平台 —— 老闆本來就在那裡設過，不能讓它白費，
 *    也讓還沒逐家設定的廠商維持原本的行為（不會突然變成空的）。
 *    只取合作內容含這種形式的習慣，所以短影音跟圖文可以拿到不同答案。
 * 3. 都沒有就空陣列，小編自己點（跟以前一樣，只是不再硬塞一個 IG）。
 *
 * ⚠️ 第 2 步是過渡：等每家都在廠商卡上設定好，發布習慣那排就沒人讀了，那時候才可以拆掉它。
 */
export function getVendorDefaultPlatforms(
  vendor: Pick<Vendor, 'defaultPlatforms' | 'postingHabits'> | undefined,
  contentType: 'video' | 'post'
): string[] {
  const explicit = vendor?.defaultPlatforms?.[contentType];
  if (Array.isArray(explicit) && explicit.length > 0) return [...explicit];
  return platformsFromHabits(vendor?.postingHabits, contentType);
}

/** 從發布習慣推導某種內容形式的平台（去重、保留設定順序）。 */
export function platformsFromHabits(
  habits: PostingHabit[] | undefined,
  contentType: 'video' | 'post'
): string[] {
  const out: string[] = [];
  for (const h of habits || []) {
    if (!(h.contentTypes || []).includes(contentType)) continue;
    for (const p of h.platforms || []) if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 選擇器要顯示哪些平台＝內建清單 ＋ 這個廠商用過的自訂平台。
 * `extra` 是「已經存在這筆資料上的平台」——編輯舊貼文時一定要傳，
 * 否則廠商後來把某個自訂平台拿掉，那則舊貼文的平台就會從畫面上消失（但資料還在）。
 */
export function platformOptionsFor(
  vendor: Pick<Vendor, 'defaultPlatforms' | 'postingHabits'> | undefined,
  extra: string[] = []
): string[] {
  const seen = new Set(STANDARD_PLATFORMS);
  const out = [...STANDARD_PLATFORMS];
  const habitPlatforms = (vendor?.postingHabits || []).flatMap(h => h.platforms || []);
  for (const p of [...(vendor?.defaultPlatforms?.video || []), ...(vendor?.defaultPlatforms?.post || []), ...habitPlatforms, ...extra]) {
    if (p && !seen.has(p)) { seen.add(p); out.push(p); }
  }
  return out;
}

export interface PostingHabit {
  daysOfWeek: number[]; // 0-6
  time: string; // HH:mm
  contentTypes: string[]; // 'post', 'video'
  platforms: string[];
}

export type CooperationItem = 'short_video' | 'graphic_post';

export interface Editor {
  id?: string;
  name: string;
  /** 這位剪輯師的 LINE 群組 ID（藏鏡人在裡面）：交片送審時機器人發通知到這裡。見 src/lib/lineReviewNotify.ts */
  lineGroupId?: string;
  /** 這位剪輯師送審的片存進哪個 Google 雲端資料夾（「OO剪輯影片審核區（內部）」）。沒設＝謝謝剪輯影片審核區。只有後端寫（/api/editors/:id/review-folder） */
  reviewFolderId?: string;
  reviewFolderName?: string;
  linkedUserUid?: string; // 若此剪輯師有登入帳號，指向 users/{uid}；用來讓廠商管理的指派變動自動同步登入帳號的權限範圍
  createdAt: string;
  /**
   * 外包／內部（2026-10-21 使用者定義）：只有外包要請款。內部（自己的員工）剪的片不進任何請款。
   * 沒填＝外包（舊資料只有謝謝一位，他是外包）。
   */
  kind?: EditorKind;
  /**
   * 離職日（ISO）。有值＝離職：不出現在指派選單、登入停用，但歷史片與請款單照樣顯示名字。
   * ⚠️ 不再刪除剪輯師：刪了舊片會掛空。離職前先把手上的片與負責的 IP 改派（見 /api/editors/:id/leave）。
   */
  leftAt?: string;
  // ⚠️ 剪輯費設定不放這裡：editors 全部登入者都讀得到。放在 editorFeeRules/{editorId}（見 src/lib/editorFeeRulesStore.ts）
}

/**
 * 剪輯師自己的剪輯費（12-02 使用者：每個剪輯師算法不一樣）。存在 editorFeeRules/{editorId}，只有主管與本人讀得到。
 * 沒設＝公司預設（EDITOR_FEE_BY_TIER）。有設的人交片送審時把金額寫進 editorFee；計算走 src/lib/editorFeeRule.ts。
 */
/** 秒數分級的一級：maxSeconds 秒以下 amount 元；maxSeconds=null＝最後一級（以上） */
export interface EditorFeeTier { maxSeconds: number | null; amount: number }
export type EditorFeeRule =
  | { mode: 'fixed'; amount: number }
  | { mode: 'tiers'; tiers: EditorFeeTier[] };

export type EditorKind = 'external' | 'internal';
export const EDITOR_KIND_LABEL: Record<EditorKind, string> = { external: '外包', internal: '內部' };

export interface PauseRecord {
  from: string;      // YYYY-MM-DD 該次冷凍起始日
  until?: string;     // YYYY-MM-DD 該次冷凍實際/預計恢復日，留空＝尚未恢復（仍在冷凍中）
}

export interface MonthlyAdjustment {
  month: string;      // YYYY-MM，只對這個月的目標生效，月份一過自動不再套用
  videoDelta: number; // 影音目標增減（可負數＝扣片），例如加贈3支填 3
  reason: string;     // 原因，例如「7月開會決議加贈3支」
  createdAt: string;
}

export interface VendorTargetChange {
  fromMonth: string;  // YYYY-MM，從這個月(含)起生效，直到下一筆變更為止
  videos: number;     // 該期間每月影音支數
  posts: number;      // 該期間每月圖文篇數
  reason?: string;    // 原因，例如「8月起合約調整為4支」
  createdAt: string;
}

export interface DeficitEntry {
  month: string;   // YYYY-MM，通常是系統開始自動追蹤前、已經確定積欠的歷史月份
  owed: number;     // 該筆對起始欠片的加減，正數＝欠這麼多支、負數＝沖銷/抵銷這麼多支（直接加總進 baseline，不是delta）
  note?: string;
  createdAt: string;
}

export interface Vendor {
  id?: string;
  name: string;
  clientLineGroupId?: string; // 這個 IP 的客戶 LINE 群組（LINE 串接管理頁綁定；之後拍攝提醒發這裡）
  timetreeAliases?: string[]; // TimeTree 標題裡對這個 IP 的簡稱（例：漢源中醫＝「中醫」），拍攝同步靠它認 IP
  socialAccounts: SocialAccount[];
  postingHabits?: PostingHabit[];
  cooperationItems: CooperationItem[];
  monthlyTargetPosts?: number;   // 現行合約的每月圖文篇數＝targetHistory 最新一筆的數字；沒有 targetHistory 的舊資料就是唯一基準
  monthlyTargetVideos?: number;  // 同上，現行合約的每月影音支數
  targetHistory?: VendorTargetChange[]; // 合約片數的逐月變更紀錄；有這欄時取代 monthlyTargetVideos/Posts 當各月基準，
                                        // 只有變動的月份才留一筆，變更只影響 fromMonth(含)之後，不回溯改寫歷史月份的目標與欠片
  cooperationStartMonth?: string; // YYYY-MM，合作正式起算月；該月之前不列入任何目標/欠片/庫存追蹤，避免新客戶還沒開始拍就先冒出欠片
  weeklyPattern?: number[]; // 長度4，[第1週,第2週,第3週,第4週]目標影音支數（自然月每7天一段，第4段吸收月底剩餘天數）；不填則用 monthlyTargetVideos/4 平均攤提
  assignedUserIds?: string[]; // 藏鏡人（畫面上叫「藏鏡人」）：負責此IP拍攝的同事 uid（庫存警示、催片通知的對象）
  /** PM（2026-11-05）：盯這個 IP、盯藏鏡人的人（秀姨、David…），跟藏鏡人分開。催片通知藏鏡人＋PM 一起收 */
  pmUserIds?: string[];
  excludeFromStats?: boolean; // 勾選後不列入本月發文/欠片統計與提醒（內部帳號等不需追蹤進度）
  /**
   * 由非管理者建立、還沒被核准。核准前**不列入任何目標/欠片/庫存計算**。
   *
   * ⚠️ 跟 excludeFromStats 語意不同（那個是永久排除的內部帳號，這個是暫時未核准），
   *    但排除的效果一樣 —— 兩者一律走 `countsTowardTargets()`，不要分開判斷。
   * ⚠️ **刻意不做成 status 的新值**：EffectiveVendorStatus 被多處比對，
   *    動那個聯集的波及面遠大於加一個布林。待核准的廠商照樣出現在下拉選單、
   *    照樣能上傳毛片與建貼文，它只是不進統計。
   */
  pendingApproval?: boolean;
  monthlyAdjustments?: MonthlyAdjustment[]; // 單月加贈/扣片紀錄（可多筆），套用在 getEffectiveMonthlyTarget，只影響該月目標與欠片，不動每週節奏
  pauseHistory?: PauseRecord[]; // 歷次冷凍期紀錄（可多次），用來判斷「某個月」是否該排除該廠商的目標/欠片計算
  deficitEntries?: DeficitEntry[]; // 逐月回填的積欠支數明細（取代單一數字，加總就是起始欠片），系統從最後一筆的下個月開始自動接著累加
  manualDeficitBaseline?: number;   // 舊版單一數字校正欄位，僅在 deficitEntries 是空的時候才會被讀取（相容尚未遷移的舊資料）
  manualDeficitUpdatedAt?: string;  // 舊版校正時間，同上，只在沒有 deficitEntries 時作為自動累加的起算月份
  /** 預設剪輯師：沒逐支指派的片算他的，「還沒有片的日子」也只有他看得到（2026-11-30 使用者定義） */
  editorId?: string;
  editorName?: string; // Keep for display/fallback
  /**
   * 這家 IP 所有負責的剪輯師（含預設那位）。2026-11-30：一個 IP 可以給多位剪輯師（又生農場：謝謝＋思誼）。
   * 不是預設的人只看得到**逐支指派給他**的片，看不到別人的片、也看不到還沒有片的日子
   *（使用者：「沒發案給他他會覺得我們怎麼不發給他」）。
   * 讀一律走 editorRoster.vendorEditorIds()，舊資料沒有這欄＝只有預設那位。
   */
  editorIds?: string[];
  // 這個 IP 的毛片根資料夾（例如 自媒體IP代操/又生農場/剪輯）。
  // ⚠️ 只能由人用 Google Picker 指一次，**不能靠名稱去找**：我們的授權範圍是 drive.file，
  //    看不到「不是這個 app 建立的」資料夾，用名稱查會回 404。指過一次之後才進得去。
  rawFootageFolderId?: string;
  rawFootageFolderName?: string;  // 只為了讓畫面顯示人看得懂的名字，判斷一律用 id
  // 這個 IP 跨場次共用的 B-roll 素材庫（例如佐禾的「01-Broll下層素材庫」）。
  // 跟毛片根同樣的限制：命名各家不同、猜不出來，只能由人用 Picker 指一次。
  brollFolderId?: string;
  brollFolderName?: string;
  // 剪輯師在系統內上傳成片時，檔案落在這裡（例如 自媒體IP代操/大發/剪輯/成片）。
  // 系統以公司身分代傳 ⇒ 檔案算聚浪的，剪輯師不用登入 Google、也不用開資料夾權限給他。
  // 一樣只能由主管用 Picker 指一次（drive.file 看不到人工建的資料夾）。
  finishedFolderId?: string;
  finishedFolderName?: string;
  // 客戶看得到的資料夾（例如 00for客戶端/大發）。業主通過後系統自動複製一份成片進來。
  // ⚠️ 不是一上傳就複製：剪輯師是在業主審完之前就上傳的，客戶不能看到未定稿。
  clientFolderId?: string;
  clientFolderName?: string;
  selfPublishing?: boolean; // Vendor publishes by themselves
  /**
   * 發布稽核（2026-11-05）：準時 IP＝一定要在排定時間發（又生、縈寶、廣信、CWORKS、好正點、紅茶造咖）。
   * 準時 IP 查時間、沒發算漏發；彈性 IP（如自然風，做不出來就不發）沒發不算錯、不查時間。
   */
  strictTiming?: boolean;
  /** 這個 IP 的 FB 粉專 id（稽核去這裡看 FB 貼文）。不是機密，token 在伺服器 */
  metaFbPageId?: string;
  /** IG 掛在哪個粉專底下；不填＝跟 FB 同一個。廣信：FB 是旅行社粉專、IG 掛在孝文的粉專 */
  metaIgPageId?: string;
  /**
   * 封面規則（2026-11-05）：不填＝封面要是影片第一幀（剪輯師把封面畫面放在影片最前面，九成的片都這樣）。
   * 'custom'＝封面另外設計（好正點：同事重新設計、上面有影片標題）→ 封面檢查不判對錯，只給人目視。
   */
  coverMode?: 'first_frame' | 'custom';
  /** TikTok Business Suite 的帳號 ID（bs_id），TikTok 機器人（rpa/tiktok_calendar.py）用它切換帳號 */
  tiktokBsId?: string;
  /** TikTok 帳號名稱（tiktok.com/@ 後面那段）。客戶端已發布的貼文用它連到帳號首頁（TikTok 拿不到單篇網址，11-18） */
  tiktokHandle?: string;
  /**
   * 發在業主個人帳號、系統查不到的平台（11-18 廣信：FB 粉專是空殼，FB 實際發在孝文個人帳號，稽核天天報「沒看到」）。
   * 列在這裡的平台：發布稽核、發布前檢查、日報都跳過，畫面寫「發在個人帳號，系統不查」。
   */
  auditSkipPlatforms?: string[];
  /**
   * 業主審文案逐 IP 開放（12-02）：true＝小編按飛機會正式發進這個 IP 的客戶群組；
   * 沒勾＝測試（卡片只發管理者、貼文不標已送審）。見 src/lib/notify/kinds.ts resolvePerVendorMode。
   */
  captionReviewOpen?: boolean;
  defaultPlatforms?: VendorDefaultPlatforms; // 這個 IP 預設的發布平台（依內容形式分開），新增貼文時自動帶入；見 VendorDefaultPlatforms
  status?: 'active' | 'paused' | 'ended'; // 不填視同 active
  pausedUntil?: string;     // YYYY-MM-DD，冷凍期預計恢復日（僅 status='paused' 時有意義）
  endedAt?: string;         // YYYY-MM-DD 終止合作日期（僅 status='ended' 時有意義）。該日所屬月份(含)起不再累計新目標/短缺，
                            // 但既有欠片仍看得到、仍可用後續交付沖銷；沒填這欄的舊資料維持「整家立刻從追蹤中消失」的舊行為
  createdBy: string;
  createdAt: string;
}

export type PostStatus = 'draft' | 'scheduled' | 'published' | 'pending';

export interface Post {
  id?: string;
  vendorId: string;
  assetId?: string; // Link to Asset
  title: string;
  content: string;
  status: PostStatus;
  scheduledAt: string;
  targetMonth: string; // YYYY-MM
  type: string;
  contentType: 'video' | 'post';
  postUrl?: string;
  clientConfirmed: boolean;
  internalConfirmed: boolean;
  platforms: string[];
  publishedPlatforms?: string[]; // Platforms already published
  isRecognized?: boolean; // Explicit flag for service recognition
  createdBy: string;
  createdAt: string;
  /**
   * 'airDateBoard'＝藏鏡人在「排上片日」把毛片排到某天時系統自動建的待補中貼文（2026-10-21）。
   * 沒被小編動過（見 boardPosts.isUntouchedAutoPost）的才會被系統搬日期、改標題、刪除。
   */
  createdFrom?: string;
  /** 系統建立時用的標題。title 還等於它＝小編沒改過 */
  autoTitle?: string;
  /** 發布稽核結果（伺服器每分鐘寫），key＝平台 IG/FB。見 src/lib/publishAudit.ts */
  publishAudit?: PublishAudit;
  /** 這支是另外設計的封面（單支特例）→ 不做封面檢查 */
  customCover?: boolean;
  /** 系統確認各平台都發出去後自動改成已發布（2026-11-05）；missingConfirm＝當時內部檢核或業主審核沒勾 */
  autoPublished?: { at: string; platforms: string[]; missingConfirm: boolean };
  /**
   * 封面檢查（rpa/cover_check.py 在這台電腦用 ffmpeg 算的，正式站沒有 ffmpeg）。key＝平台。
   * status：ok＝封面是第一幀；mismatch＝不是（推 LINE）；review＝封面另外設計的 IP，請目視；skipped／error
   */
  coverCheck?: Record<string, { status: 'ok' | 'mismatch' | 'review' | 'skipped' | 'error'; distance?: number; coverUrl?: string; livePostId?: string; checkedAt?: string; note?: string; alertedAt?: string }>;
  /**
   * 業主審文案的過程（2026-11-16）：何時送審、業主怎麼確認的、業主意見、改字前的版本。見 src/lib/captionReview.ts。
   * ⚠️「業主確認了沒」仍然只看 clientConfirmed；這裡是補充紀錄，畫面狀態一律用 captionStatus(post) 推。
   */
  captionReview?: CaptionReview;
}

export type AssetType = 'video' | 'post';

/**
 * 交棒鏈：一支片從待剪到可排程要經過剪輯師→業主→小編數手，
 * 過去只靠 stage('raw'|'finished') + approved 兩個布林值表達，
 * 導致「這支現在球在誰手上、卡了幾天」在系統裡查不到，只能靠 LINE 對話追。
 * flowStage 就是那條交棒鏈本身；stage/approved 仍照舊維護（見 FLOW_STAGE_COMPAT），
 * 讓既有的庫存/欠片計算完全不受影響。
 */
export type AssetFlowStage =
  | 'to_edit'        // 待剪 — 球在剪輯師
  | 'client_review'  // 業主審核中 — 球在業主（剪輯師按「轉成片」後進入）
  | 'revising'       // 業主要改 — 球回剪輯師
  | 'to_upload'      // 業主已通過，待上傳雲端 — 球在剪輯師
  | 'ready';         // 可排程 — 球在小編

export type FlowOwnerRole = 'editor' | 'client' | 'social';

/** 每一棒的負責角色，用來在看板上顯示「球在誰手上」 */
export const FLOW_STAGE_OWNER: Record<AssetFlowStage, FlowOwnerRole> = {
  to_edit: 'editor',
  client_review: 'client',
  revising: 'editor',
  to_upload: 'editor',
  ready: 'social',
};

export const FLOW_STAGE_LABEL: Record<AssetFlowStage, string> = {
  to_edit: '待剪',
  client_review: '業主審核中',
  revising: '業主要改',
  to_upload: '待上傳雲端',
  ready: '可排程',
};

export const FLOW_OWNER_LABEL: Record<FlowOwnerRole, string> = {
  editor: '剪輯師',
  client: '業主',
  social: '小編',
};

/**
 * flowStage 與舊欄位的對照。每次推進 flowStage 都必須連帶寫入這組值，
 * 否則 vendorStatus 的庫存/欠片會算錯（raw=待剪素材、finished+approved=可用成片）。
 * 特別注意 'revising' 要把 stage 寫回 'raw' —— 這正是過去「退回後剪輯師看不到那支片」的破口。
 */
export const FLOW_STAGE_COMPAT: Record<AssetFlowStage, { stage: 'raw' | 'finished'; approved: boolean }> = {
  to_edit: { stage: 'raw', approved: false },
  revising: { stage: 'raw', approved: false },
  client_review: { stage: 'finished', approved: false },
  to_upload: { stage: 'finished', approved: false },
  ready: { stage: 'finished', approved: true },
};

/** 各棒停滯超過幾天就算卡住（看板轉紅、LINE 催） */
export const FLOW_STALE_DAYS: Record<AssetFlowStage, number> = {
  to_edit: 5,
  client_review: 3,
  revising: 3,
  to_upload: 2,
  ready: 7,
};

export interface FlowLogEntry {
  from?: AssetFlowStage;
  to: AssetFlowStage;
  at: string;
  byUid?: string;
  byName?: string;
  note?: string; // 例如業主退回原因
}

/**
 * 透過系統傳進公司 Drive 的一個檔案。
 *
 * 為什麼是獨立的 collection 而不是掛在 Asset 上，三個理由：
 *   ① 毛片是在 Asset 存在**之前**就上傳的（一次拍攝幾十個片段，對應 0 或 1 支素材）
 *   ② 一支素材日後會有多個成片（v1、業主退回後的 v2）
 *   ③ 未來的腳本／文件小檔直接用 kind:'doc' 沿用同一張表，架構不用動
 *
 * ⚠️ 一律由 server.ts 用 admin SDK 寫入，前端只讀不寫（見 firestore.rules）。
 */
/** broll＝補充畫面。**刻意不在 ERP 產生素材**：它不是交付品，
 *  產成素材會變成幽靈庫存，還會跑進剪輯師待辦與欠片計算。 */
export type UploadKind = 'raw' | 'final' | 'doc' | 'broll';

export interface AssetUpload {
  id?: string;
  kind: UploadKind;
  /** 預留：日後若把毛片改存別的地方（B2／R2），不用改這張表的結構 */
  storage: 'drive';
  vendorId: string;
  /**
   * IP 名稱快照。理由跟 Asset.vendorName 一樣：讀得到這筆紀錄的人不一定讀得到 vendor 文件，
   * 沒有快照畫面就會顯示「未知 IP」。
   */
  vendorName?: string;
  assetId?: string;
  /** 同一次「整批上傳」共用一個 batchId，事後要一起看或一起撤銷時用得到 */
  batchId?: string;

  driveFileId: string;
  driveFolderId: string;
  webViewLink?: string;
  md5Checksum?: string;

  fileName: string;
  sizeBytes: number;
  mimeType: string;

  /** ★ 逐支備註（例如「腳本第三段要改」）。整批上傳時也是一列一個。 */
  note?: string;
  /** YYYY-MM-DD。決定歸到哪個拍攝批次資料夾，用拍攝日不是上傳日。 */
  shotAt?: string;

  /** 這支檔案屬於哪一組毛片（＝ERP 的一支素材），例如「超好吃的金磚」 */
  groupName?: string;
  /** 該組的資料夾 id。檔案最終落在這裡，不是批次夾 */
  groupFolderId?: string;
  /** 拍攝批次夾 id，例如「2026／0131」那層 */
  batchFolderId?: string;

  uploadedByUid: string;
  uploadedByName?: string;
  createdAt: string;
}

/**
 * Drive 資料夾的對照表。
 * 文件 id 是可推導的字串（v1_{vendorId}_{kind}_{YYYY-MM}），所以永遠只要一次 getDoc，
 * 不需要 query、不需要索引。
 *
 * ⚠️ 執行期一律用 folderId，**絕不用名稱去 Drive 查** —— 名稱只是給人看的。
 */
export interface DriveFolderRef {
  id?: string;
  folderId: string;
  /** 人看的完整路徑，純粹除錯用 */
  path: string;
  vendorId: string;
  kind: 'raw' | 'final';
  /** YYYY-MM */
  month: string;
  createdAt: string;
}

export interface Asset {
  id?: string;
  vendorId: string;
  /**
   * IP 名稱快照。被逐支指名到「自己沒負責的 IP」的剪輯師讀不到那家 vendor 文件
   *（規則是逐文件評估的，指名只開那一支片，不開整家 IP），
   * 沒有這個快照的話他的工作台跟請款單都會顯示「未知 IP」。
   * 改派時順手寫入；舊素材可能沒有，所以是選填。
   */
  vendorName?: string;
  editorId?: string; // Link to freelance editor
  /**
   * 認列月份（YYYY-MM）。按「標記完成」時選定，預設當月；取消完成時清空。
   *
   * 為什麼需要：有些 IP（例如杜永霖）片子做完了、但上片時間由客戶決定，遲遲沒有貼文。
   * 已交的計算原本只認貼文，所以按「完成」只會把素材從庫存扣掉、卻不算交付，
   * 欠片反而 +1 —— 等於做完一支片被罰一次。
   *
   * 有了這個欄位，已交＝貼文 ＋ 已完成且有認列月份的素材，按完成對欠片就是中性的
   * （已交+1、庫存-1，互相抵銷）。
   *
   * 防重複計算：只認 status='used' 且**沒有** usedInPostId 的素材。
   * 掛在貼文上的素材由貼文那側計算，兩邊不會同時算到同一支。
   */
  recognizedMonth?: string;
  title: string;
  url?: string;
  /**
   * 這支素材在 Drive 上那一組毛片資料夾的 id（由「上傳毛片」建立時寫入）。
   *
   * 為什麼不只靠 `url`：`url` 是給人點的（存的是資料夾 webViewLink，所有既有畫面
   * 自動就有連結），但它是字串、會被人編輯，不能拿來當資料關聯的依據。
   * 孤兒對帳、日後「成片一鍵送客戶」都要拿 id 去比對。
   * ⚠️ 一律用 id 不用資料夾名稱：名稱會被改，而且每個 IP 底下都有一個叫「剪輯」的。
   */
  driveFolderId?: string;
  /**
   * 這支素材整體的剪輯方向，例如「針對中秋檔期，顏色要黃色調」。上傳毛片時填。
   * ⚠️ 剪輯師讀得到（卡片上會顯示），所以措辭是「這支片的資訊」不是派工指令。
   */
  editingBrief?: string;
  /**
   * 每個毛片片段一個短標籤，例如 [{ fileName: 'C0031.MP4', note: '大口吃' }]。
   *
   * **刻意的反正規化**：權威紀錄在 assetUploads，但規則擋住剪輯師讀那張表
   *（`assetUploads` 是 `!isEditorRole()`），而他們正是要看這些字的人。
   * 理由跟 vendorName 快照一樣：讀得到這支素材的人不一定讀得到另一份文件。
   * 1–5 筆的小陣列，跟著 asset 一起讀，不需要動任何規則的讀取範圍。
   */
  clipNotes?: { fileName: string; note: string; kind?: 'raw' | 'broll' }[];
  /**
   * 這支由內部自己剪，不派給外包剪輯師。
   *
   * ⚠️ 為什麼不能只把 editorId 留空：剪輯師工作台的過濾是
   *    `(!myEditorId || !a.editorId || a.editorId === myEditorId)` ——
   *    **editorId 空的片，每個被指派那家 IP 的剪輯師都看得到**。
   *    所以要一個明確的旗標把它從所有人的待辦裡拿掉，而不是靠留空。
   * ⚠️ 不要拿 editorId 塞一個假 id 來達成：那會污染請款與剪輯費的查詢。
   */
  internalEdit?: boolean;
  /**
   * 同事確認過的「這支預計哪天上」（YYYY-MM-DD）。排片頁按確認時寫入。
   *
   * 這是剪輯師那條「先剪哪一支」隊伍的唯一依據，也讓 getFlowDueInfo 對待剪素材
   * 終於算得出逾期／即將到期（以前待剪片掛不上貼文，那兩個權重恆為 0）。
   *
   * ⚠️ **是快照不是硬綁定**：社群日曆天天在動，那一格日後被挪走或刪掉，這個欄位不會自動變。
   *    排片頁重開時會跟當下的日曆比對、對不上就提示重排。不要為了同步寫一堆連動。
   * ⚠️ **只有同事按過確認才會有值。** 系統自己算出來的建議配對（buildSupplyPlan）
   *    在確認之前絕對不可以讓剪輯師看到 —— 那等於系統在派工，而配對其實還不存在。
   * ⚠️ 剪輯師改不了它（不在 firestore.rules 的 isEditorAssetUpdate 白名單）。
   */
  plannedAirDate?: string;
  /**
   * 上片日最後一次被排／被改的時間（ISO）。2026-10-22 起，見 editorQueue.ts 的 deadlineSince。
   * 排的時候交片期限就已經過了＝剪輯師那邊顯示「盡快」，不顯示「已超過 N 天」。
   */
  plannedAirSetAt?: string;
  /**
   * 這支毛片要給哪一篇小編貼文用（posts 的 id）。2026-10-20 起。
   *
   * 小編先排好一個月的標題＋日期（素材＝待補上），藏鏡人上架時選「這支是拍哪一篇」，
   * 或同事在「排上片日」把片拖到那篇貼文上。
   * ⚠️ **有值時上片日以貼文的 scheduledAt 為準**，plannedAirDate 只是快照。小編改日期不需要任何人同步。
   * ⚠️ 片剪好、業主通過後由 useBoundPostSync 自動掛上那篇貼文；貼文被刪或掛了別支就自動解除。
   * ⚠️ 剪輯師改不了它（不在 isEditorAssetUpdate 白名單）。
   */
  plannedPostId?: string;
  /**
   * 素材夠不夠剪：建檔時後端讀資料夾算出來的。2026-10-20 起。見 lib/rawCheck.ts。
   * `unreadable`＝系統看不到這個資料夾的內容（認領的資料夾、又沒有全範圍 token），不是「沒有素材」。
   */
  rawCheck?: RawCheck;
  /**
   * 剪輯師回報這支素材有問題（缺素材／檔案打不開／不清楚要剪什麼／其他）。2026-10-20 起。
   * 剪輯師可以寫（規則白名單），但 resolvedAt 只有內部人員能寫＝內部處理完了。
   */
  editorReport?: EditorReport;
  /**
   * 交片送審時系統上傳到「剪輯影片審核區」的檔案，每送審一次一筆（退片重送＝第 2 版）。2026-10-21 起。
   * 只有後端寫。最新一版是 reviewFiles[reviewFiles.length - 1]；業主通過後這支會被搬進 IP 成片夾當成片。
   */
  reviewFiles?: ReviewFile[];
  /** 送審歷程（每按一次交片送審附加一筆）。submittedAt 仍是最近一次。剪輯師只能附加 */
  submissions?: { version: number; submittedAt: string; byName?: string }[];
  /** 業主在預覽頁（/v/代碼）按「審核通過」的時間。後端寫；日後算送審→業主審完要多久 */
  clientApprovedAt?: string;
  /** 影片實際長度跟剪輯師選的分級（60 秒以下／以上）不符。內部看，不擋流程 */
  durationMismatch?: boolean;
  /**
   * 上片／歸片時這支在這一批裡的位置（0 起算）。一批片共用同一個 createdAt，
   * 同一批誰先剪靠它。server 建檔時寫入。見 lib/editOrder.ts。
   */
  batchIndex?: number;
  /**
   * 同事在「排剪輯順序」調過的位置（1 起算，同一個 IP 的待剪片之間比）。
   * 有值的排在沒調過的前面。剪輯師改不了（不在 isEditorAssetUpdate 白名單）。
   */
  editOrder?: number;
  /**
   * 同事指定的「預計交片日」（YYYY-MM-DD）。有值時取代「上片日往前推 EDIT_LEAD_DAYS 天」（10-28 起 2 天），
   * 並參與剪輯師清單的排序（急件仍最優先）。剪輯師改不了（不在 isEditorAssetUpdate 白名單）。
   */
  editDueDate?: string;
  /**
   * 建檔人名字快照：剪輯師讀不到 users 文件，有問題要知道找哪個窗口。
   * 2026-10-03 之後建的素材才有，舊素材不補。
   */
  createdByName?: string;
  type: AssetType;
  stage: 'raw' | 'finished';
  filmingDate?: string;
  category?: string; // e.g., '宣傳片', '教學'
  status: 'available' | 'used' | 'archived';
  // 作廢：這支素材不該存在（建重複了／建錯了）。跟「封存」是兩回事，別搞混：
  //   封存(archived) ＝ 業主暫時不用、可能回收；仍算剪輯師的工，**仍可請款**。
  //   作廢(voidedAt) ＝ 不請款、不算庫存、不出現在任何清單，但紀錄留著可回溯。
  // 刻意用欄位而不是加進 status enum：status 有 firestore.rules 的白名單驗證、
  // 又散在數十處判斷裡，加值的風險遠高於加欄位。
  voidedAt?: string;
  voidReason?: string;
  usedInPostId?: string;
  approved: boolean;
  /** @deprecated 拖曳排序已移除（拖一筆會覆寫整份清單且永不清除，反而讓新急件永遠排在後面）。改用 isUrgent。 */
  manualPriorityRank?: number;
  isUrgent?: boolean; // 急件：只影響這一筆、可隨時取消，看板置頂紅標
  flowStage?: AssetFlowStage; // 沒有值的是 migration 前的舊資料，用 deriveFlowStage() 推導
  flowSince?: string; // 進入目前這一棒的時間，用來算卡幾天
  revisionCount?: number; // 被業主退回過幾次
  revisionNote?: string; // 最近一次退回原因
  cloudUploadedAt?: string; // 剪輯師標記「已上傳雲端」的時間。這是請款月份的唯一認定依據，只寫一次不覆蓋
  // 剪輯師在系統內上傳到該 IP 成片夾的檔案（後端驗過真的在成片夾才寫）。
  // **每次上傳整份覆蓋**：改稿重傳只留最新版，送客戶的也只會是最新版。
  // 手動傳、回來只按標記的片沒有這欄 ⇒ 系統不知道是哪個檔，不會自動送客戶。
  finishedFiles?: { id: string; name: string; uploadedAt: string }[];
  // 業主通過（ready）後複製到客戶資料夾的副本。全部由後端 admin 寫入，前端與剪輯師都不寫。
  clientCopies?: { id: string; sourceId: string; name: string }[];
  clientCopiedAt?: string;
  // 有新成片等著送客戶。每日 cron 只掃這個旗標，送完清掉（Firestore 查不了「欄位不存在」）
  clientCopyPending?: boolean;
  /**
   * 影片長度分級，決定單價。剪輯師按「交片送審」時選，管帳可改。
   * 沒有值的是 2026-09-11 分級上線前的舊素材，仍走 editorFee / DEFAULT_EDITOR_FEE。
   */
  durationTier?: DurationTier;
  /**
   * 這支的剪輯費。優先序：editorFee（人工指定）→ durationTier 對照價 → DEFAULT_EDITOR_FEE。
   * 一律走 getAssetFee() 取值，不要自己 ?? 900。納入請款單後凍結。
   */
  editorFee?: number;
  billableEditorId?: string; // 計費歸屬，在上傳當下定案（不能事後查 vendor.editorId，那是即時值，換剪輯師會讓舊片的請款跑掉）
  editorInvoiceId?: string;  // 已納入哪張請款單。有值＝已請款過，規則保證只能 unset→set
  // 新舊帳盤點。切帳日前的片必須逐支確認；未填視同 needs_review，不會出現在剪輯師請款頁。
  legacySettlementStatus?: LegacySettlementStatus;
  legacySettledAt?: string;
  legacySettledAmount?: number;
  legacySettlementNote?: string;
  legacySettlementSource?: string;
  legacyReviewedAt?: string;
  legacyReviewedByUid?: string;
  flowLog?: FlowLogEntry[]; // 交棒歷程（取代過去匯出時手打、關窗即失的備註）
  submittedBy?: string; // 剪輯師送審時的 uid
  submittedAt?: string; // 剪輯師送審時間
  createdAt: string;
  createdBy: string;
}

/**
 * 用 stage/approved 反推交棒棒次。對照表是 FLOW_STAGE_COMPAT 的反向，
 * 唯一無法反推的是 client_review 與 to_upload（兩者 stage/approved 相同），
 * 一律當成 client_review（保守：假設業主還沒回覆，而不是假設已通過）。
 */
function legacyFlowStage(asset: Pick<Asset, 'stage' | 'approved'>): AssetFlowStage {
  if (asset.stage === 'raw') return 'to_edit';
  return asset.approved ? 'ready' : 'client_review';
}

/**
 * 取得一支素材目前的交棒棒次。
 *
 * ⚠️ flowStage 不是無條件可信的。2026-07-31 跑過一次 migration 把 flowStage 寫進正式站，
 * 但這套交棒鏈的程式碼至今沒有部署，線上跑的仍是只會寫 stage/approved 的舊版。
 * 因此小編在正式站按「轉為成片」「已審核」時，stage/approved 前進了，flowStage 卻停在 migration 當天的值
 * —— 已完成甚至已上傳的片，在剪輯師畫面上會變回「待剪」，逼他重按一次轉成片。
 *
 * 所以這裡改成：flowStage 只有在「跟 stage/approved 對得起來」時才採信，
 * 矛盾時一律以 stage/approved 為準（那兩個欄位是全系統都在維護的權威值）。
 * 這也讓資料自己癒合 —— 不需要每次程式碼落後就再跑一次 migration。
 */
export function deriveFlowStage(asset: Pick<Asset, 'stage' | 'approved' | 'flowStage'>): AssetFlowStage {
  const legacy = legacyFlowStage(asset);
  if (!asset.flowStage) return legacy;

  const compat = FLOW_STAGE_COMPAT[asset.flowStage];
  if (!compat) return legacy;

  // stage 可能是 undefined（更早期的資料），比照 legacyFlowStage 的判定視為 finished
  const stageMatches = (asset.stage === 'raw' ? 'raw' : 'finished') === compat.stage;
  const approvedMatches = !!asset.approved === compat.approved;

  // 對得起來才保留 flowStage —— 它比 stage/approved 多帶了資訊
  // （client_review 與 to_upload 在舊欄位上完全同值，只有 flowStage 分得出來）
  return stageMatches && approvedMatches ? asset.flowStage : legacy;
}

export interface DismissedHabit {
  id?: string;
  vendorId: string;
  habitTime: string;
  date: string; // YYYY-MM-DD
  createdAt: string;
}

/**
 * 預排時段的「單次調整」。
 *
 * postingHabits 是「每週三 11:30」這種規則，不是資料庫裡的一筆行程——日曆上的橘色預排
 * 是照規則畫出來的，沒有實體可以搬。所以把某一次預排拖到別天時，**不能**去改廠商的
 * 習慣設定：那會連同過去每一個月的日曆一起改掉，等於竄改歷史。
 *
 * 改成記一筆單次調整，只影響 fromDate 那一次，下一週照原規則出現。
 * 定位與 dismissedHabits 完全一樣（那個是「這次不用發」，這個是「這次改天發」）。
 *
 * ⚠️ fromDate 是這個時段**原本**該出現的那天，也是它的身分證：
 *    dismissedHabits 的比對、再次拖動、拖回原位都靠它，不可以改寫成 toDate。
 */
export interface PlannedSlotMove {
  id?: string;
  vendorId: string;
  habitTime: string; // HH:mm，要連同 vendorId 才認得出是哪一個習慣時段
  fromDate: string;  // YYYY-MM-DD 原本該出現的那天
  toDate: string;    // YYYY-MM-DD 挪到哪一天
  movedBy?: string;
  createdAt: string;
  updatedAt?: string;
}

/**
 * 單次「多加一個發片日」。2026-10-20 起。
 *
 * postingHabits 只能講「每週幾」，但康青龍這種「這週 1 支、下週 2 支、隔月倒過來」的節奏表達不了。
 * 做法＝週規則只設最少的那種當基準，多出來的那次在日曆上加一格（這個），不發的照舊按 X（dismissedHabits）。
 * ⚠️ 它本身就是一筆實體行程：要改天就直接改 date、不要了就整筆刪掉，不走 plannedSlotMoves／dismissedHabits。
 */
export interface ExtraSlot {
  id?: string;
  vendorId: string;
  date: string;        // YYYY-MM-DD
  time: string;        // HH:mm
  contentType: string; // 'video'
  createdBy?: string;
  createdAt: string;
}

export interface ReviewFile {
  version: number;
  /** 審核區（Google 雲端）的檔案 id。2026-10-30 起先傳 R2，Worker 1～2 分鐘內存一份進審核區後補上 */
  fileId?: string;
  /** R2 物件位置（review/<assetId>/v<版本>-<亂數>.<副檔名>）：給客戶手機播的那份。片定案（上傳雲端）就刪，另有 30 天自動刪 */
  r2Key?: string;
  size?: number;
  name: string;
  uploadedAt: string;
  /** 影片秒數（Google 處理完才有，晚幾分鐘補上） */
  durationSec?: number;
  /** 給客戶的預覽頁代碼：https://julongsocial.vercel.app/v/<previewToken> */
  previewToken?: string;
  /** 「知道連結可看」那條權限的 id，業主通過搬成片時關掉 */
  publicPermissionId?: string;
  /** 這一版的檔案已經被新版覆蓋刪掉（紀錄留著，檔案沒了） */
  deletedAt?: string;
}

export interface RawCheck {
  videoCount: number;
  fileCount: number;
  /** 影片總長（秒）。有任何一支還沒算出長度就不填，避免把「還在處理」當成「太短」 */
  totalSec?: number;
  checkedAt: string;
  unreadable?: boolean;
}

export type EditorReportReason = 'missing' | 'broken' | 'unclear' | 'other';

export const EDITOR_REPORT_REASON_LABEL: Record<EditorReportReason, string> = {
  missing: '缺素材',
  broken: '檔案打不開',
  unclear: '不清楚要剪什麼',
  other: '其他',
};

export interface EditorReport {
  reason: EditorReportReason;
  note?: string;
  at: string;
  byName?: string;
  /** 內部處理完的時間。有值＝不再算「需要處理」 */
  resolvedAt?: string;
}

export type BookingStatus = 'booked' | 'completed' | 'postponed' | 'cancelled';
export type BookingReason = 'client' | 'internal' | 'other';

export interface ShootBooking {
  id?: string;
  vendorId: string;
  scheduledDate: string; // YYYY-MM-DD
  status: BookingStatus;
  bookedByUid: string;
  bookedByName: string;
  reason?: BookingReason; // set when postponed/cancelled
  deliveredCount?: number; // set when completed
  previousBookingId?: string; // links to the booking this one rescheduled from
  createdAt: string;
  resolvedAt?: string;
  // 2026-10-29 起：同事主要在 TimeTree 登記拍攝，由 Cloudflare Worker 同步進來（見 src/lib/shootSync.ts）
  startTime?: string; // HH:mm，整天的行程沒有
  title?: string; // TimeTree 行程標題原文，例「大發超哥拍攝-Kai」
  source?: 'system' | 'timetree'; // 沒有＝舊資料，視同 system
  timetreeUuid?: string;
  changeLog?: { at: string; by: string; note: string }[];
  location?: string;
  crew?: string; // 拍攝人員，例「Kai、Irene」；TimeTree 標題「-」後面是人名時自動帶入
  note?: string; // 拍攝內容／備註
  expectedCount?: number; // 預計拍幾支
  /** 業主確認拍攝時間（2026-12-08，只由伺服器寫）。見 src/lib/shootConfirm.ts */
  clientConfirm?: import('./lib/shootConfirm').ShootConfirmState;
  /** 新預約 PM 核對＋通知客戶（2026-12-16，只由伺服器寫）。見 src/lib/shootBooking.ts */
  bookingCheck?: import('./lib/shootBooking').BookingCheckState;
  /** 藏鏡人出發前確認（2026-12-15，只由伺服器寫）。見 src/lib/shootStaffCheck.ts */
  staffConfirm?: import('./lib/shootStaffCheck').ShootStaffState;
  /** 收工回報（只由伺服器寫）。見 src/lib/shootWrap.ts；支數寫在 deliveredCount */
  wrapUp?: import('./lib/shootWrap').ShootWrapState;
  /** 在 LINE 改過時間、TimeTree 還是舊時間 from（「YYYY-MM-DD HH:mm」）→ 同步時不蓋回去 */
  timeOverride?: { from: string } | null;
}

// TimeTree 上「拍攝」以外、要顯示在拍攝行事曆的行程（諮詢／簽約／會議／數據分析，
// 以及不在系統 IP 名單內的拍攝）。只由 /api/shoot-sync 寫入，系統內唯讀。
export type CalendarEventCategory = '拍攝' | '諮詢' | '簽約' | '會議' | '數據分析';
export interface CalendarEvent {
  id?: string; // ＝ TimeTree uuid
  title: string;
  category: CalendarEventCategory;
  ip?: string;
  date: string; // YYYY-MM-DD（台北）
  startTime?: string;
  allDay: boolean;
  updatedAt: number;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string;
    email?: string;
    emailVerified?: boolean;
    isAnonymous?: boolean;
    tenantId?: string;
    providerInfo?: {
      providerId: string;
      displayName: string;
      email: string;
      photoUrl: string;
    }[];
  };
}
