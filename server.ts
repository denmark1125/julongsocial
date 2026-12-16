import { Readable } from "node:stream";
import express from "express";
import path from "path";
import cookieParser from "cookie-parser";
import dotenv from "dotenv";
import fetch from "node-fetch";
// 用subpath模組化API而不是 `import * as admin from "firebase-admin"`——
// 後者在tsx/Node的ESM載入器下，CJS命名空間互通有問題，admin.apps會是undefined整個爆掉；
// firebase-admin/app 等子路徑是原生ESM，不會有這個互通問題
import { getApps, initializeApp as initializeAdminApp, cert } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import * as crypto from "crypto";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { getAvailableVideoAssets, getOwedVideoCount, getVideoStockAlert, hasVideoTrackingScope, getDeficitBreakdown } from "./src/lib/vendorStatus.js";
// 交棒狀態的判定要跟前端同一份，不然推播說的「目前狀態」會跟畫面上不一致
import { deriveFlowStage, FLOW_STAGE_LABEL } from "./src/types.js";
import { vendorEditorIds, vendorIdsForEditor } from "./src/lib/editorRoster.js";
import { isDriveConfigured, getQuota, ensureFolder, ensureBatchFolder, sanitizeFolderName, ensureFileParent, getFile, getAccessToken, deleteFilePermanently, renameFile, copyFile, listFolderFiles, createResumableSession, getFileFull, moveFileFull, fetchFileRange, getThumbnailFull, setAnyoneReader, removePermission, isFullDriveConfigured, DriveNotConfiguredError } from "./src/lib/googleDrive.js";
import { summarizeFolder } from "./src/lib/rawFolder.js";
import { buildPendingListMessage, buildReminderMessage, buildReviewNotifyMessage, isPendingQuery, listPendingReviews, pickReviewReminders } from "./src/lib/lineReviewNotify.js";
import { BROLL_FOLDER_NAME, driveFolderIdFromUrl } from "./src/lib/driveNaming.js";
import { buildCaptionReviewMessages, canSendCaption, captionCoverFileId, captionPreviewToken, captionDateLabel, captionReplyText, isMonthKey, parseCaptionPostback, CAPTION_CARDS_MAX, CAPTION_MAX_LEN } from "./src/lib/captionReview.js";
import { diffSummaryLines } from "./src/lib/textDiff.js";
import { loadClientPortalData } from "./src/lib/clientPortalData.js";
import { isBookingChange, isShootUpcoming, planShootSync, toCalendarEvent, type TimetreeShootChange } from "./src/lib/shootSync.js";
import { buildCheckPlan, runPublishAudit } from "./src/lib/publishAuditJob.js";
import { lastShootDate } from "./src/lib/lastShoot.js";
import { NOTIFY_KIND_MAP, resolveNotifyMode, resolvePerVendorMode, type NotifyMode, type NotifyRules } from "./src/lib/notify/kinds.js";
import { bookingStateFor, buildBookingNotice, clientHasOtherTime, buildPmCheckMessage, dropTestBooking, nextBookingSend, parseBookingPostback, shouldAskPm, shouldSendBooking, type BookingCheckState, type BookingLike } from "./src/lib/shootBooking.js";
import { payableMessage, shouldRemindPayable } from "./src/lib/notify/payableNotice.js";
import { textToFlex, finalizeMessages, mentionAll, plainMentions, type FlexOptions } from "./src/lib/notify/flexCard.js";
import { buildMoveConfirmMessage, buildMovedMessage, buildStaffCheckMessage, dueStaff, moveUpdate, parsePicked, parseStaffPostback, staffDaysToScan, staffStateFor } from "./src/lib/shootStaffCheck.js";
import { buildNotShotMessage, buildWrapMessage, dropTestWrap, dueWrap, isCounted, parseWrapPostback, uploadedSince, wrapDaysToScan, wrapStateFor, type WrapBooking } from "./src/lib/shootWrap.js";
import { buildShootConfirmMessage, dropTestState, firstDueAt, isQuietHour, nextClientNotice, shootWhenLabel, taipeiAt, shouldNotifyClient, parseShootPostback, shootReplyText, slotCode, slotOf, staffShootText, stateFor, startAt, type ShootBookingLike } from "./src/lib/shootConfirm.js";
import { chaseMessage, chaseTimeFor, directAssetId, pickChases, type ChaseItem, type ChasePost } from "./src/lib/notify/reviewChase.js";
import { taipeiDay, taipeiTime } from "./src/lib/publishAudit.js";
import { listMetaPages } from "./src/lib/metaGraph.js";
import { isR2Configured, R2_PART_SIZE, createMultipartUpload, presignParts, completeMultipartUpload, headObject, presignGet, deleteObject, reviewObjectKey } from "./src/lib/r2.js";

dotenv.config();

// 原本用`import firebaseConfig from "./firebase-applet-config.json"`本機tsx沒事，
// 但Vercel prod是原生Node ESM，JSON import一定要帶import attribute(`with {type:"json"}`)
// 不同Node版本語法(assert/with)又不一致，改用readFileSync最穩定不挑版本
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const firebaseConfig = JSON.parse(readFileSync(path.join(__dirname, "firebase-applet-config.json"), "utf8"));

let adminAuth: any;
let adminDb: any;

// Initialize Firebase Admin
function initializeFirebaseAdmin() {
  try {
    if (getApps().length === 0) {
      console.log("Initializing Firebase Admin for project:", firebaseConfig.projectId);
      // Vercel serverless runtime不是GCP環境，沒有metadata server也沒有gcloud ADC檔，
      // initializeAdminApp若不帶明確憑證，任何真的碰Firestore/Auth的呼叫都會炸
      // "Could not load the default credentials"。改成從service account key環境變數讀憑證。
      const serviceAccountKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
      if (serviceAccountKey) {
        initializeAdminApp({
          credential: cert(JSON.parse(serviceAccountKey)),
          projectId: firebaseConfig.projectId,
        });
      } else {
        console.warn("FIREBASE_SERVICE_ACCOUNT_KEY not set, falling back to ADC (will fail outside GCP)");
        initializeAdminApp({
          projectId: firebaseConfig.projectId,
        });
      }
    }
    adminAuth = getAdminAuth(getApps()[0]);
    adminDb = getFirestore(getApps()[0], firebaseConfig.firestoreDatabaseId);
    console.log("Using Firestore database:", firebaseConfig.firestoreDatabaseId);
  } catch (e) {
    console.error("Firebase Admin Initialization Error:", e);
  }
}

const app = express();
const PORT = 3000;

// Start listening immediately to satisfy the platform's health check
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server is listening on port ${PORT}`);
});

// NAS 的 TimeTree 同步在廠商名單變動時會整本重送（約 500 筆、>100KB），預設 100KB 上限會擋掉，
// 而且 NAS 送失敗就不記狀態、下輪再整本重送 → 永遠卡住（11-09~11-11 實際發生）。只放寬這支。
// 先解析的會設 req._body，後面全域的 express.json 會自動跳過。
app.use("/api/shoot-sync", express.json({ limit: "2mb" }));

// LINE webhook 簽章驗證需要原始bytes，JSON.stringify(req.body)不保證跟LINE原始送來的一致，
// 所以在解析當下順便留一份原始buffer，只有LINE webhook那支API會用到，其他路由不受影響
app.use(express.json({
  verify: (req: any, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(cookieParser());

type AuthedRole = 'engineer' | 'manager' | 'employee' | 'editor' | 'chairman';
interface AuthedUser {
  uid: string;
  email?: string;
  role: AuthedRole;
  displayName?: string;
  linkedEditorId?: string;
  assignedVendorIds?: string[];
}

/**
 * 從請求裡認出是誰。
 *
 * 沿用這個專案既有的慣例：**idToken 放在 request body**（前端所有呼叫點都是這形狀，
 * 混用兩套只會製造 bug）；同時也接受 Authorization header，給沒有 body 的 GET 用。
 *
 * ⚠️ admin SDK 會繞過 firestore.rules，所以角色判斷一定要在這裡自己做，不能靠規則兜底。
 */
async function requireUser(req: any): Promise<AuthedUser> {
  if (!adminAuth || !adminDb) throw Object.assign(new Error("Firebase Admin 尚未初始化"), { httpStatus: 500 });
  const raw = req.body?.idToken || String(req.headers?.authorization || '').replace(/^Bearer /, '');
  if (!raw) throw Object.assign(new Error("缺少身分憑證"), { httpStatus: 401 });

  let decoded: any;
  try {
    decoded = await adminAuth.verifyIdToken(raw);
  } catch {
    throw Object.assign(new Error("身分憑證無效或已過期"), { httpStatus: 401 });
  }
  const snap = await adminDb.collection("users").doc(decoded.uid).get();
  // 沒有 users 文件＝不是系統建立的帳號（例如隨便一個 Google 帳號登入）。
  // 以前這裡會預設成 employee，等於任何 Google 帳號都能拿到 Drive 權杖。
  if (!snap.exists) throw Object.assign(new Error("這個帳號尚未被授權"), { httpStatus: 403 });
  const d = snap.data() || {};
  // 離職剪輯師（見 /api/editors/:id/leave）：Firebase 帳號已停用，這裡再擋一次舊的登入憑證
  if (d.disabledAt) throw Object.assign(new Error("這個帳號已停用"), { httpStatus: 403 });
  return {
    uid: decoded.uid,
    email: decoded.email,
    role: (d.role as AuthedRole) || 'employee',
    displayName: d.displayName || d.username,
    linkedEditorId: d.linkedEditorId || '',
    assignedVendorIds: d.assignedVendorIds || [],
  };
}

function sendAuthError(res: any, e: any) {
  const status = e?.httpStatus || 500;
  return res.status(status).json({ error: e?.message || "驗證失敗" });
}

/**
 * 上架毛片時藏鏡人選的「這支是拍哪一篇小編貼文」。2026-10-20 起，見 src/lib/postMatch.ts。
 *
 * ⚠️ 不相信前端：那篇必須是同一個 IP、影片、還沒掛素材、沒發布、沒被別支毛片綁走。
 *    不符合就不綁（素材照樣建），回傳原因讓畫面講清楚，片會留在「還沒排上片日」等同事排。
 * `claimed`：同一次請求裡已經綁走的貼文，避免一張表單兩支綁同一篇。
 */
/**
 * 素材夠不夠剪：讀資料夾裡的檔案算 rawCheck（幾支影片、總長）。2026-10-20 起，見 src/lib/rawCheck.ts。
 *
 * ⚠️ drive.file 只看得到系統自己建的檔案：認領的資料夾用它列會是空的（不是真的空）。
 *    所以先用一般 token，列不到東西再用全範圍 token；兩把都看不到時，認領的標 unreadable（不當成異常）。
 * ⚠️ 失敗不能擋建檔：檢查只是附加資訊，Drive 一時出錯就略過，之後可以從素材資料庫「重新檢查」。
 */
async function checkRawFolder(folderId: string, claimed: boolean) {
  try {
    const own = await listFolderFiles(folderId);
    if (own && own.length) return summarizeFolder(await withSubfolders(own, false));
    const full = await listFolderFiles(folderId, { full: true });
    if (full) return summarizeFolder(await withSubfolders(full, true));
    return summarizeFolder(claimed ? null : own);
  } catch (e: any) {
    console.warn("checkRawFolder failed:", folderId, e?.message);
    return null;
  }
}

/**
 * 把子資料夾裡的檔案也算進來（只往下一層）。同事常常在素材資料夾裡再分「A cam／B cam」或日期子夾，
 * 只看第一層會把整支片判成「資料夾是空的」（10-20 盤點：又生 8 支）。B-roll 子夾是補充畫面，不算素材。
 */
async function withSubfolders(files: Awaited<ReturnType<typeof listFolderFiles>> & {}, full: boolean) {
  const subs = files.filter(f => f.mimeType === 'application/vnd.google-apps.folder' && f.name !== BROLL_FOLDER_NAME && f.id);
  const nested = await Promise.all(subs.slice(0, 20).map(f => listFolderFiles(f.id!, { full }).catch(() => null)));
  return [...files, ...nested.flatMap(n => n || [])];
}

async function resolvePlannedPost(
  vendorId: string, postId: unknown, claimed: Set<string>
): Promise<{ fields: Record<string, string>; warning?: string }> {
  const id = String(postId || '').trim();
  if (!id) return { fields: {} };
  const snap = await adminDb.collection("posts").doc(id).get();
  const p = snap.data();
  const reject = (warning: string) => ({ fields: {}, warning });
  if (!snap.exists || !p) return reject("選的那篇貼文已經不存在");
  if (p.vendorId !== vendorId) return reject("選的貼文不是這個 IP 的");
  if (p.contentType === 'post') return reject("選的是圖文貼文");
  if (p.assetId && p.assetId !== 'to_be_added') return reject("選的貼文已經掛了別的片");
  if (p.status === 'published') return reject("選的貼文已經發布了");
  if (claimed.has(id)) return reject("同一篇貼文選了兩次，只有第一支綁上");
  const dup = await adminDb.collection("assets").where("plannedPostId", "==", id).limit(1).get();
  if (!dup.empty) return reject("那篇貼文已經有別支毛片了");
  claimed.add(id);
  // 上片日快照：以貼文為準，前 10 碼（scheduledAt 是本地時間字串）
  return { fields: { plannedPostId: id, plannedAirDate: String(p.scheduledAt || '').slice(0, 10) } };
}

/** Drive 沒設定時回 503，而不是讓路由整個炸掉 */
function requireDriveConfigured(res: any): boolean {
  if (isDriveConfigured()) return true;
  res.status(503).json({ error: "Drive 尚未設定（伺服器缺少 GOOGLE_OAUTH_* 環境變數）" });
  return false;
}

/**
 * 查公司 Drive 還剩多少。manager 以上才看得到。
 * 這支同時是「授權這條鏈通不通」的健康檢查：回得出 accountEmail 就代表 refresh token 還有效。
 */
app.get("/api/drive/quota", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role !== 'engineer' && me.role !== 'manager') {
      return res.status(403).json({ error: "只有管理者可以查看雲端容量" });
    }
    const q = await getQuota();
    const GB = (n: number) => Math.round(n / 1024 ** 3 * 10) / 10;
    return res.json({
      accountEmail: q.accountEmail,
      limitGB: GB(q.limitBytes),
      usageGB: GB(q.usageBytes),
      freeGB: GB(q.freeBytes),
      trashGB: GB(q.trashBytes),
      usagePct: q.limitBytes ? Math.round(q.usageBytes / q.limitBytes * 100) : 0,
    });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/quota failed:", e?.message);
    return res.status(502).json({ error: e?.message || "讀取 Drive 失敗" });
  }
});

/**
 * 一次性：建立 Drive 的根資料夾，把 id 記在 appConfig/drive。
 *
 * ⚠️ 根資料夾**必須由 API 自己建**。scope 是 `drive.file`，看不到「不是我們建的」資料夾，
 *    所以不能在設定裡填一個現成資料夾的 ID —— 填了也讀不到。
 * 重複呼叫是安全的：ensureFolder 找得到同名的就直接沿用。
 */
app.post("/api/admin/drive-bootstrap", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role !== 'engineer') return res.status(403).json({ error: "只有工程師可以初始化 Drive" });

    const rootName = req.body?.rootName || "聚浪社群系統";
    const rootFolderId = await ensureFolder(rootName);
    await adminDb.collection("appConfig").doc("drive").set({
      rootFolderId, rootName,
      createdAt: new Date().toISOString(),
      createdByUid: me.uid,
    }, { merge: true });

    return res.json({ rootFolderId, rootName });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive-bootstrap failed:", e?.message);
    return res.status(502).json({ error: e?.message || "初始化 Drive 失敗" });
  }
});

/** 剩這麼多以下就不給開新的上傳。系統不能有「安靜地把硬碟塞爆」這個選項。 */
const DRIVE_MIN_FREE_BYTES = 50 * 1024 ** 3;

async function getRootFolderId(): Promise<string> {
  const snap = await adminDb.collection("appConfig").doc("drive").get();
  const id = snap.data()?.rootFolderId;
  if (!id) throw Object.assign(new Error("Drive 尚未初始化，請先呼叫 /api/admin/drive-bootstrap"), { httpStatus: 409 });
  return id;
}

/**
 * 只給 Picker 用的短效憑證。
 *
 * 為什麼要單獨一支：「指定資料夾」發生在**還沒有資料夾的時候**，走 upload-context
 * 會被 VENDOR_FOLDER_UNSET 擋掉，變成雞生蛋的死結。
 * ⚠️ 限 engineer/manager —— 這顆 token 看得到我們建立的所有檔案。
 */
app.post("/api/drive/picker-auth", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    // 2026-10-01 從 manager/engineer 放寬到「非剪輯師」：認領流程要用這支開資料夾視窗，
    // 而認領是小編日常工作。這不是權限放寬 —— 真正的守門在寫入端：
    // set-vendor-folder（改 IP 根目錄）仍然自己鎖 manager/engineer，
    // 而這支吐出來的 token 是 drive.file 範圍，只動得了這個 app 建過或被挑過的檔案。
    if (me.role === 'editor') {
      return res.status(403).json({ error: "剪輯師無法使用系統上傳" });
    }
    return res.json({
      accessToken: await getAccessToken(),
      appId: (process.env.GOOGLE_OAUTH_CLIENT_ID || '').split('-')[0],
    });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/picker-auth failed:", e?.message);
    return res.status(502).json({ error: e?.message || "取得憑證失敗" });
  }
});

/**
 * 指定某個 IP 的毛片根資料夾。**只能由人在畫面上用 Google Picker 挑一次。**
 *
 * ⚠️ 為什麼一定要人挑：授權範圍是 `drive.file`，看不到「不是這個 app 建立的」資料夾。
 *    你們既有的 自媒體IP代操/{IP}/剪輯 是人工建的，拿名稱去查一定 404。
 *    但只要使用者透過 Picker 把它交給我們，那個資料夾就進入可存取範圍，之後都自動。
 * ⚠️ 中間那層每個 IP 都不一樣（剪輯／剪輯_謝／2 剪輯／毛片區），**不要試圖猜或寫死**。
 */
app.post("/api/drive/set-vendor-folder", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role !== 'engineer' && me.role !== 'manager') {
      return res.status(403).json({ error: "只有工程師或管理者可以設定資料夾" });
    }
    // vendorId 是選填：廠商還在建檔中（文件還不存在）的時候，這支只負責「驗這個資料夾
    // 我們存取得到嗎」，驗過後由前端連同廠商資料一起存。有帶 vendorId 才直接寫回。
    // field 決定寫哪一個欄位：毛片根或共用 B-roll 素材庫。**不要為了第二個欄位複製一支路由。**
    const { vendorId, folderId, field } = req.body || {};
    if (!folderId) return res.status(400).json({ error: "缺少 folderId" });
    // 毛片根／共用 B-roll／剪輯師成片／客戶端。不認得的值一律當毛片根（舊前端只送 raw/broll）
    const FIELD_KEYS = {
      raw: ['rawFootageFolderId', 'rawFootageFolderName'],
      broll: ['brollFolderId', 'brollFolderName'],
      finished: ['finishedFolderId', 'finishedFolderName'],
      client: ['clientFolderId', 'clientFolderName'],
    } as const;
    const target: keyof typeof FIELD_KEYS = field in FIELD_KEYS ? field : 'raw';

    if (vendorId) {
      const vSnap = await adminDb.collection("vendors").doc(vendorId).get();
      if (!vSnap.exists) return res.status(404).json({ error: "找不到這個 IP" });
    }

    // 真的去問 Google 一次。挑錯東西現在就要擋下來，不要等到第一次上傳才炸在使用者臉上。
    let info;
    try {
      info = await getFile(folderId);
    } catch (err: any) {
      if (err?.status === 404) {
        // 最常見的原因：操作的人在瀏覽器裡登入的是自己的 Google 帳號，
        // Picker 顯示的是他個人的雲端硬碟，挑出來的資料夾我們的公司授權當然看不到。
        return res.status(400).json({
          error: "選到的資料夾我們存取不到。請確認這個瀏覽器登入的是公司 Google 帳號，再挑一次。",
        });
      }
      throw err;
    }
    if (info.mimeType !== 'application/vnd.google-apps.folder') {
      return res.status(400).json({ error: "選到的不是資料夾" });
    }

    if (vendorId) {
      const [idKey, nameKey] = FIELD_KEYS[target];
      await adminDb.collection("vendors").doc(vendorId).set(
        { [idKey]: info.id, [nameKey]: info.name },
        { merge: true }
      );
    }

    return res.json({ folderId: info.id, folderName: info.name, field: target, saved: Boolean(vendorId) });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/set-vendor-folder failed:", e?.message);
    return res.status(502).json({ error: e?.message || "設定資料夾失敗" });
  }
});

/**
 * 批次資料夾的預設名稱。
 * ⚠️ 使用者指定用**半形斜線**（`2026/0924`）。既有的 126 個資料夾是全形 ／，
 *    所以新舊會並存，這是使用者知情後的決定。
 * ⚠️ 前端 RawFootageUpload 有一份同樣的實作，兩邊要一致，
 *    不然會建出兩個只差一個字元的資料夾。
 */
function defaultBatchName(shotAt?: string): string {
  const d = shotAt && /^\d{4}-\d{2}-\d{2}$/.test(shotAt) ? shotAt : new Date().toISOString().slice(0, 10);
  const [y, m, day] = d.split('-');
  return `${y}/${m}${day}`;
}

/**
 * 某一組毛片的目標資料夾 ＋ 一顆短效 token（給 Google Picker 用）。
 *
 * 一組＝一支素材＝一個資料夾（例如「超好吃的金磚」底下 1–5 個片段）。
 * 路徑是 {IP 的毛片根}/{拍攝批次}/{素材名稱}，批次那層可以不要。
 *
 * ⚠️ 為什麼是「先命名、再選檔案」而不是「先全部傳、回來分組」：
 *    相機檔名（C0031.MP4、DJI_0104.MOV）不帶任何資訊。整批傳完之後畫面上只剩一排
 *    無意義的名字，沒有人分得出哪幾支屬於哪一支素材，要分還得一支支點開看。
 *    **選檔案的那一刻是唯一知道分組的時刻**，所以資料夾必須在上傳前就建好。
 *
 * ⚠️ **一定要擋掉剪輯師。** 這顆 token 是 drive.file 範圍，拿到它就看得到我們建立的
 *    所有檔案（所有 IP 的毛片成片），對外包來說權限太大。本輪剪輯師完全不碰 Drive。
 */
app.post("/api/drive/group-folder", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "剪輯師無法使用系統上傳" });

    const { vendorId, shotAt, batchName, groupName, sub } = req.body || {};
    if (!vendorId) return res.status(400).json({ error: "缺少 vendorId" });
    const group = sanitizeFolderName(String(groupName || '').trim());
    if (!group) return res.status(400).json({ error: "請先幫這支素材取名字" });

    const vSnap = await adminDb.collection("vendors").doc(vendorId).get();
    if (!vSnap.exists) return res.status(404).json({ error: "找不到這個 IP" });
    const vendor = vSnap.data() || {};
    const vendorName = vendor.name || vendorId;

    const rawRootFolderId = vendor.rawFootageFolderId;
    if (!rawRootFolderId) {
      // 前端靠這個代碼決定要不要跳「先指定資料夾」，所以不要改這個字串
      return res.status(409).json({
        error: "VENDOR_FOLDER_UNSET",
        message: `「${vendorName}」還沒指定毛片要放在雲端哪個資料夾。`,
      });
    }

    // 容量預檢擋在最前面：與其讓人傳到一半被 Google 打回票，不如現在就說清楚。
    // Picker 的錯誤是 Google 自己顯示的，我們攔不到。
    const quota = await getQuota();
    if (quota.freeBytes < DRIVE_MIN_FREE_BYTES) {
      return res.status(507).json({
        error: "DRIVE_QUOTA_LOW",
        message: `公司雲端硬碟只剩 ${Math.round(quota.freeBytes / 1024 ** 3)} GB，已暫停上傳以免塞爆。請先清理或擴充容量。`,
        freeGB: Math.round(quota.freeBytes / 1024 ** 3 * 10) / 10,
      });
    }

    // 批次（日期）資料夾是**選配**。你們的實際結構兩種都有：
    //   又生農場／祥濱  剪輯/2026／0131/素材名稱/     ← 有日期層
    //   彭彭            剪輯/01毛片備份/素材名稱/      ← 沒有日期層
    // 前端傳空字串＝不要這一層，素材資料夾直接建在該 IP 的毛片根底下。
    // ⚠️ 空字串與「沒帶這個欄位」意思不同：沒帶＝用預設日期名。
    const wantsBatch = !(typeof batchName === 'string' && batchName.trim() === '');
    const batch = wantsBatch ? sanitizeFolderName(String(batchName || defaultBatchName(shotAt))) : '';
    const parentId = wantsBatch
      ? await ensureBatchFolder({ rawRootFolderId, batchName: batch })
      : rawRootFolderId;

    const groupFolderId = await ensureFolder(group, parentId);

    // sub='broll'：補充畫面放在這支素材資料夾底下再一層。
    // 祥濱既有的就是這個寫法，名稱由 driveNaming.ts 統一（前後端共用同一個字串）。
    const targetId = sub === 'broll'
      ? await ensureFolder(BROLL_FOLDER_NAME, groupFolderId)
      : groupFolderId;
    // ⚠️ 只拿來顯示（Picker 標題、畫面上的「已建資料夾」）。用 › 不用斜線：
    //    批次名稱本身可能含半形斜線，混在一起會看不出層級。
    const path = [vendor.rawFootageFolderName || '', batch, group, sub === 'broll' ? BROLL_FOLDER_NAME : '']
      .filter(Boolean).join(' › ');

    // 可推導的 doc id ⇒ 之後永遠只要一次 getDoc，不需要查詢也不需要索引。
    // 這張表同時是孤兒對帳的依據：這裡有紀錄、assetUploads 卻沒有，就是傳了沒登記。
    // ⚠️ 文件 id 裡的 `/` 會被 Firestore 當成子集合路徑，而批次名現在可能含半形斜線
    //（例如 2026/0924）。這裡單獨換掉，不要直接用資料夾名稱當 id。
    const idPart = (v: string) => v.replace(/[/.]/g, '_');
    await adminDb.collection("driveFolders")
      .doc(`v3_${vendorId}_${sub === 'broll' ? 'broll' : 'raw'}_${idPart(batch) || 'root'}_${idPart(group)}`).set({
        folderId: targetId, parentFolderId: parentId, path,
        vendorId, kind: sub === 'broll' ? 'broll' : 'raw', batchName: batch, groupName: group,
        createdAt: new Date().toISOString(), createdByUid: me.uid,
      }, { merge: true });

    return res.json({
      // groupFolderId 就是這次要傳進去的那一層：sub='broll' 時是 B-roll 子資料夾
      groupFolderId: targetId, groupName: group, batchName: batch, path, vendorName,
      accessToken: await getAccessToken(),
      // Picker 在 drive.file 範圍下要知道是哪個 Cloud 專案在存取檔案，
      // 那就是 client ID 最前面那串專案編號。從既有環境變數推導，不另開一個。
      appId: (process.env.GOOGLE_OAUTH_CLIENT_ID || '').split('-')[0],
      freeGB: Math.round(quota.freeBytes / 1024 ** 3 * 10) / 10,
    });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/group-folder failed:", e?.message);
    return res.status(502).json({ error: e?.message || "準備上傳失敗" });
  }
});

/**
 * 這個 IP 共用的 B-roll 素材庫：上傳目標 ＋ 一顆短效 token。
 *
 * 跟 group-folder 的差別：**它不屬於任何一支素材**，跨場次累積（佐禾那個 46 檔 7.96 GB
 * 就是這種）。所以沒有日期夾、沒有素材名稱，檔案直接進人工指定的那個資料夾。
 *
 * ⚠️ 一樣擋掉剪輯師：token 是 drive.file 範圍，拿到就看得到我們建立的所有檔案。
 */
app.post("/api/drive/library-upload-target", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "剪輯師無法使用系統上傳" });

    const { vendorId } = req.body || {};
    if (!vendorId) return res.status(400).json({ error: "缺少 vendorId" });

    const vSnap = await adminDb.collection("vendors").doc(vendorId).get();
    if (!vSnap.exists) return res.status(404).json({ error: "找不到這個 IP" });
    const vendor = vSnap.data() || {};
    const vendorName = vendor.name || vendorId;

    if (!vendor.brollFolderId) {
      // 前端靠這個代碼決定要不要跳「先指定資料夾」，所以不要改這個字串
      return res.status(409).json({
        error: "VENDOR_BROLL_FOLDER_UNSET",
        message: `「${vendorName}」還沒指定共用 B-roll 資料夾。`,
      });
    }

    const quota = await getQuota();
    if (quota.freeBytes < DRIVE_MIN_FREE_BYTES) {
      return res.status(507).json({
        error: "DRIVE_QUOTA_LOW",
        message: `公司雲端硬碟只剩 ${Math.round(quota.freeBytes / 1024 ** 3)} GB，已暫停上傳以免塞爆。請先清理或擴充容量。`,
        freeGB: Math.round(quota.freeBytes / 1024 ** 3 * 10) / 10,
      });
    }

    return res.json({
      folderId: vendor.brollFolderId,
      path: vendor.brollFolderName || '',
      vendorName,
      accessToken: await getAccessToken(),
      appId: (process.env.GOOGLE_OAUTH_CLIENT_ID || '').split('-')[0],
      freeGB: Math.round(quota.freeBytes / 1024 ** 3 * 10) / 10,
    });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/library-upload-target failed:", e?.message);
    return res.status(502).json({ error: e?.message || "準備上傳失敗" });
  }
});

/**
 * 共用 B-roll 上傳收尾：只留紀錄。
 *
 * ⚠️ **不建 Asset、不核銷拍攝預約。** 這些檔案不是交付品，
 *    產成素材會變成幽靈庫存，還會跑進剪輯師待辦與欠片計算。
 */
app.post("/api/drive/record-library-uploads", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "剪輯師無法使用系統上傳" });

    const { vendorId, files } = req.body || {};
    if (!vendorId || !Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: "缺少 vendorId / files" });
    }
    if (files.length > 100) return res.status(400).json({ error: "一次最多 100 個檔案" });

    const vSnap = await adminDb.collection("vendors").doc(vendorId).get();
    if (!vSnap.exists) return res.status(404).json({ error: "找不到這個 IP" });
    const vendor = vSnap.data() || {};
    const folderId = vendor.brollFolderId;
    if (!folderId) return res.status(409).json({ error: "VENDOR_BROLL_FOLDER_UNSET" });
    const vendorName = vendor.name || vendorId;

    const now = new Date().toISOString();
    const recorded: any[] = [];
    const rejected: any[] = [];

    for (const f of files) {
      try {
        // 不相信前端給的 fileId：向 Google 確認它存在、而且真的在這個資料夾裡
        const info = await ensureFileParent(f.driveFileId, folderId, folderId);
        await adminDb.collection("assetUploads").doc().set({
          kind: 'broll', storage: 'drive',
          vendorId, vendorName,
          assetId: null,          // 共用素材庫不屬於任何一支素材
          batchId: null, batchFolderId: null,
          groupName: null, groupFolderId: null,
          driveFileId: info.id, driveFolderId: folderId,
          webViewLink: info.webViewLink || null,
          md5Checksum: info.md5Checksum || null,
          fileName: info.name, sizeBytes: info.sizeBytes, mimeType: info.mimeType,
          note: f.note || null,
          shotAt: null,
          uploadedByUid: me.uid,
          uploadedByName: me.displayName || me.email || null,
          createdAt: now,
        });
        recorded.push({ fileName: info.name, sizeBytes: info.sizeBytes });
      } catch (err: any) {
        rejected.push({ driveFileId: f.driveFileId, reason: err?.message || "查不到這個檔案" });
      }
    }
    return res.json({ recorded, rejected, folderName: vendor.brollFolderName || '' });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/record-library-uploads failed:", e?.message);
    return res.status(502).json({ error: e?.message || "登記失敗" });
  }
});

/* 11-19：上傳素材不再自動核銷拍攝預約（拍過沒＝看日期，見 src/lib/shootSync.ts isShootDone） */

/**
 * 收尾：把這次上傳的每一組登記成 ERP 的一支素材。
 *
 * 檔案在 Picker 上傳時就已經落在正確的資料夾了（前端先打 group-folder 拿到 id 才開 Picker），
 * 所以**這裡不搬檔**，只做三件事：向 Google 確認檔案真的在、建素材、寫 assetUploads。
 *
 * ERP 與資料夾的連動有三層，缺一不可：
 *   素材 → 資料夾（給人點）  asset.url ＝ 資料夾 webViewLink，既有「素材連結」UI 自動生效
 *   素材 → 資料夾（給程式）  asset.driveFolderId，不依賴會被人編輯的網址字串
 *   資料夾 → 素材            assetUploads 每個片段一筆，帶 assetId / groupFolderId
 *
 * ⚠️ **不相信前端給的任何東西。** 每個 fileId 都用 ensureFileParent 向 Google 確認過
 *    存在、而且確實在這一組的資料夾裡，否則任何登入者都能塞一筆「我上傳了」進來。
 * ⚠️ admin SDK 會繞過 firestore.rules，所以角色判斷一定要在這裡自己做。
 */
app.post("/api/drive/commit-groups", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "剪輯師無法使用系統上傳" });

    const { vendorId, shotAt, groups } = req.body || {};
    if (!vendorId || !Array.isArray(groups) || groups.length === 0) {
      return res.status(400).json({ error: "缺少 vendorId / groups" });
    }
    if (groups.length > 30) return res.status(400).json({ error: "一次最多 30 支素材" });
    const fileCount = groups.reduce((n: number, g: any) => n + (g.files?.length || 0) + (g.brollFiles?.length || 0), 0);
    if (fileCount === 0) return res.status(400).json({ error: "每一支素材至少要有一個片段" });
    if (fileCount > 100) return res.status(400).json({ error: "一次最多 100 個檔案" });

    const vSnap = await adminDb.collection("vendors").doc(vendorId).get();
    if (!vSnap.exists) return res.status(404).json({ error: "找不到這個 IP" });
    const vendorName = vSnap.data()?.name || vendorId;

    const now = new Date().toISOString();
    const created: any[] = [];
    const claimedPosts = new Set<string>();
    const failed: any[] = [];

    for (const [batchIndex, g] of groups.entries()) {
      const groupName = sanitizeFolderName(String(g.name || '').trim());
      const groupFolderId = String(g.groupFolderId || '');
      if (!groupName || !groupFolderId) {
        failed.push({ name: g.name || '(未命名)', reason: "這一組沒有名字或沒有資料夾" }); continue;
      }
      if (!Array.isArray(g.files) || g.files.length === 0) {
        failed.push({ name: groupName, reason: "這一組沒有檔案" }); continue;
      }
      const rawList = g.files;
      try {
        const checked: any[] = [];
        for (const f of rawList) {
          // 檔案本來就該在這個資料夾裡；ensureFileParent 是冪等的，
          // 在對的位置就只做一次 getFile，等於「向 Google 確認它真的存在且在這裡」。
          const info = await ensureFileParent(f.driveFileId, groupFolderId, groupFolderId);
          checked.push({ info, note: f.note || null, kind: 'raw' as const });
        }

        // B-roll：補充畫面，放在這支素材底下的 B-roll 子資料夾。
        // ⚠️ **刻意不另外建 Asset** —— 它不是交付品，產成素材會變成幽靈庫存，
        //    還會跑進剪輯師待辦清單與欠片計算。只歸檔、只留上傳紀錄。
        const brollList = Array.isArray(g.brollFiles) ? g.brollFiles : [];
        if (brollList.length) {
          const brollFolderId = await ensureFolder(BROLL_FOLDER_NAME, groupFolderId);
          for (const f of brollList) {
            const info = await ensureFileParent(f.driveFileId, brollFolderId, brollFolderId);
            checked.push({ info, note: f.note || null, kind: 'broll' as const });
          }
        }

        // 素材建檔。欄位刻意跟畫面上人工建檔（handleAddAsset）一字不差，
        // 少一個 status/approved 就會在交棒看板上變成幽靈卡。
        const folderInfo = await getFile(groupFolderId);
        const planned = await resolvePlannedPost(vendorId, g.plannedPostId, claimedPosts);
        const assetRef = adminDb.collection("assets").doc();
        await assetRef.set({
          title: groupName,
          // 給人點的連結：點進去就是那一組的全部片段
          url: folderInfo.webViewLink || '',
          // 給程式用的外鍵：網址被改掉也還在，孤兒對帳與日後送客戶都靠它
          driveFolderId: groupFolderId,
          vendorId,
          vendorName,
          // 空字串＝跟著 IP 的負責剪輯師走（getWorkingEditorId 的退路），
          // 有值＝逐片指名，那位剪輯師即使沒被指派這家 IP 也看得到這一支。
          editorId: String(g.editorId || '').trim(),
          // 內部自己剪：不進任何外包剪輯師的待辦（見 EditorAssetQueue 的 myVideos 過濾）
          internalEdit: Boolean(g.internalEdit),
          category: String(g.category || '').trim() || '未分類',
          // 整支片的剪輯方向，以及每個片段的短標籤。
          // clipNotes 是刻意的反正規化：權威紀錄在 assetUploads，但規則擋住剪輯師讀那張表，
          // 而他們正是要看這些字的人（理由同 vendorName 快照）。
          editingBrief: String(g.brief || '').trim(),
          clipNotes: checked.map((c: any) => ({
            fileName: c.info.name,
            note: c.note || '',
            kind: c.kind,
          })),
          type: 'video',
          stage: 'raw',
          filmingDate: shotAt || now.slice(0, 10),
          status: 'available',
          approved: false,
          createdAt: now,
          // 同一批共用同一個 createdAt，誰先剪就靠這個（＝同事在畫面上排的順序）。見 lib/editOrder.ts
          batchIndex,
          createdBy: me.uid,
          // 剪輯師讀不到 users 文件，名字要快照下來，他才知道有問題找誰
          createdByName: me.displayName || me.email || '',
          // 綁小編貼文（有選而且驗證通過才有）。上片日跟著那篇走，見 src/lib/boundPosts.ts
          ...planned.fields,
        });

        for (const c of checked) {
          // ⚠️ driveFolderId 要用檔案**實際所在**的資料夾，B-roll 在子資料夾裡。
          //    寫成 groupFolderId 的話日後對帳會找錯地方。
          const actualFolderId = c.info.parents?.[0] || groupFolderId;
          await adminDb.collection("assetUploads").doc().set({
            kind: c.kind, storage: 'drive',
            vendorId, vendorName,
            assetId: assetRef.id,
            batchId: groupFolderId,
            batchFolderId: folderInfo.parents?.[0] || null,
            groupName, groupFolderId,
            driveFileId: c.info.id, driveFolderId: actualFolderId,
            webViewLink: c.info.webViewLink || null,
            md5Checksum: c.info.md5Checksum || null,
            fileName: c.info.name, sizeBytes: c.info.sizeBytes, mimeType: c.info.mimeType,
            note: c.note,
            shotAt: shotAt || null,
            uploadedByUid: me.uid,
            uploadedByName: me.displayName || me.email || null,
            createdAt: now,
          });
        }

        // 素材夠不夠剪（剪輯師卡片與內部「需要處理」用）
        const rawCheck = await checkRawFolder(groupFolderId, false);
        if (rawCheck) await assetRef.update({ rawCheck });


        created.push({
          assetId: assetRef.id, name: groupName,
          fileCount: checked.filter((c: any) => c.kind === 'raw').length,
          brollCount: checked.filter((c: any) => c.kind === 'broll').length,
          folderUrl: folderInfo.webViewLink || '',
          postWarning: planned.warning || null,
        });
      } catch (err: any) {
        failed.push({ name: groupName, reason: err?.message || "這一組處理失敗" });
      }
    }

    return res.json({ created, failed });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/commit-groups failed:", e?.message);
    return res.status(502).json({ error: e?.message || "登記失敗" });
  }
});

/**
 * 認領：把同事**已經在雲端建好、也丟好檔案**的資料夾，一次收成 N 支素材。
 *
 * 為什麼是這個方向（2026-10-01，第一週同事棄坑之後）：
 * 他們的習慣是先在 Drive（多半是本機的 Drive 桌面版）建資料夾、把影片拖進去就走人。
 * 系統原本要求反過來——先回來建檔才拿得到資料夾——所以變成多一道手續，同事直接不用了。
 * 認領取代的是「在素材資料庫一支一支人工建檔」，**不是多出來的一步**：
 * 一次拍攝從「回系統 5 次」變成「回系統按 1 次」。
 *
 * ⚠️ 資料夾是人在 Picker 裡挑的，所以**不需要**這個 IP 事先指定過毛片根目錄，
 *    也不需要後端有能力列出別人建的資料夾（那是 drive.file 做不到的事）。
 * ⚠️ **一定要擋重複認領**：同事手滑按兩次就會多一倍素材，而那些幽靈片會進剪輯師
 *    待辦、庫存與欠片計算。靠 assets.driveFolderId 查，已經有人認領過就跳過。
 */
app.post("/api/drive/claim-folders", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "剪輯師無法使用系統上傳" });

    const { vendorId, folders, shotAt, category, editorId, internalEdit } = req.body || {};
    if (!vendorId || !Array.isArray(folders) || folders.length === 0) {
      return res.status(400).json({ error: "缺少 vendorId / folders" });
    }
    if (folders.length > 30) return res.status(400).json({ error: "一次最多 30 支素材" });

    const vSnap = await adminDb.collection("vendors").doc(vendorId).get();
    if (!vSnap.exists) return res.status(404).json({ error: "找不到這個 IP" });
    const vendorName = vSnap.data()?.name || vendorId;

    const now = new Date().toISOString();
    const created: any[] = [];
    const claimedPosts = new Set<string>();
    const skipped: any[] = [];
    const failed: any[] = [];

    for (const [batchIndex, f] of folders.entries()) {
      const folderId = String(f?.id || '');
      if (!folderId) { failed.push({ name: f?.name || '(未命名)', reason: "沒有資料夾 id" }); continue; }
      try {
        // 向 Google 確認它真的存在、而且真的是資料夾（不相信前端送上來的東西）
        const info = await getFile(folderId);
        if (info.mimeType !== 'application/vnd.google-apps.folder') {
          failed.push({ name: info.name || folderId, reason: "這不是資料夾" }); continue;
        }

        // 重複認領防護
        const dup = await adminDb.collection("assets").where("driveFolderId", "==", folderId).limit(1).get();
        if (!dup.empty) {
          skipped.push({ name: info.name, reason: "這個資料夾已經有對應的素材了" }); continue;
        }

        const planned = await resolvePlannedPost(vendorId, f?.plannedPostId, claimedPosts);
        const assetRef = adminDb.collection("assets").doc();
        await assetRef.set({
          // 資料夾名稱就是素材名稱。同事本來就會好好命名，不另外要他們再打一次。
          title: info.name,
          url: info.webViewLink || '',
          driveFolderId: folderId,
          vendorId,
          vendorName,
          editorId: String(editorId || '').trim(),
          internalEdit: Boolean(internalEdit),
          // 逐支分類；前端沒帶就退回這批的預設值（舊版前端只送批次層的 category）
          category: String(f?.category || category || '').trim() || '未分類',
          // 整支片的剪輯方向。逐支給（跟上傳毛片那條路一致），剪輯師的卡片上直接看得到。
          // ⚠️ 空字串也要寫進去，不要用 undefined —— Firestore 會整個略過該欄位，
          //    之後在畫面上改成空白時會變成「改不掉」。
          editingBrief: String(f?.brief || '').trim(),
          type: 'video',
          stage: 'raw',
          filmingDate: shotAt || now.slice(0, 10),
          status: 'available',
          approved: false,
          createdAt: now,
          // 同一批共用同一個 createdAt，誰先剪就靠這個（＝同事在畫面上排的順序）。見 lib/editOrder.ts
          batchIndex,
          createdBy: me.uid,
          // 剪輯師讀不到 users 文件，名字要快照下來，他才知道有問題找誰
          createdByName: me.displayName || me.email || '',
          // 綁小編貼文（有選而且驗證通過才有）。上片日跟著那篇走，見 src/lib/boundPosts.ts
          ...planned.fields,
        });

        // 跟 commit-groups 一樣留一筆資料夾紀錄，日後孤兒對帳才對得上。
        // ⚠️ 文件 id 不能含 `/`（Firestore 會當成子集合路徑），所以直接用 folderId 當 id。
        await adminDb.collection("driveFolders").doc(`claim_${folderId}`).set({
          folderId, parentFolderId: info.parents?.[0] || null,
          path: info.name, vendorId, kind: 'raw',
          batchName: '', groupName: info.name,
          claimed: true,
          createdAt: now, createdByUid: me.uid,
        }, { merge: true });

        // 素材夠不夠剪。認領的資料夾 drive.file 看不到內容，見 checkRawFolder
        const rawCheck = await checkRawFolder(folderId, true);
        if (rawCheck) await assetRef.update({ rawCheck });

        created.push({ assetId: assetRef.id, name: info.name, folderUrl: info.webViewLink || '', postWarning: planned.warning || null });
      } catch (err: any) {
        failed.push({ name: f?.name || folderId, reason: err?.message || "這個資料夾處理失敗" });
      }
    }


    return res.json({ created, skipped, failed });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/claim-folders failed:", e?.message);
    return res.status(502).json({ error: e?.message || "認領失敗" });
  }
});

/**
 * 重新檢查素材資料夾（同事後來才把檔案補進去、或建檔當下 Drive 還在處理影片長度）。
 *
 * 2026-10-20 起剪輯師的畫面也會在背景自動呼叫（使用者：補了檔案剪輯師那邊卻還是「資料夾是空的」）。
 * 剪輯師只能查派給他的片；而且這支只是照雲端實際內容重算 rawCheck，沒有任何別的寫入。
 * ⚠️ 2 分鐘內查過就直接回上次的結果：好幾個人同時開著畫面，不要一直打 Drive。
 */
const RECHECK_MIN_MS = 2 * 60 * 1000;
app.post("/api/assets/:id/recheck-raw", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    const ref = adminDb.collection("assets").doc(String(req.params.id));
    const snap = await ref.get();
    const asset: any = snap.data();
    // 舊素材多半是手動貼資料夾連結（沒有 driveFolderId），從網址取資料夾 id，同改片名那條路
    const folderId = asset?.driveFolderId || driveFolderIdFromUrl(asset?.url || '');
    if (!snap.exists || !folderId) return res.status(404).json({ error: "這支素材沒有雲端資料夾" });
    if (me.role === 'editor') {
      const byVendor = (me.assignedVendorIds || []).includes(asset.vendorId);
      const byAssign = !!me.linkedEditorId && asset.editorId === me.linkedEditorId;
      if (!byVendor && !byAssign) return res.status(403).json({ error: "這支片不是派給你的" });
    }
    const last = asset.rawCheck?.checkedAt ? Date.parse(asset.rawCheck.checkedAt) : 0;
    if (Date.now() - last < RECHECK_MIN_MS) return res.json({ rawCheck: asset.rawCheck, cached: true });
    // 手貼連結的資料夾跟認領的一樣不是系統建的（drive.file 看不到），一律當成「認領」處理
    const claimed = !asset.driveFolderId || (await adminDb.collection("driveFolders").doc(`claim_${folderId}`).get()).exists;
    const rawCheck = await checkRawFolder(folderId, claimed);
    if (!rawCheck) return res.status(502).json({ error: "雲端硬碟暫時讀不到，稍後再試" });
    await ref.update({ rawCheck });
    return res.json({ rawCheck });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("assets/recheck-raw failed:", e?.message);
    return res.status(502).json({ error: e?.message || "檢查失敗" });
  }
});

/**
 * 「掛上檔案」要用的短效憑證。
 *
 * ⚠️ 刻意不重用 picker-auth：那支是給「指定 IP 毛片根目錄」用的，限 manager/engineer，
 *    而掛檔案是小編日常工作。把 picker-auth 放寬會連帶讓一般同事能改 IP 的根目錄。
 */
app.post("/api/drive/asset-picker-auth", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "剪輯師無法使用系統上傳" });

    const { assetId } = req.body || {};
    if (!assetId) return res.status(400).json({ error: "缺少 assetId" });
    const aSnap = await adminDb.collection("assets").doc(String(assetId)).get();
    if (!aSnap.exists) return res.status(404).json({ error: "找不到這支素材" });
    const folderId = String(aSnap.data()?.driveFolderId || '');
    if (!folderId) {
      return res.status(409).json({
        error: "ASSET_FOLDER_UNSET",
        message: "這支素材沒有雲端資料夾（多半是以前人工建檔的），請改用上傳毛片流程。",
      });
    }
    return res.json({
      folderId,
      accessToken: await getAccessToken(),
      appId: (process.env.GOOGLE_OAUTH_CLIENT_ID || '').split('-')[0],
    });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/asset-picker-auth failed:", e?.message);
    return res.status(502).json({ error: e?.message || "取得憑證失敗" });
  }
});

/**
 * 剪輯師在系統內上傳成片：找出「這支片要傳去哪」，並確認這個人有資格傳。
 *
 * 2026-10-15 使用者定案：**系統代傳**。剪輯師用自己的剪輯系統帳號登入，不登入 Google、
 * 不拿聚浪帳密，也不再需要開資料夾權限給他；檔案以公司身分落地 ⇒ 算聚浪的、佔聚浪容量、
 * 剪輯師刪不掉。代價是上傳那段時間他的瀏覽器裡有一顆 1 小時的 drive.file token。
 * 所以這裡把範圍收到最小：只限**他自己看得到的片**、只限**已送審還沒上傳**的那一刻、
 * 只回**該 IP 的成片夾**。上面 group-folder 那段「剪輯師完全不碰 Drive」說的是毛片流程，仍然成立。
 *
 * 剪輯師的存取判斷照抄 firestore.rules 的 editorCanAccessAsset()，兩邊必須一致：
 * 廠商在他的 assignedVendorIds 裡，或這支片指名給他（editorId == linkedEditorId）。
 */
async function loadFinishedUploadTarget(me: AuthedUser, assetId: string) {
  if (!assetId) throw Object.assign(new Error("缺少 assetId"), { httpStatus: 400 });
  if (me.role !== 'editor' && me.role !== 'manager' && me.role !== 'engineer') {
    throw Object.assign(new Error("只有剪輯師可以上傳成片"), { httpStatus: 403 });
  }
  const aSnap = await adminDb.collection("assets").doc(String(assetId)).get();
  if (!aSnap.exists) throw Object.assign(new Error("找不到這支素材"), { httpStatus: 404 });
  const asset = { id: aSnap.id, ...(aSnap.data() as any) };

  if (me.role === 'editor') {
    const byVendor = (me.assignedVendorIds || []).includes(asset.vendorId);
    const byAssign = !!me.linkedEditorId && asset.editorId === me.linkedEditorId;
    if (!byVendor && !byAssign) throw Object.assign(new Error("這支片不是派給你的"), { httpStatus: 403 });
  }
  if (asset.voidedAt) throw Object.assign(new Error("這支片已作廢"), { httpStatus: 409 });
  // 已上傳過就不再開上傳視窗：cloudUploadedAt 一寫下去就是請款依據，重傳要先「取消已上傳」
  if (asset.cloudUploadedAt) throw Object.assign(new Error("這支片已經標記上傳過了"), { httpStatus: 409 });
  const stage = deriveFlowStage(asset);
  if (stage !== 'client_review' && stage !== 'to_upload') {
    throw Object.assign(new Error("要先交片送審，才能上傳成片"), { httpStatus: 409 });
  }

  const vSnap = await adminDb.collection("vendors").doc(String(asset.vendorId)).get();
  const folderId = String(vSnap.data()?.finishedFolderId || '');
  if (!folderId) {
    throw Object.assign(new Error("FINISHED_FOLDER_UNSET"), {
      httpStatus: 409,
      userMessage: "這個 IP 還沒設定成片資料夾，請先自己上傳後按「已自行上傳」，並通知主管設定。",
    });
  }
  return { asset, folderId };
}

function sendUploadTargetError(res: any, e: any) {
  if (e?.userMessage) return res.status(e.httpStatus || 409).json({ error: e.message, message: e.userMessage });
  return sendAuthError(res, e);
}

/**
 * 逐支指派到「不是自己負責的 IP」的片：剪輯師依規則讀不到那家的廠商文件，前端就不知道它有沒有設成片夾，
 * 只會顯示「已自行上傳」（10-15 又生實測踩到）。這支只回「哪幾家有成片夾」，不吐資料夾 id 或其他廠商資料。
 * 剪輯師只問得到「有片指名給他」的 IP。
 */
app.post("/api/drive/editor-upload-vendors", async (req, res) => {
  try {
    const me = await requireUser(req);
    const asked: string[] = Array.isArray(req.body?.vendorIds)
      ? [...new Set<string>(req.body.vendorIds.map(String))].slice(0, 30)
      : [];
    let allowed = asked;
    if (me.role === 'editor') {
      if (!me.linkedEditorId) return res.json({ vendorIds: [] });
      const mine = await adminDb.collection("assets").where("editorId", "==", me.linkedEditorId).select("vendorId").get();
      const mineVendors = new Set(mine.docs.map(d => String(d.get("vendorId") || '')));
      allowed = asked.filter(v => mineVendors.has(v) || (me.assignedVendorIds || []).includes(v));
    }
    const snaps = await Promise.all(allowed.map(v => adminDb.collection("vendors").doc(v).get()));
    return res.json({ vendorIds: snaps.filter(s => s.exists && s.get("finishedFolderId")).map(s => s.id) });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/editor-upload-vendors failed:", e?.message);
    return res.status(502).json({ error: e?.message || "查詢失敗" });
  }
});

app.post("/api/drive/editor-upload-auth", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    const { folderId } = await loadFinishedUploadTarget(me, req.body?.assetId);

    const quota = await getQuota();
    if (quota.freeBytes < DRIVE_MIN_FREE_BYTES) {
      return res.status(507).json({
        error: "DRIVE_QUOTA_LOW",
        message: `公司雲端硬碟只剩 ${Math.round(quota.freeBytes / 1024 ** 3)} GB，已暫停上傳以免塞爆。請先自己上傳後按「已經傳好了，直接標記」。`,
      });
    }
    return res.json({
      folderId,
      accessToken: await getAccessToken(),
      appId: (process.env.GOOGLE_OAUTH_CLIENT_ID || '').split('-')[0],
    });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendUploadTargetError(res, e);
    console.error("drive/editor-upload-auth failed:", e?.message);
    return res.status(502).json({ error: e?.message || "取得上傳憑證失敗" });
  }
});

/**
 * 剪輯師系統內上傳成片：開一個續傳通道，瀏覽器直接把檔案分段送進這個 IP 的成片夾。2026-10-20 起。
 * 取代 Google Picker 的上傳視窗（它用瀏覽器登入的 Google 帳號，剪輯師的帳號沒權限 → Server rejected）。
 * 傳完前端照舊呼叫 editor-upload-done 登記（那裡會再向 Google 確認檔案真的在成片夾裡）。
 */
const UPLOAD_ORIGINS = [/^https:\/\/julongsocial(-[a-z0-9-]+)?\.vercel\.app$/, /^http:\/\/localhost:\d+$/];
const MAX_FINISHED_BYTES = 20 * 1024 ** 3;

app.post("/api/drive/editor-upload-session", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    const { folderId } = await loadFinishedUploadTarget(me, req.body?.assetId);
    const name = String(req.body?.fileName || '').trim().slice(0, 200);
    const size = Number(req.body?.size);
    const mimeType = String(req.body?.mimeType || 'application/octet-stream').slice(0, 100);
    if (!name) return res.status(400).json({ error: "缺少檔名" });
    if (!Number.isFinite(size) || size <= 0) return res.status(400).json({ error: "檔案大小不對" });
    if (size > MAX_FINISHED_BYTES) return res.status(413).json({ error: "單一檔案超過 20 GB，請先壓縮再傳" });
    // CORS 標頭是照開通道時的 Origin 給的，只開給自己的網站
    const origin = String(req.headers.origin || '');
    if (!UPLOAD_ORIGINS.some(r => r.test(origin))) return res.status(403).json({ error: "上傳來源不對" });

    const quota = await getQuota();
    if (quota.freeBytes - size < DRIVE_MIN_FREE_BYTES) {
      return res.status(507).json({
        error: "DRIVE_QUOTA_LOW",
        message: `公司雲端硬碟只剩 ${Math.round(quota.freeBytes / 1024 ** 3)} GB，已暫停上傳以免塞爆，請通知主管。`,
      });
    }
    const uploadUrl = await createResumableSession({ name, parentId: folderId, mimeType, size, origin });
    return res.json({ uploadUrl });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendUploadTargetError(res, e);
    console.error("drive/editor-upload-session failed:", e?.message);
    return res.status(502).json({ error: e?.message || "開上傳通道失敗" });
  }
});

/**
 * 上傳視窗關掉之後，把傳了哪些檔登記到素材上。
 *
 * ⚠️ 不相信前端給的 fileId：每一個都向 Google 確認真的落在這個 IP 的成片夾，
 *    否則任何拿得到 token 的人都能把別的檔案登記成「這支片的成片」，再被自動複製給客戶。
 * 標記「已上傳雲端」（請款依據）**不在這裡做**，前端接著走原本的 markUploaded ——
 * 請款那條路的兩個坑（|| 不用 ??、billableEditorId 只寫一次）只維護一份。
 */
/**
 * 剪輯師離職（2026-10-21）：先把他手上還沒完成的片、他是預設剪輯師的 IP 改派，再標離職、停用登入。
 * `dryRun: true` 只回清單給確認畫面看，不寫入。
 * 改派對象：`toEditorId`＝某位在職剪輯師；空字串＝「內部、先不指定是誰」（片標 internalEdit、IP 預設清空）。
 * ⚠️ 已上傳雲端／已作廢的片不動：那些的剪輯費已歸屬（billableEditorId 凍結），歷史照樣顯示他的名字。
 * ⚠️ 不刪 editors 文件：刪了舊片與請款單會掛空。
 */
/**
 * 剪輯師的審片資料夾（「OO剪輯影片審核區（內部）」，使用者 10-30）。貼 Google 雲端資料夾連結；空字串＝清掉，回到謝謝剪輯影片審核區。
 * 真的去問 Google 一次：公司帳號存取不到、或貼的不是資料夾，現在就擋，不要等到剪輯師送審才失敗。
 */
app.post("/api/editors/:id/review-folder", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role !== 'manager' && me.role !== 'engineer') return res.status(403).json({ error: "只有主管可以設定審片資料夾" });
    const edRef = adminDb.collection("editors").doc(String(req.params.id));
    if (!(await edRef.get()).exists) return res.status(404).json({ error: "找不到這位剪輯師" });
    const link = String(req.body?.link || '').trim();
    if (!link) {
      await edRef.update({ reviewFolderId: FieldValue.delete(), reviewFolderName: FieldValue.delete() });
      return res.json({ ok: true, cleared: true });
    }
    const folderId = (link.match(/folders\/([\w-]{10,})/) || link.match(/[?&]id=([\w-]{10,})/) || link.match(/^([\w-]{10,})$/) || [])[1];
    if (!folderId) return res.status(400).json({ error: "看不懂這個連結，請貼 Google 雲端「資料夾」的網址" });
    let f;
    try { f = await getFileFull(folderId); }
    catch (err: any) {
      if (err?.status === 404 || err?.status === 403) return res.status(400).json({ error: "公司帳號打不開這個資料夾。請用公司 Google 帳號建立，或把它共用給公司帳號（編輯者）" });
      throw err;
    }
    if (f.mimeType !== 'application/vnd.google-apps.folder') return res.status(400).json({ error: "這個連結不是資料夾" });
    await edRef.update({ reviewFolderId: f.id, reviewFolderName: f.name });
    return res.json({ ok: true, name: f.name });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("editors/review-folder failed:", e?.message);
    return res.status(502).json({ error: e?.message || "設定失敗" });
  }
});

/**
 * 重算所有剪輯師登入帳號看得到哪些 IP（users.assignedVendorIds）＝他是預設或其中一位負責人的 IP。
 * 2026-11-30 改到後端：以前是前端存完廠商自己寫 users，但 users 只有主管能寫，
 * 一般同事改了負責剪輯師，剪輯師帳號範圍不會跟著變（而且錯誤只印在 console）。
 */
async function syncAllEditorAccess(): Promise<{ synced: number }> {
  const [eds, vs] = await Promise.all([adminDb.collection("editors").get(), adminDb.collection("vendors").get()]);
  const vendors = vs.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  let synced = 0;
  for (const d of eds.docs) {
    const ed: any = d.data();
    if (!ed.linkedUserUid || ed.leftAt) continue;
    const ids = vendorIdsForEditor(vendors, d.id);
    const uref = adminDb.collection("users").doc(ed.linkedUserUid);
    const cur: string[] = ((await uref.get()).data()?.assignedVendorIds || []);
    if ([...cur].sort().join(',') === [...ids].sort().join(',')) continue;
    await uref.update({ assignedVendorIds: ids });
    synced++;
  }
  return { synced };
}

app.post("/api/editors/sync-access", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "沒有權限" });
    return res.json({ ok: true, ...(await syncAllEditorAccess()) });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("editors/sync-access failed:", e?.message);
    return res.status(502).json({ error: e?.message || "同步失敗" });
  }
});

/**
 * 刪除剪輯師（2026-11-30）：**只有從沒做過任何片的人**可以刪（建錯的、談了沒合作的）。
 * 做過片的一律走離職 —— 刪了舊片會找不到人（全庫曾有 38 支片掛在一位被刪掉的剪輯師名下，沒人看得到）。
 * 有登入帳號的一起刪掉帳號。他在某些 IP 的負責名單上的話順手拿掉；是某家的預設剪輯師則擋下，先去廠商管理換人。
 */
app.post("/api/editors/:id/delete", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role !== 'manager' && me.role !== 'engineer') return res.status(403).json({ error: "只有主管可以刪除剪輯師" });
    const id = String(req.params.id);
    const dryRun = !!req.body?.dryRun;
    const edRef = adminDb.collection("editors").doc(id);
    const ed: any = (await edRef.get()).data();
    if (!ed) return res.status(404).json({ error: "找不到這位剪輯師" });
    const [byAssign, byBilling, invoices, vendorAll] = await Promise.all([
      adminDb.collection("assets").where("editorId", "==", id).limit(1).get(),
      adminDb.collection("assets").where("billableEditorId", "==", id).limit(1).get(),
      adminDb.collection("editorInvoices").where("editorId", "==", id).limit(1).get(),
      adminDb.collection("vendors").get(),
    ]);
    if (!byAssign.empty || !byBilling.empty || !invoices.empty) {
      return res.status(409).json({ error: `${ed.name || '這位剪輯師'}做過片或有請款紀錄，不能刪除，請改用「離職」` });
    }
    const asDefault = vendorAll.docs.filter((d: any) => d.data()?.editorId === id);
    if (asDefault.length) {
      return res.status(409).json({ error: `他還是 ${asDefault.map((d: any) => d.data()?.name).join('、')} 的預設剪輯師，請先到廠商管理換人` });
    }
    const asMember = vendorAll.docs.filter((d: any) => (d.data()?.editorIds || []).includes(id));
    if (dryRun) return res.json({ ok: true, vendors: asMember.map((d: any) => d.data()?.name || ''), hasLogin: !!ed.linkedUserUid });

    const batch = adminDb.batch();
    for (const d of asMember) batch.update(d.ref, { editorIds: (d.data()?.editorIds || []).filter((x: string) => x !== id) });
    batch.delete(edRef);
    if (ed.linkedUserUid) batch.delete(adminDb.collection("users").doc(ed.linkedUserUid));
    await batch.commit();
    if (ed.linkedUserUid) await adminAuth.deleteUser(ed.linkedUserUid).catch((e: any) => console.warn("delete auth user failed:", e?.message));
    return res.json({ ok: true });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("editor delete failed:", e?.message);
    return res.status(502).json({ error: e?.message || "刪除失敗" });
  }
});

app.post("/api/editors/:id/leave", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role !== 'manager' && me.role !== 'engineer') return res.status(403).json({ error: "只有主管可以設定離職" });
    const id = String(req.params.id);
    const toId = String(req.body?.toEditorId || '');
    const dryRun = !!req.body?.dryRun;
    const edRef = adminDb.collection("editors").doc(id);
    const ed: any = (await edRef.get()).data();
    if (!ed) return res.status(404).json({ error: "找不到這位剪輯師" });
    if (ed.leftAt) return res.status(409).json({ error: "已經是離職狀態" });
    let to: any = null;
    if (toId) {
      if (toId === id) return res.status(400).json({ error: "不能改派給自己" });
      to = (await adminDb.collection("editors").doc(toId).get()).data();
      if (!to || to.leftAt) return res.status(400).json({ error: "改派對象不存在或已離職" });
    }
    const [assetSnap, vendorAll] = await Promise.all([
      adminDb.collection("assets").where("editorId", "==", id).get(),
      adminDb.collection("vendors").get(),
    ]);
    // 他是預設或其中一位負責人的 IP 都要處理（一個 IP 多位剪輯師，2026-11-30）
    const vendorDocs = vendorAll.docs.filter((d: any) => vendorEditorIds(d.data()).includes(id));
    const vendorSnap = { docs: vendorDocs, size: vendorDocs.length };
    const open = assetSnap.docs.filter((d: any) => { const a = d.data(); return !a.cloudUploadedAt && !a.voidedAt && !a.editorInvoiceId; });
    const preview = {
      assets: open.map((d: any) => ({ id: d.id, title: d.data().title || '', vendorName: d.data().vendorName || '' })),
      vendors: vendorSnap.docs.map((d: any) => ({ id: d.id, name: d.data().name || '' })),
    };
    if (dryRun) return res.json(preview);

    const now = new Date().toISOString();
    const toName = to ? to.name : '內部剪輯';
    const writes: [any, any][] = [];
    for (const d of open) {
      const a = d.data();
      writes.push([d.ref, {
        editorId: toId,
        internalEdit: !toId,
        flowLog: [...(a.flowLog || []), {
          from: a.flowStage || '', to: a.flowStage || '', at: now, byUid: me.uid, byName: me.displayName || '',
          note: `${ed.name} 離職，改派剪輯師：${ed.name} → ${toName}`,
        }],
      }]);
    }
    for (const d of vendorSnap.docs) {
      const v: any = d.data();
      // 負責人名單：拿掉他、換成接手的人（有指定的話）。他是預設的話預設也換成接手的人
      const ids = [...new Set(vendorEditorIds(v).map((x: string) => x === id ? toId : x).filter(Boolean))];
      const wasDefault = v.editorId === id;
      const nextDefault = wasDefault ? (toId || ids[0] || '') : (v.editorId || '');
      const nextName = nextDefault === toId ? (to ? to.name : '')
        : nextDefault === (v.editorId || '') ? (v.editorName || '')
          : String((await adminDb.collection("editors").doc(nextDefault).get()).data()?.name || '');
      writes.push([d.ref, { editorId: nextDefault, editorName: nextName, editorIds: ids }]);
    }
    writes.push([edRef, { leftAt: now }]);
    for (let i = 0; i < writes.length; i += 400) {
      const batch = adminDb.batch();
      for (const [ref, data] of writes.slice(i, i + 400)) batch.update(ref, data);
      await batch.commit();
    }
    // 停用他的登入：Firebase 帳號停用＋踢掉現有登入；users 文件清掉負責 IP（後端 requireUser 也會擋 disabledAt）
    if (ed.linkedUserUid) {
      await adminAuth.updateUser(ed.linkedUserUid, { disabled: true }).catch((e: any) => console.warn("disable user failed:", e?.message));
      await adminAuth.revokeRefreshTokens(ed.linkedUserUid).catch(() => {});
      await adminDb.collection("users").doc(ed.linkedUserUid).update({ assignedVendorIds: [], disabledAt: now }).catch(() => {});
    }
    // 接手的人（和其他負責人）看得到的 IP 跟著名單重算
    await syncAllEditorAccess();
    return res.json({ ok: true, movedAssets: open.length, movedVendors: vendorSnap.size });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("editor leave failed:", e?.message);
    return res.status(502).json({ error: e?.message || "設定離職失敗" });
  }
});

/* ───────────── 交片送審＝上傳到剪輯影片審核區（2026-10-21） ─────────────
 * 剪輯師以前自己把片丟到雲端「謝謝剪輯影片審核區（內部）」再按送審。現在按送審就選檔，系統直傳到
 *   審核區 / 2026/10 / IP名 /
 * 傳完開一個給客戶的預覽頁 /v/<代碼>（不用登入；底層是雲端檔案「知道連結可看」，日後換存放位置連結不變）。
 * 業主通過後按「上傳雲端」不用再傳：把審核區這支搬進 IP 成片夾（review-to-finished）。
 * ⚠️ 審核區不是系統建的資料夾 → 全部用全範圍 token（只在後端）。瀏覽器只拿到單一檔案的上傳網址。
 */
const REVIEW_ROOT_FOLDER_ID = '1_pKaXOzMWoYRLPhzf4kA0H_zNOrHdQdp'; // 謝謝剪輯影片審核區（內部）

/** 審核區 / YYYY/MM / IP名（台灣時間的年月；使用者 10-21 定的格式，資料夾名含「/」是 Drive 允許的） */
async function ensureReviewFolder(vendorName: string, now = new Date(), rootId = REVIEW_ROOT_FOLDER_ID): Promise<string> {
  const tw = new Date(now.getTime() + 8 * 3600 * 1000);
  const month = `${tw.getUTCFullYear()}/${String(tw.getUTCMonth() + 1).padStart(2, '0')}`;
  const monthId = await ensureFolder(month, rootId, { full: true });
  return ensureFolder(sanitizeFolderName(vendorName || '未分類'), monthId, { full: true });
}

/** 這支片的剪輯師（跟 getWorkingEditorId 一樣：上傳的剪輯師本人 → 逐支指派 → IP 預設剪輯師） */
async function resolveReviewEditorId(me: AuthedUser | null, asset: any): Promise<string> {
  return me?.linkedEditorId || asset.editorId
    || String((await adminDb.collection("vendors").doc(String(asset.vendorId)).get()).data()?.editorId || '');
}

/**
 * 審核區放哪：每位剪輯師可以設自己的「OO剪輯影片審核區」（剪輯師名冊設定，使用者 10-30：之後會有別的剪輯師，
 * 全部叫謝謝剪輯會搞混）。沒設的照舊放謝謝剪輯影片審核區。底下一樣是 年/月/IP。
 */
async function reviewRootFor(editorId: string): Promise<string> {
  if (!editorId) return REVIEW_ROOT_FOLDER_ID;
  const ed: any = (await adminDb.collection("editors").doc(editorId).get()).data();
  return ed?.reviewFolderId || REVIEW_ROOT_FOLDER_ID;
}

/** 這支片能不能由這個人送審上傳：剪輯師只能傳派給自己的；還沒作廢、還沒完成 */
async function loadReviewTarget(me: AuthedUser, assetId: string) {
  if (!assetId) throw Object.assign(new Error("缺少 assetId"), { httpStatus: 400 });
  const snap = await adminDb.collection("assets").doc(String(assetId)).get();
  if (!snap.exists) throw Object.assign(new Error("找不到這支素材"), { httpStatus: 404 });
  const asset: any = { id: snap.id, ...snap.data() };
  if (me.role === 'editor') {
    const byVendor = (me.assignedVendorIds || []).includes(asset.vendorId);
    const byAssign = !!me.linkedEditorId && asset.editorId === me.linkedEditorId;
    if (!byVendor && !byAssign) throw Object.assign(new Error("這支片不是派給你的"), { httpStatus: 403 });
  }
  if (asset.voidedAt) throw Object.assign(new Error("這支片已作廢"), { httpStatus: 409 });
  return asset;
}

app.post("/api/drive/review-upload-session", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    // R2 版也要：傳完會把一份存進 Google 審核區（同事要進資料夾看片，使用者 10-30）
    if (!isFullDriveConfigured()) return res.status(503).json({ error: "審核區上傳還沒設定好，請通知主管" });
    const me = await requireUser(req);
    const asset = await loadReviewTarget(me, req.body?.assetId);
    if (asset.cloudUploadedAt) return res.status(409).json({ error: "這支片已經完成，不用再送審" });
    const size = Number(req.body?.size);
    const mimeType = String(req.body?.mimeType || 'video/mp4').slice(0, 100);
    if (!Number.isFinite(size) || size <= 0) return res.status(400).json({ error: "檔案大小不對" });
    if (size > MAX_FINISHED_BYTES) return res.status(413).json({ error: "單一檔案超過 20 GB，請先壓縮再傳" });
    const origin = String(req.headers.origin || '');
    if (!UPLOAD_ORIGINS.some(r => r.test(origin))) return res.status(403).json({ error: "上傳來源不對" });
    const quota = await getQuota();
    if (quota.freeBytes - size < DRIVE_MIN_FREE_BYTES) {
      return res.status(507).json({ error: "DRIVE_QUOTA_LOW", message: `公司雲端硬碟只剩 ${Math.round(quota.freeBytes / 1024 ** 3)} GB，已暫停上傳，請通知主管。` });
    }
    const version = (asset.reviewFiles?.length || 0) + 1;
    const ext = (String(req.body?.fileName || '').match(/\.[A-Za-z0-9]{2,5}$/) || ['.mp4'])[0];
    // 檔名＝IP_片名_v版本。10-21 曾加上剪輯師名字，10-30 使用者要求拿掉：
    // 這個檔案通過後會原封不動搬進成片資料夾、複製給客戶，客戶不該看到剪輯師是誰。
    const name = sanitizeFolderName(`${asset.vendorName || ''}_${(asset.title || '').trim()}_v${version}`).slice(0, 180) + ext;
    // 2026-10-30：審片檔改傳 R2（瀏覽器直傳、客戶手機直接播，不經過 Vercel）。沒設 R2 就照舊傳 Google 雲端。
    // ⚠️ 只有新版畫面（帶 r2: true）才給 R2：剪輯師分頁常開一整天，上線前的舊畫面看不懂 R2 回應，
    //    會把檔案 PUT 到 /undefined 被 Vercel 擋 413（10-30 廣信實測）。舊畫面照舊走 Google 雲端。
    if (isR2Configured() && req.body?.r2 === true) {
      const key = reviewObjectKey(asset.id, version, ext, crypto.randomBytes(6).toString('base64url'));
      const uploadId = await createMultipartUpload(key, mimeType);
      const partCount = Math.max(1, Math.ceil(size / R2_PART_SIZE));
      const first = Array.from({ length: Math.min(partCount, 100) }, (_, i) => i + 1);
      return res.json({ mode: 'r2', key, uploadId, name, version, partSize: R2_PART_SIZE, partCount, partUrls: await presignParts(key, uploadId, first) });
    }
    const parentId = await ensureReviewFolder(asset.vendorName, new Date(), await reviewRootFor(await resolveReviewEditorId(me, asset)));
    const uploadUrl = await createResumableSession({ name, parentId, mimeType, size, origin, full: true });
    return res.json({ mode: 'drive', uploadUrl, version });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/review-upload-session failed:", e?.message);
    return res.status(502).json({ error: e?.message || "開上傳通道失敗" });
  }
});

// 大檔一次只給 100 段的上傳網址（簽名要時間、回應也不要太大），傳到後面再來要
app.post("/api/drive/review-upload-part-urls", async (req, res) => {
  try {
    const me = await requireUser(req);
    const asset = await loadReviewTarget(me, req.body?.assetId);
    const key = String(req.body?.key || '');
    const uploadId = String(req.body?.uploadId || '');
    if (!key.startsWith(`review/${asset.id}/`) || !uploadId) return res.status(400).json({ error: "上傳資訊不對" });
    const parts = (Array.isArray(req.body?.parts) ? req.body.parts : []).map(Number).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 10000).slice(0, 100);
    return res.json({ partUrls: await presignParts(key, uploadId, parts) });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("review-upload-part-urls failed:", e?.message);
    return res.status(502).json({ error: e?.message || "拿不到上傳網址" });
  }
});

// 送審通知剪輯群組（藏鏡人在裡面）拿去給客戶審。2026-10-22 起，見 src/lib/lineReviewNotify.ts。
// ⚠️ 要 await 完才回應（Vercel 回應後會凍結）；失敗只記 log，不能讓送審失敗。
/**
 * 給客戶／LINE 的連結一律用正式網域（11-20）：排程（Vercel cron）打進來的 host 是「這次部署專屬網址」，
 * 那個網址有 Vercel 部署保護，客戶點開只會看到 Vercel 登入頁。所以不能拿 req.get('host') 組連結。
 */
const PUBLIC_BASE_URL = (process.env.APP_URL || "https://julongsocial.vercel.app").replace(/\/+$/, "");

async function notifyReviewGroup(editorDocId: string, asset: any, version: number, previewToken: string, _host: string, fileId?: string) {
  try {
    const editor: any = editorDocId ? (await adminDb.collection("editors").doc(editorDocId).get()).data() : null;
    if (editor?.lineGroupId) {
      await notify("editor_review", [{ type: "group", id: editor.lineGroupId, label: `剪輯群組（${editor.name || ''}）` }], [buildReviewNotifyMessage({
        vendorName: asset.vendorName || '', title: asset.title || '', version, editorName: editor.name || '',
        previewUrl: `${PUBLIC_BASE_URL}/v/${previewToken}`, fileId,
      })], `${asset.vendorName || ''}「${asset.title || ''}」第 ${version} 版送審`);
    }
  } catch (e: any) {
    console.error("review notify failed:", e?.message);
  }
}

app.post("/api/drive/review-upload-done", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    const asset = await loadReviewTarget(me, req.body?.assetId);
    const existing: any[] = asset.reviewFiles || [];
    // R2 版（2026-10-30）：瀏覽器傳完每一段，這裡合併成一個檔、登記、給預覽連結
    if (req.body?.key) {
      if (asset.cloudUploadedAt) return res.status(409).json({ error: "這支已經完成，修改版沒有登記。要換片請找聚浪窗口" });
      const key = String(req.body.key);
      if (!key.startsWith(`review/${asset.id}/`)) return res.status(400).json({ error: "上傳資訊不對" });
      const dup = existing.find(r => r.r2Key === key);
      if (dup) return res.json({ previewUrl: dup.previewToken ? `/v/${dup.previewToken}` : null });
      const parts = (Array.isArray(req.body.parts) ? req.body.parts : [])
        .map((p: any) => ({ n: Number(p?.n), etag: String(p?.etag || '') }))
        .filter((p: any) => Number.isInteger(p.n) && p.n >= 1 && p.etag);
      if (parts.length === 0) return res.status(400).json({ error: "沒有上傳任何片段" });
      await completeMultipartUpload(key, String(req.body.uploadId || ''), parts);
      const head = await headObject(key);
      if (!head) return res.status(502).json({ error: "檔案沒有合併成功，請重新上傳" });
      // ⚠️ 一支片只有一個預覽連結、固定不變（使用者 10-21）：重送時同一個連結改播新版
      const previewToken = existing.find(r => r.previewToken)?.previewToken || crypto.randomBytes(9).toString('base64url');
      const version = existing.length + 1;
      const now = new Date().toISOString();
      await adminDb.collection("previewLinks").doc(previewToken).set({
        assetId: asset.id, r2Key: key, fileId: FieldValue.delete(), version, title: asset.title || '', vendorName: asset.vendorName || '',
        updatedAt: now, clientApprovedAt: FieldValue.delete(),
      }, { merge: true });
      const entry: any = { version, r2Key: key, name: String(req.body.name || key.split('/').pop()).slice(0, 200), size: head.size, uploadedAt: now, previewToken };
      const durationSec = Math.round(Number(req.body.durationSec));
      if (durationSec > 0 && durationSec < 86400) entry.durationSec = durationSec;
      await adminDb.collection("assets").doc(asset.id).update({ reviewFiles: [...existing, entry] });
      // 同時存一份進 Google 審核區（同事照常進資料夾看片）：Worker 背景搬，搬完補上 fileId、發剪輯群組通知。
      // 通知等那份存好才發（1～2 分鐘），按鈕才有雲端連結，跟以前一樣。
      // 排隊失敗不擋上傳：通知先發（沒有雲端按鈕），按上傳雲端時會再排一次（review-to-finished）
      const editorId = await resolveReviewEditorId(me, asset);
      const host = String(req.get('host'));
      try {
        await queueReviewDriveCopy(asset, entry, { contentType: head.contentType, editorId, notify: { host, previewToken } });
      } catch (err: any) {
        console.error("queue review drive copy failed:", asset.id, err?.message);
        await notifyReviewGroup(editorId, asset, version, previewToken, host);
      }
      return res.json({ previewUrl: `/v/${previewToken}` });
    }
    const fileId = String(req.body?.fileId || '');
    if (!fileId) return res.status(400).json({ error: "沒有檔案" });
    // 已經完成的片（剪輯師按了完成、檔案已搬進成片夾）又傳完一個版本：不登記，免得預覽連結復活、
    // 成片夾裡卻是舊版。前端也擋了「傳到一半不能按完成」，這裡是最後一道。
    if (asset.cloudUploadedAt) return res.status(409).json({ error: "這支已經完成，修改版沒有登記。要換片請找聚浪窗口" });
    const already = existing.find(r => r.fileId === fileId);
    if (already) return res.json({ previewUrl: already.previewToken ? `/v/${already.previewToken}` : null });
    // 不相信前端給的 fileId：確認它真的在「審核區 / 某月 / 這個 IP」底下。
    // ⚠️ 看上兩層是不是審核區，不比對單一資料夾 id：兩個人同時傳當月第一支時可能各建出一個同名資料夾，
    //    檔案落在其中一個，比 id 會誤判成「不在審核區」（10-21 實測時想到的）。
    const f = await getFileFull(fileId);
    const parent = f.parents?.[0] ? await getFileFull(f.parents[0]) : null;
    const month = parent?.parents?.[0] ? await getFileFull(parent.parents[0]) : null;
    const editorId = await resolveReviewEditorId(me, asset);
    const root = await reviewRootFor(editorId);
    if (!parent || parent.name !== sanitizeFolderName(asset.vendorName || '未分類') || !month?.parents?.includes(root)) {
      return res.status(400).json({ error: "這個檔案不在審核區的資料夾裡" });
    }
    // 給客戶的預覽：雲端檔案開「知道連結可看」，再包一層我們自己的短網址。
    // ⚠️ 一支片只有一個預覽連結、固定不變（使用者 10-21）：重送時同一個連結改播新版，
    //    業主不管點哪一次收到的連結都是最新版，按通過也一定是通過最新版。
    const publicPermissionId = await setAnyoneReader(fileId);
    const previewToken = existing.find(r => r.previewToken)?.previewToken || crypto.randomBytes(9).toString('base64url');
    const version = existing.length + 1;
    const now = new Date().toISOString();
    await adminDb.collection("previewLinks").doc(previewToken).set({
      assetId: asset.id, fileId, version, title: asset.title || '', vendorName: asset.vendorName || '',
      updatedAt: now, clientApprovedAt: FieldValue.delete(),
    }, { merge: true });
    const entry: any = { version, fileId, name: f.name, uploadedAt: now, previewToken, publicPermissionId };
    if (f.durationSec) entry.durationSec = f.durationSec;
    // ⚠️ 舊版本（v1、v2…）的檔案保留，不覆蓋：使用者 10-21 決定留著，前後版本才能對照。
    await adminDb.collection("assets").doc(asset.id).update({ reviewFiles: [...existing, entry] });
    await notifyReviewGroup(editorId, asset, version, previewToken, String(req.get('host')), fileId);
    return res.json({ previewUrl: `/v/${previewToken}` });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/review-upload-done failed:", e?.message);
    return res.status(502).json({ error: e?.message || "登記失敗" });
  }
});

/**
 * 業主通過後「上傳雲端」：把審核區最新一版搬進 IP 成片夾當成片（不重傳），關掉公開連結。
 * 之後送客戶夾照舊走 finishedFiles＋copy-to-client。IP 沒設成片夾就留在審核區，只登記 finishedFiles。
 */
app.post("/api/drive/review-to-finished", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    const asset = await loadReviewTarget(me, req.body?.assetId);
    const files: any[] = asset.reviewFiles || [];
    const latest = files[files.length - 1];
    if (!latest) return res.status(404).json({ error: "這支沒有審核區的檔案" });
    // R2 版：審核區那份還沒存好（Worker 通常 1～2 分鐘內搬完）。沒在排隊就補排一次
    if (!latest.fileId) {
      if (latest.r2Key) {
        const queued = await adminDb.collection("finishCopyJobs").doc(reviewCopyJobId(asset.id, latest.version)).get();
        if (!queued.exists) await queueReviewDriveCopy(asset, latest, { editorId: await resolveReviewEditorId(me, asset) });
      }
      return res.status(409).json({ error: "影片還在存進雲端審核區（通常 1～2 分鐘），請稍後再按一次" });
    }
    const v = (await adminDb.collection("vendors").doc(String(asset.vendorId)).get()).data();
    if (v?.finishedFolderId) await moveFileFull(latest.fileId, v.finishedFolderId);
    if (latest.publicPermissionId) await removePermission(latest.fileId, latest.publicPermissionId).catch(() => {});
    // 定案了：舊版本（v1…）刪掉，只留搬進成片夾的最終版（使用者 10-21：審核期間留著對照，通過後刪）。
    // 刪不掉不擋流程，紀錄照樣留（標 deletedAt）。R2 那份只是給客戶播的，片定案就不需要了
    const nowDel = new Date().toISOString();
    if (latest.r2Key) await deleteObject(latest.r2Key).catch((err: any) => console.warn("delete R2 failed:", latest.r2Key, err?.message));
    const cleaned = await Promise.all(files.map(async r => {
      if (r === latest || r.deletedAt) return r;
      try {
        if (r.fileId) await deleteFilePermanently(r.fileId);
        if (r.r2Key) await deleteObject(r.r2Key);
        return { ...r, deletedAt: nowDel };
      } catch (err: any) { console.warn("delete old review version failed:", r.fileId || r.r2Key, err?.message); return r; }
    }));
    // 給客戶的預覽連結一起收掉：之後打開會顯示「已經失效」，而不是一個放不出來的播放器
    await Promise.all(files.filter(r => r.previewToken).map(r =>
      adminDb.collection("previewLinks").doc(r.previewToken).delete().catch(() => {})));
    const now = new Date().toISOString();
    await adminDb.collection("assets").doc(asset.id).set({
      finishedFiles: [{ id: latest.fileId, name: latest.name, uploadedAt: now }],
      clientCopyPending: true,
      reviewFiles: cleaned,
    }, { merge: true });
    return res.json({ moved: !!v?.finishedFolderId });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/review-to-finished failed:", e?.message);
    return res.status(502).json({ error: e?.message || "搬成片失敗" });
  }
});

// ─── 審片檔在 R2：同時存一份進 Google 審核區（Cloudflare Worker：review-media-worker 背景搬）─────────
// R2 那份給客戶手機播（不經過 Vercel）；審核區那份給同事進資料夾看片，也是之後「上傳雲端」搬進成片夾的那一份，
// 所以業主通過之後的流程（review-to-finished → 成片夾 → 送客戶）跟以前一模一樣（使用者 10-30：這段不能動）。
// ERP 只開 Google 續傳通道（這一個檔的上傳網址），放進 finishCopyJobs 排隊；Worker 每分鐘來拿工作，
// 從 R2 串流讀檔整支 PUT 給 Google，影片位元組不經過 Vercel。
// ⚠️ 不能由 ERP 直接叫 Worker 背景跑：Cloudflare 回應後的背景工作只給約 30 秒，大檔搬不完；排程觸發才有 15 分鐘。
// ⚠️ 上傳網址本身就是憑證，放在前端讀不到的 finishCopyJobs（規則沒開＝一律拒絕），不放 assets。
const reviewCopyJobId = (assetId: string, version: number) => `${assetId}_v${version}`;

async function queueReviewDriveCopy(asset: any, entry: any,
  opts: { contentType?: string; editorId: string; notify?: { host: string; previewToken: string } }) {
  const parentId = await ensureReviewFolder(asset.vendorName, new Date(entry.uploadedAt || Date.now()), await reviewRootFor(opts.editorId));
  const uploadUrl = await createResumableSession({
    name: entry.name, parentId, mimeType: opts.contentType || 'video/mp4', size: entry.size,
    origin: 'https://julongsocial.vercel.app', full: true,
  });
  await adminDb.collection("finishCopyJobs").doc(reviewCopyJobId(asset.id, entry.version)).set({
    assetId: asset.id, version: entry.version, key: entry.r2Key, uploadUrl, size: entry.size, createdAt: new Date().toISOString(),
    editorId: opts.editorId, ...(opts.notify ? { notify: opts.notify } : {}),
  });
}

// Worker 每分鐘來拿排隊中的搬運工作（一次最多 3 支）
app.get("/api/review-media/jobs", async (req, res) => {
  const secret = process.env.REVIEW_MEDIA_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "unauthorized" });
  try {
    // 每分鐘都會來拿，一支大檔可能搬好幾分鐘：拿走的先記 claimedAt，20 分鐘內不再發給下一輪，免得同一支傳兩份。
    // 失敗的也靠這個：20 分鐘後自動再發一次（同一個續傳網址，Google 一週內有效）
    const snap = await adminDb.collection("finishCopyJobs").orderBy("createdAt").limit(20).get();
    const cutoff = Date.now() - 20 * 60_000;
    const free = snap.docs.filter((d: any) => !(Date.parse(d.data().claimedAt || '') > cutoff)).slice(0, 3);
    const now = new Date().toISOString();
    await Promise.all(free.map((d: any) => d.ref.update({ claimedAt: now })));
    return res.json({ jobs: free.map((d: any) => { const j = d.data(); return { jobId: d.id, assetId: j.assetId, key: j.key, uploadUrl: j.uploadUrl, size: j.size }; }) });
  } catch (e: any) {
    console.error("review-media/jobs failed:", e?.message);
    return res.status(500).json({ error: e?.message || "失敗" });
  }
});

// Worker 搬完回報：把審核區的 fileId 補進那一版的 reviewFiles（R2 那份留著繼續給客戶播）
app.post("/api/review-media/copied", async (req, res) => {
  const secret = process.env.REVIEW_MEDIA_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "unauthorized" });
  try {
    const jobRef = adminDb.collection("finishCopyJobs").doc(String(req.body?.jobId || ''));
    const job = (await jobRef.get()).data();
    if (!job) return res.json({ ok: true, gone: true });
    if (req.body?.error || !req.body?.fileId) {
      // 留著工作，20 分鐘後 Worker 會再拿到；連續失敗 5 次就放棄（按上傳雲端時會重排）
      const attempts = (job.attempts || 0) + 1;
      console.error("review drive copy failed:", jobRef.id, attempts, req.body?.error);
      if (attempts >= 5) await jobRef.delete();
      else await jobRef.update({ attempts, lastError: String(req.body?.error || '沒拿到檔案').slice(0, 300) });
      return res.json({ ok: true });
    }
    const fileId = String(req.body.fileId);
    const assetRef = adminDb.collection("assets").doc(String(job.assetId));
    let asset: any = null;
    const orphan = await adminDb.runTransaction(async (tx: any) => {
      const snap = await tx.get(assetRef);
      asset = snap.exists ? { id: snap.id, ...snap.data() } : null;
      const files: any[] = asset?.reviewFiles || [];
      const i = files.findIndex(r => r.version === job.version && r.r2Key === job.key);
      // 這一版已經被刪（片定案、舊版清掉）或素材不見了：剛搬進去的那份也不要留
      if (i < 0 || files[i].deletedAt) return true;
      if (!files[i].fileId) {
        files[i] = { ...files[i], fileId };
        tx.update(assetRef, { reviewFiles: files });
      }
      return false;
    });
    if (orphan) await deleteFilePermanently(fileId).catch(() => {});
    await jobRef.delete();
    if (!orphan && job.notify) await notifyReviewGroup(job.editorId || '', asset, job.version, job.notify.previewToken, job.notify.host, fileId);
    return res.json({ ok: true });
  } catch (e: any) {
    console.error("review-media/copied failed:", e?.message);
    return res.status(500).json({ error: e?.message || "失敗" });
  }
});

/**
 * 給客戶的預覽頁。不用登入、不用權限：連結本身就是鑰匙（隨機 12 碼）。
 *
 * ⚠️ 2026-10-21 改成**自己的播放器**（<video> 讀 /v/<代碼>/video）：原本內嵌 Google 雲端播放器，
 *    手機上常卡在「播放中」轉圈、剛上傳的片還要等 Google 轉檔。自己播的話不用等轉檔、看不到雲端痕跡，
 *    日後換存放位置連結也不變。播不了（例如手機不支援的 .mov 編碼）才退回雲端播放器。
 * ⚠️ 2026-10-27 暫時改回 Google 雲端播放器（止血）：自己的播放器每段影片都經 Vercel 主機轉送，
 *    30 天 Fast Origin Transfer 用到 26.6 GB（免費方案上限 10 GB，超過會被停用 30 天，整個系統一起停）。
 *    根治方案＝預覽檔另放 Firebase Storage 台灣機房、瀏覽器直讀，請款通過後再做；/video 路由先關掉。
 * ⚠️ 業主可以直接按「審核通過」：效果跟內部按「業主通過」一樣，並記下時間（日後算審片要多久）。
 * ⚠️ 畫面只放片名、播放器、兩顆按鈕，不放內部資訊。業主通過後剪輯師按上傳雲端、片搬走，這頁就失效。
 */
const escapeHtml = (t: string) => t.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c]);

const previewPage = (body: string) =>
  `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><title>影片預覽｜聚浪</title>` +
  `<style>` +
  `*{box-sizing:border-box}body{margin:0;background:#111;color:#eee;font-family:system-ui,-apple-system,"PingFang TC","Noto Sans TC",sans-serif}` +
  `main{max-width:520px;margin:0 auto;padding:16px 16px calc(24px + env(safe-area-inset-bottom))}` +
  `h1{font-size:18px;font-weight:600;margin:4px 0 12px;line-height:1.4;word-break:break-word}` +
  `.v{width:100%;background:#000;border-radius:14px;overflow:hidden}` +
  // 先固定直式比例的框：影片資料載入前後高度不變，畫面不會跳、按鈕不會被推來推去（使用者 10-21：畫面晃動不好按）
  `.v{aspect-ratio:9/16;max-height:72vh;margin:0 auto}video{display:block;width:100%;height:100%;object-fit:contain;background:#000}` +
  `iframe{display:block;width:100%;aspect-ratio:9/16;max-height:72vh;border:0}` +
  `.btns{display:flex;flex-direction:column;gap:10px;margin-top:16px}` +
  `.btn{display:block;width:100%;padding:15px;border-radius:12px;border:0;font-size:16px;font-weight:700;text-align:center;text-decoration:none;cursor:pointer}` +
  `.ok{background:#2f9e5b;color:#fff}.ok:disabled{opacity:.6}.line{background:#06c755;color:#fff}.ghost{background:#2a2a2a;color:#ddd}` +
  `.done{margin-top:16px;padding:14px;border-radius:12px;background:#1d3a28;color:#b6f0c8;text-align:center;font-weight:700}` +
  `p{color:#aaa;font-size:14px;line-height:1.6}` +
  `</style></head><body><main>${body}</main></body></html>`;

app.get("/v/:token", async (req, res) => {
  const send = (body: string, status = 200) => res.status(status).type('html').set('Cache-Control', 'no-store').send(previewPage(body));
  try {
    const token = String(req.params.token);
    const snap = await adminDb.collection("previewLinks").doc(token).get();
    if (!snap.exists) return send('<h1>這個預覽連結已經失效</h1><p>請向聚浪窗口索取新的連結。</p>', 404);
    const d: any = snap.data();
    const asset: any = (await adminDb.collection("assets").doc(String(d.assetId)).get()).data() || {};
    const stage = deriveFlowStage(asset);
    const approved = !!d.clientApprovedAt || stage === 'to_upload' || stage === 'ready';
    // 有問題：回到傳連結的那個 LINE 群組講（使用者 10-21：不用官方帳號）。連結多半是在 LINE 裡點開的，
    // 關掉這頁就回到群組；關不掉（一般瀏覽器）就退回上一頁，再不行就留一句話。
    const line = `<button class="btn line" id="line">有問題？回 LINE 群組告訴我們</button><p id="lineTip" style="display:none;text-align:center">請回到 LINE 群組直接留言，我們會盡快處理。</p>`;
    const actions = approved
      ? `<div class="done">已審核通過，謝謝！</div><div class="btns">${line}</div>`
      : `<div class="btns"><button class="btn ok" id="ok">審核通過</button>${line}</div><div id="msg"></div>`;
    const t = encodeURIComponent(token);
    return send(
      `<h1>${escapeHtml(d.title || '影片預覽')}${d.version > 1 ? `<span style="font-size:14px;color:#9ad;font-weight:500">（第 ${Number(d.version)} 版）</span>` : ''}</h1>` +
      // R2 版：手機內建播放器直接向 R2 拿（簽名網址 6 小時有效、不經過 Vercel）；舊片照舊用 Google 雲端播放器
      (d.r2Key
        // preload="auto"：頁面一開就先下載，客戶按播放幾乎立刻有畫面（R2 下載不收費，11-02）
        ? `<div class="v" id="v"><video controls playsinline preload="auto" src="${escapeHtml(await presignGet(String(d.r2Key)))}"></video></div>`
        : `<div class="v" id="v"><iframe src="https://drive.google.com/file/d/${encodeURIComponent(d.fileId)}/preview" allow="autoplay; fullscreen" allowfullscreen></iframe></div>`) +
      // R2 版不用等轉檔，這句只給舊的雲端播放器
      (d.r2Key ? '' : `<p style="text-align:center;font-size:13px">剛上傳的片要等雲端處理幾分鐘，看不到請重新整理</p>`) +
      actions +
      `<script>` +
      `var lb=document.getElementById('line');if(lb)lb.addEventListener('click',function(){try{window.close()}catch(e){}setTimeout(function(){if(history.length>1)history.back();document.getElementById('lineTip').style.display='block'},300)});` +
      `var ok=document.getElementById('ok');if(ok)ok.addEventListener('click',function(){` +
      `if(!confirm('確定這支影片審核通過嗎？'))return;ok.disabled=true;ok.textContent='送出中…';` +
      `fetch('/v/${t}/approve',{method:'POST'}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||'送出失敗');` +
      `ok.parentNode.outerHTML='<div class="done">已審核通過，謝謝！</div>';})}).catch(function(e){ok.disabled=false;ok.textContent='審核通過';alert(e.message+'，請再試一次或 LINE 聯繫聚浪')})});` +
      `</script>`
    );
  } catch (e: any) {
    console.error("preview page failed:", e?.message);
    return send('<h1>預覽暫時打不開</h1><p>請稍後再試。</p>', 500);
  }
});

const previewSizeCache = new Map<string, { size: number; mime: string }>();
/**
 * 預覽頁的影片：一次回一大段（最多 64MB），邊從雲端收邊送給瀏覽器（串流）。
 * ⚠️ 10-21 實測：雲端每次請求要先等 2–3 秒才開始給資料，之後很快。舊版 4MB 一段（為了 Vercel 4.5MB 回應上限）
 *    ＝每 2 秒的片就重等一次 → 一直卡。串流不受 4.5MB 限制（實測 64MB 完整送達、約 11MB/s），只在開頭和拖進度條時等一次。
 */
const PREVIEW_STREAM_MAX = 64 * 1024 * 1024;
app.get("/v/:token/video", async (req, res) => {
  // 10-27 止血：關掉轉送（理由見上方預覽頁註解）。還開著舊頁面的人會收到 410，不再吃 Vercel 流量。
  if (req.params.token) return res.status(410).end();
  const ac = new AbortController();
  req.on('close', () => ac.abort());
  try {
    const snap = await adminDb.collection("previewLinks").doc(String(req.params.token)).get();
    if (!snap.exists) return res.status(404).end();
    const fileId = String(snap.data()!.fileId);
    let meta = previewSizeCache.get(fileId);
    if (!meta) {
      const f = await getFileFull(fileId);
      meta = { size: f.sizeBytes, mime: f.mimeType || 'video/mp4' };
      previewSizeCache.set(fileId, meta);
    }
    const m = /bytes=(\d*)-(\d*)/.exec(String(req.headers.range || ''));
    let start = m && m[1] ? Number(m[1]) : 0;
    let end = m && m[2] ? Number(m[2]) : meta.size - 1;
    if (m && !m[1] && m[2]) { start = Math.max(0, meta.size - Number(m[2])); end = meta.size - 1; } // bytes=-N
    if (start >= meta.size) return res.status(416).set('Content-Range', `bytes */${meta.size}`).end();
    end = Math.min(end, start + PREVIEW_STREAM_MAX - 1, meta.size - 1);
    const g = await fetchFileRange(fileId, start, end, ac.signal);
    if (!g.ok || !g.body) return res.status(502).end();
    res.status(206).set({
      'Content-Type': meta.mime === 'video/quicktime' ? 'video/mp4' : meta.mime,
      'Content-Range': `bytes ${start}-${end}/${meta.size}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=600',
    });
    Readable.fromWeb(g.body as any).on('error', () => res.destroy()).pipe(res);
  } catch (e: any) {
    if (ac.signal.aborted) return;
    console.error("preview stream failed:", e?.message);
    if (!res.headersSent) res.status(502).end(); else res.destroy();
  }
});

/**
 * 業主在預覽頁按「審核通過」。效果跟內部看板按「業主通過」一樣：
 * 業主審核中 → 待上傳雲端（剪輯師已經上傳過的話直接可排程）。重複按不會出錯。
 * ⚠️ 這裡不 import assetFlow（Vercel 原生 ESM，lib 裡沒寫 .js 的執行期 import 會整支掛掉），欄位手寫，
 *    對應 buildFlowUpdate＋getClientApprovalTarget 的結果。
 */
/**
 * 業主審片通過（交易內）。預覽連結 /v/ 與客戶端 /c/ 共用這一份，兩邊結果一定一樣。
 * 只有「業主審核中」才會動；其他狀態（已通過、被退回重剪…）重複按不出錯也不改任何東西。
 * ⚠️ 交易規定讀取要在寫入之前：這裡會讀廠商／剪輯師，所以呼叫端在呼叫前不能先寫。回傳這次用的時間。
 */
async function clientApproveAsset(tx: any, ref: any, a: any, who: { byName: string; note: string }): Promise<string> {
  const from = deriveFlowStage(a);
  const now = new Date().toISOString();
  if (from === 'client_review') {
    // 內部剪輯不用上傳雲端（不請款、沒人會按），業主通過就直接可排程
    const internal = await assetIsInternal(a, (r) => tx.get(r));
    const to = a.cloudUploadedAt || internal ? 'ready' : 'to_upload';
    tx.update(ref, {
      flowStage: to, flowSince: now, stage: 'finished', approved: to === 'ready',
      flowLog: [...(a.flowLog || []), { from, to, at: now, byName: who.byName, note: who.note }],
      clientApprovedAt: now,
    });
  }
  return now;
}

app.post("/v/:token/approve", async (req, res) => {
  try {
    const token = String(req.params.token);
    const linkRef = adminDb.collection("previewLinks").doc(token);
    const result = await adminDb.runTransaction(async (tx: any) => {
      const link = await tx.get(linkRef);
      if (!link.exists) return { status: 404, error: '這個預覽連結已經失效' };
      const ref = adminDb.collection("assets").doc(String(link.data().assetId));
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: 404, error: '找不到這支影片' };
      const now = await clientApproveAsset(tx, ref, snap.data(), { byName: '業主（預覽連結）', note: '業主在預覽頁按審核通過' });
      tx.update(linkRef, { clientApprovedAt: link.data().clientApprovedAt || now });
      return { status: 200 };
    });
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    return res.json({ ok: true });
  } catch (e: any) {
    console.error("preview approve failed:", e?.message);
    return res.status(502).json({ error: '送出失敗' });
  }
});

app.post("/api/drive/editor-upload-done", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    const { asset, folderId } = await loadFinishedUploadTarget(me, req.body?.assetId);
    const fileIds: string[] = Array.isArray(req.body?.fileIds) ? req.body.fileIds.map(String).slice(0, 20) : [];
    if (fileIds.length === 0) return res.status(400).json({ error: "沒有檔案" });

    const now = new Date().toISOString();
    const files: { id: string; name: string; uploadedAt: string }[] = [];
    for (const id of fileIds) {
      const f = await getFile(id);
      if (!f.parents?.includes(folderId)) {
        return res.status(400).json({ error: `「${f.name}」不在這個 IP 的成片資料夾裡` });
      }
      files.push({ id: f.id, name: f.name, uploadedAt: now });
    }
    await adminDb.collection("assets").doc(asset.id).set(
      { finishedFiles: files, clientCopyPending: true },
      { merge: true }
    );
    return res.json({ files });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendUploadTargetError(res, e);
    console.error("drive/editor-upload-done failed:", e?.message);
    return res.status(502).json({ error: e?.message || "登記成片失敗" });
  }
});

/**
 * 業主通過後，把成片複製一份到這個 IP 的客戶資料夾。冪等，重複呼叫安全。
 *
 * 2026-10-15 使用者定案：**業主通過（ready）才送**，不是一上傳就送 ——
 * 剪輯師是在業主審完之前就上傳的，客戶不能看到未定稿。
 * 觸發點：前端各個「讓片子變 ready」的寫入之後順手呼叫一次，加上每日 cron 補漏。
 *
 * 回傳的 status：copied／already（早就送過）／not_ready／no_files（手動傳的片，系統不知道是哪個檔）
 *               ／no_client_folder（IP 沒設客戶夾）／busy（另一個呼叫正在送）
 */
async function copyAssetToClient(assetId: string): Promise<{ status: string; copied?: number }> {
  const ref = adminDb.collection("assets").doc(assetId);
  // 先用交易搶一把 5 分鐘的鎖：前端觸發與 cron 可能同時到，不鎖會複製出兩份給客戶
  const claim = await adminDb.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { status: 'missing' };
    const a = snap.data();
    const files: any[] = a.finishedFiles || [];
    if (files.length === 0) return { status: 'no_files' };
    const done = new Set((a.clientCopies || []).map((c: any) => c.sourceId));
    const todo = files.filter(f => !done.has(f.id));
    if (todo.length === 0) {
      if (a.clientCopyPending) tx.update(ref, { clientCopyPending: false });
      return { status: 'already' };
    }
    if (deriveFlowStage(a) !== 'ready') return { status: 'not_ready' };
    const lockedAt = a.clientCopyingAt ? Date.parse(a.clientCopyingAt) : 0;
    if (lockedAt && Date.now() - lockedAt < 5 * 60 * 1000) return { status: 'busy' };
    tx.update(ref, { clientCopyingAt: new Date().toISOString() });
    return { status: 'go', asset: a, todo };
  });
  if (claim.status !== 'go') return { status: claim.status };

  const a: any = (claim as any).asset;
  try {
    const vSnap = await adminDb.collection("vendors").doc(String(a.vendorId)).get();
    const clientFolderId = String(vSnap.data()?.clientFolderId || '');
    // 沒設客戶夾：保留 pending，主管之後補設定，cron 就會把舊的補送過去
    if (!clientFolderId) return { status: 'no_client_folder' };

    const copies: { id: string; sourceId: string; name: string }[] = [];
    for (const f of (claim as any).todo) {
      const c = await copyFile(f.id, clientFolderId, f.name);
      copies.push({ id: c.id, sourceId: f.id, name: c.name });
    }
    await ref.update({
      clientCopies: FieldValue.arrayUnion(...copies),
      clientCopiedAt: new Date().toISOString(),
      clientCopyPending: false,
    });
    return { status: 'copied', copied: copies.length };
  } finally {
    await ref.update({ clientCopyingAt: FieldValue.delete() }).catch(() => {});
  }
}

app.post("/api/drive/copy-to-client", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    // 任何系統帳號都能觸發：要不要送、送什麼，全部由後端依素材狀態決定，前端給的只有 assetId
    await requireUser(req);
    const assetId = String(req.body?.assetId || '');
    if (!assetId) return res.status(400).json({ error: "缺少 assetId" });
    return res.json(await copyAssetToClient(assetId));
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/copy-to-client failed:", e?.message);
    return res.status(502).json({ error: e?.message || "送客戶失敗" });
  }
});

/** 每日補漏：前端觸發沒送到的（關掉分頁、網路斷掉、從別的畫面改成通過），這裡一次補齊 */
app.get("/api/cron/client-copy-sweep", async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: "unauthorized" });
  }
  if (!adminDb || !isDriveConfigured()) return res.status(503).json({ error: "not configured" });
  try {
    const snap = await adminDb.collection("assets").where("clientCopyPending", "==", true).limit(100).get();
    const tally: Record<string, number> = {};
    for (const d of snap.docs) {
      try {
        const r = await copyAssetToClient(d.id);
        tally[r.status] = (tally[r.status] || 0) + 1;
      } catch (e: any) {
        console.error("client-copy-sweep item failed", d.id, e?.message);
        tally.failed = (tally.failed || 0) + 1;
      }
    }
    res.json({ scanned: snap.size, ...tally });
  } catch (e: any) {
    console.error("client-copy-sweep failed", e);
    res.status(500).json({ error: e.message || "unknown error" });
  }
});

/**
 * 把「已經在 Drive 上的檔案」掛到一支既有素材底下。
 *
 * 兩個用途合而為一：
 *   ① 補登逐片說明（檔案已經在雲端，這裡只是把它們登記進來並打標籤）
 *   ② 事後補片段 —— 以前完全沒有入口，同事只能把整批重跑一次，
 *      而那會再建一支**重複的素材**（commit-groups 每次都 assets.doc()），
 *      然後那支幽靈片會跑進剪輯師待辦與庫存。
 *
 * ⚠️ **不相信前端給的任何東西**：每個 fileId 都用 ensureFileParent 向 Google 確認
 *    存在、而且確實落在這支素材自己的資料夾裡，否則任何登入者都能把別人的檔案掛過來。
 * ⚠️ B-roll 一樣**不另外建 Asset**：不是交付品，建了會變幽靈庫存並跑進欠片計算。
 */
app.post("/api/drive/attach-files", async (req, res) => {
  if (!requireDriveConfigured(res)) return;
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "剪輯師無法使用系統上傳" });

    const { assetId, files, brollFiles } = req.body || {};
    if (!assetId) return res.status(400).json({ error: "缺少 assetId" });
    const rawList = Array.isArray(files) ? files : [];
    const brollList = Array.isArray(brollFiles) ? brollFiles : [];
    if (rawList.length + brollList.length === 0) return res.status(400).json({ error: "沒有要掛上的檔案" });
    if (rawList.length + brollList.length > 100) return res.status(400).json({ error: "一次最多 100 個檔案" });

    const assetRef = adminDb.collection("assets").doc(String(assetId));
    const aSnap = await assetRef.get();
    if (!aSnap.exists) return res.status(404).json({ error: "找不到這支素材" });
    const asset: any = aSnap.data();

    const groupFolderId = String(asset.driveFolderId || '');
    if (!groupFolderId) {
      return res.status(409).json({
        error: "ASSET_FOLDER_UNSET",
        message: "這支素材沒有雲端資料夾（多半是以前人工建檔的），請改用上傳毛片流程。",
      });
    }
    // 資料夾是我們建的，讀得到就代表它還在。讀不到就別再往下寫紀錄。
    const folderInfo = await getFile(groupFolderId);

    const now = new Date().toISOString();
    const checked: any[] = [];
    for (const f of rawList) {
      const info = await ensureFileParent(String(f.driveFileId), groupFolderId, groupFolderId);
      checked.push({ info, note: f.note || null, kind: 'raw' as const });
    }
    if (brollList.length) {
      const brollFolderId = await ensureFolder(BROLL_FOLDER_NAME, groupFolderId);
      for (const f of brollList) {
        const info = await ensureFileParent(String(f.driveFileId), brollFolderId, brollFolderId);
        checked.push({ info, note: f.note || null, kind: 'broll' as const });
      }
    }

    for (const c of checked) {
      // ⚠️ driveFolderId 要用檔案**實際所在**的資料夾，B-roll 在子夾裡（同 commit-groups）
      const actualFolderId = c.info.parents?.[0] || groupFolderId;
      await adminDb.collection("assetUploads").doc().set({
        kind: c.kind, storage: 'drive',
        vendorId: asset.vendorId, vendorName: asset.vendorName || null,
        assetId: assetRef.id,
        batchId: groupFolderId,
        batchFolderId: folderInfo.parents?.[0] || null,
        groupName: asset.title || '', groupFolderId,
        driveFileId: c.info.id, driveFolderId: actualFolderId,
        webViewLink: c.info.webViewLink || null,
        md5Checksum: c.info.md5Checksum || null,
        fileName: c.info.name, sizeBytes: c.info.sizeBytes, mimeType: c.info.mimeType,
        note: c.note,
        shotAt: asset.filmingDate || null,
        uploadedByUid: me.uid,
        uploadedByName: me.displayName || me.email || null,
        createdAt: now,
      });
    }

    // clipNotes 是給剪輯師看的反正規化快照（規則擋住他們讀 assetUploads）。
    // 用 fileName 去重：同一個檔案被掛第二次時更新標籤，而不是列兩行。
    const existing: any[] = Array.isArray(asset.clipNotes) ? asset.clipNotes : [];
    const merged = [...existing];
    for (const c of checked) {
      const row = { fileName: c.info.name, note: c.note || '', kind: c.kind };
      const at = merged.findIndex(x => x.fileName === row.fileName);
      if (at >= 0) merged[at] = row; else merged.push(row);
    }

    await assetRef.update({ clipNotes: merged });

    return res.json({
      attached: checked.length,
      fileCount: checked.filter((c: any) => c.kind === 'raw').length,
      brollCount: checked.filter((c: any) => c.kind === 'broll').length,
    });
  } catch (e: any) {
    if (e instanceof DriveNotConfiguredError) return res.status(503).json({ error: e.message });
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("drive/attach-files failed:", e?.message);
    return res.status(502).json({ error: e?.message || "掛上檔案失敗" });
  }
});

/**
 * 改素材／成片的片名。
 *
 * 片名只存在 assets.title 一處，剪輯師工作台、請款頁、上片排程都是即時讀它，
 * 所以改這一欄剪輯師那邊就同步了。走後端是因為雲端那一組毛片資料夾也要跟著改名
 *（資料夾名＝建檔時的片名），前端沒有 Drive 權限。
 *
 * ⚠️ 已送出的請款單明細（editorInvoices.items[].title）刻意不改：送出即凍結，是帳務紀錄。
 * ⚠️ 雲端改名失敗不回滾系統片名 —— 系統這邊才是大家在看的，回 driveWarning 讓人手動補。
 */
app.post("/api/assets/rename", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "剪輯師無法修改片名" });

    const { assetId } = req.body || {};
    const title = String(req.body?.title ?? '').trim();
    if (!assetId) return res.status(400).json({ error: "缺少 assetId" });
    if (!title) return res.status(400).json({ error: "片名不能空白" });
    if (title.length > 200) return res.status(400).json({ error: "片名最多 200 字" });

    const assetRef = adminDb.collection("assets").doc(String(assetId));
    const aSnap = await assetRef.get();
    if (!aSnap.exists) return res.status(404).json({ error: "找不到這支素材" });
    const asset: any = aSnap.data();
    if (asset.title === title) return res.json({ ok: true, title, unchanged: true });

    await assetRef.update({ title });

    // 上傳紀錄的 groupName 是片名快照，跟著改才不會在對帳時出現兩個名字
    const uploads = await adminDb.collection("assetUploads").where("assetId", "==", assetRef.id).get();
    for (let i = 0; i < uploads.docs.length; i += 400) {
      const batch = adminDb.batch();
      uploads.docs.slice(i, i + 400).forEach((d: any) => batch.update(d.ref, { groupName: title }));
      await batch.commit();
    }

    let driveRenamed = false;
    let driveWarning: string | null = null;
    // 系統建的素材有 driveFolderId；舊素材是手動貼資料夾連結，只能從 url 取 id。
    const fromUrl = !asset.driveFolderId;
    const folderId = String(asset.driveFolderId || driveFolderIdFromUrl(asset.url));
    if (!folderId) {
      driveWarning = "片名已更新；此素材未連結雲端資料夾。";
    } else if (!isDriveConfigured()) {
      driveWarning = "片名已更新；雲端未設定，資料夾未同步。";
    } else {
      // 手動貼的連結可能指到多支素材共用的上層資料夾，改了會把別支的資料夾名也換掉。
      let shared = false;
      if (fromUrl) {
        const siblings = await adminDb.collection("assets").where("vendorId", "==", asset.vendorId).get();
        shared = siblings.docs.some((d: any) => d.id !== assetRef.id
          && (d.data().driveFolderId || driveFolderIdFromUrl(d.data().url)) === folderId);
        // 貼成 IP 的毛片根目錄或 B-roll 資料夾也一樣不能改
        const v = asset.vendorId
          ? (await adminDb.collection("vendors").doc(String(asset.vendorId)).get()).data() || {}
          : {};
        if (folderId === v.rawFootageFolderId || folderId === v.brollFolderId) shared = true;
      }
      if (shared) {
        driveWarning = "片名已更新；雲端資料夾由多支素材共用，未改名。";
      } else {
        try {
          await renameFile(folderId, sanitizeFolderName(title));
          driveRenamed = true;
        } catch (e: any) {
          console.error("assets/rename drive failed:", e?.message);
          driveWarning = e?.reason === 'notFound'
            ? "片名已更新；系統無權存取此雲端資料夾，請手動修改。"
            : "片名已更新；雲端資料夾同步失敗，請手動修改。";
        }
      }
    }

    return res.json({ ok: true, title, driveRenamed, driveWarning });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("assets/rename failed:", e?.message);
    return res.status(500).json({ error: e?.message || "改片名失敗" });
  }
});

// Health Check
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Password Reset Endpoint (Admin Only)
/** 工程師看登入紀錄用：Firebase Auth 自己記的最後登入／最後使用時間（登入紀錄功能上線前的也有） */
app.get("/api/admin/auth-activity", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role !== "engineer") return res.status(403).json({ error: "只有工程師可以看" });
    const out: any[] = [];
    let token: string | undefined;
    do {
      const page = await adminAuth.listUsers(1000, token);
      for (const u of page.users) out.push({ uid: u.uid, disabled: u.disabled, creationTime: toIso(u.metadata.creationTime), lastSignInTime: toIso(u.metadata.lastSignInTime), lastRefreshTime: toIso(u.metadata.lastRefreshTime) });
      token = page.pageToken;
    } while (token);
    return res.json({ users: out });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("auth-activity failed:", e?.message);
    return res.status(500).json({ error: e?.message || "讀取失敗" });
  }
});
function toIso(s?: string | null) { return s ? new Date(s).toISOString() : undefined; }

app.post("/api/admin/reset-password", async (req, res) => {
  const { targetUid, newPassword } = req.body;

  if (!targetUid || !newPassword) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  try {
    // 2026-09-30：拿掉寫死的 email 白名單（@forest.system 是假網域，驗證不了），一律看 users 文件的 role。
    const me = await requireUser(req);
    if (me.role !== "engineer" && me.role !== "manager") {
      return res.status(403).json({ error: "Unauthorized: Admin access required" });
    }
    // 經理不能重設 engineer 的密碼，否則等於能登入老闆帳號＝升級成老闆
    if (me.role !== "engineer") {
      const targetDoc = await adminDb.collection("users").doc(targetUid).get();
      if (targetDoc.data()?.role === "engineer") {
        return res.status(403).json({ error: "只有工程師可以重設工程師的密碼" });
      }
    }

    // Update the target user's password
    // Note: newPassword already includes the suffix from the client
    await adminAuth.updateUser(targetUid, {
      password: newPassword,
    });

    res.json({ success: true, message: "Password updated successfully" });
  } catch (error: any) {
    if (error?.httpStatus) return sendAuthError(res, error);
    console.error("Password reset error details:", {
      message: error.message,
      code: error.code,
      stack: error.stack
    });
    res.status(500).json({ 
      error: error.message || "Unknown error occurred",
      code: error.code || "INTERNAL_ERROR"
    });
  }
});

// Make Webhook Proxy
app.post("/api/webhook/make", async (req, res) => {
  const webhookUrl = process.env.MAKE_WEBHOOK_URL;
  if (!webhookUrl) {
    return res.status(500).json({ error: "MAKE_WEBHOOK_URL not configured" });
  }

  try {
    // 2026-09-30：原本不用登入就能打，任何人都能透過這支往 Make 灌資料。
    // 身分放 Authorization header（body 要原封不動轉給 Make，不能混進 idToken）。
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "無權限" });

    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body),
    });
    res.json({ success: response.ok });
  } catch (error: any) {
    if (error?.httpStatus) return sendAuthError(res, error);
    console.error("Webhook error:", error);
    res.status(500).json({ error: "Failed to trigger webhook" });
  }
});

// ===============================================================
// LINE Messaging API Webhook（取代原本掛掉的Make.com中繼：LINE加好友事件直接打這支）
// ===============================================================
function verifyLineSignature(rawBody: Buffer, signature: string | undefined, channelSecret: string): boolean {
  if (!signature) return false;
  const hash = Buffer.from(crypto.createHmac("SHA256", channelSecret).update(rawBody).digest("base64"));
  const given = Buffer.from(signature);
  // 定時比較，避免用回應時間一個字元一個字元猜出簽章
  return hash.length === given.length && crypto.timingSafeEqual(hash, given);
}

app.post("/api/webhook/line", async (req: any, res) => {
  const channelSecret = process.env.LINE_CHANNEL_SECRET;
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!channelSecret || !accessToken) {
    console.error("LINE webhook called but LINE_CHANNEL_SECRET / LINE_CHANNEL_ACCESS_TOKEN not configured");
    return res.status(500).json({ error: "LINE not configured" });
  }

  const signature = req.headers["x-line-signature"] as string | undefined;
  if (!verifyLineSignature(req.rawBody, signature, channelSecret)) {
    console.error("LINE webhook signature verification failed");
    return res.status(401).json({ error: "invalid signature" });
  }

  // 原本先回200再背景處理，但Vercel serverless function一送出回應就可能凍結/砍掉執行環境，
  // 導致後面的fetch/Firestore寫入直接斷線(EPIPE)。改成處理完再回應，events數量少、動作快，不會逾時
  const events = req.body?.events || [];
  for (const event of events) {
    // 業主審文案（2026-11-16）：卡片按鈕（postback）與按「要修改」之後打的字。
    // 群組與個人都接（測試模式卡片是發給管理者個人）。回 true＝這個事件已處理完。
    try {
      if (await handleCaptionLineEvent(event)) continue;
    } catch (e: any) {
      console.error("caption review LINE event failed", e?.message);
    }
    // 拍攝時間通知（2026-12-08）：卡片上的「確認」
    try {
      if (await handleBookingEvent(event) || await handleShootWrapEvent(event) || await handleShootStaffEvent(event) || await handleShootLineEvent(event)) continue;
    } catch (e: any) {
      console.error("shoot confirm LINE event failed", e?.message);
    }
    // 機器人所在的群組（2026-10-22）：要推播到群組得先知道群組 ID，而它只會出現在 webhook 事件裡。
    // 被邀進群組、或群組裡有人講話時記下 ID＋群名（不存聊天內容）；同一群一天最多查一次群名。
    if (event?.source?.type === "group" && event.source.groupId && adminDb) {
      const groupId = String(event.source.groupId);
      try {
        const ref = adminDb.collection("line_groups").doc(groupId);
        if (event.type === "leave") {
          await ref.set({ groupId, leftAt: new Date().toISOString() }, { merge: true });
        } else if (event.type === "join" || event.type === "message") {
          const snap = await ref.get();
          const last = snap.exists ? Date.parse(snap.data()?.lastSeenAt || "") : NaN;
          if (!snap.exists || snap.data()?.leftAt || !(Date.now() - last < 86400000)) {
            const sumRes = await fetch(`https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/summary`, {
              headers: { Authorization: `Bearer ${accessToken}` }
            });
            const summary: any = sumRes.ok ? await sumRes.json() : {};
            const now = new Date().toISOString();
            await ref.set({
              groupId,
              groupName: summary.groupName || snap.data()?.groupName || "",
              joinedAt: snap.data()?.joinedAt || now,
              lastSeenAt: now,
              leftAt: null,
            }, { merge: true });
            console.log("LINE group recorded", groupId, summary.groupName || "");
          }
        }
      } catch (e) {
        console.error("LINE group event handling failed", e);
      }
      // 「待審」→ 回清單（2026-10-28：推播額度用完時的備案，回覆不算額度）
      if (event.type === "message" && event.message?.type === "text" && event.replyToken && isPendingQuery(event.message.text)) {
        try {
          await sendLineReplyMessage(event.replyToken, await buildGroupPendingList(groupId, PUBLIC_BASE_URL));
        } catch (e: any) {
          console.error("LINE pending list reply failed", e?.message);
        }
      }
      continue;
    }
    // 個人：加好友（follow）時記下 LINE，員工管理才綁得到。
    // 2026-11-05 加上「傳任何一句話」也記：本來就是好友的人不會再觸發 follow（老闆本人就卡在這），
    // 以前只能叫他封鎖再解除封鎖。已經記過的人傳訊息不重寫（下面 existingSnap 有就跳過）。
    if (event?.source?.type !== "user") continue;
    if (event?.type !== "follow" && event?.type !== "message") continue;
    if (event.type === "message" && adminDb) {
      const known = await adminDb.collection("line_connections").where("lineUserId", "==", event.source.userId).limit(1).get();
      if (!known.empty) continue;
    }
    const lineUserId = event.source.userId;
    try {
      const profileRes = await fetch(`https://api.line.me/v2/bot/profile/${lineUserId}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const profile: any = profileRes.ok ? await profileRes.json() : {};

      if (!adminDb) continue;
      const existingSnap = await adminDb.collection("line_connections").where("lineUserId", "==", lineUserId).limit(1).get();
      const data = {
        lineUserId,
        lineDisplayName: profile.displayName || "",
        linePictureUrl: profile.pictureUrl || "",
        // 保留既有綁定，重新加好友不會清掉已經綁好的系統帳號
        UserId: existingSnap.empty ? "" : (existingSnap.docs[0].data().UserId || ""),
        createdAt: existingSnap.empty ? new Date().toISOString() : existingSnap.docs[0].data().createdAt
      };
      if (existingSnap.empty) {
        await adminDb.collection("line_connections").add(data);
      } else {
        await adminDb.collection("line_connections").doc(existingSnap.docs[0].id).update(data);
      }
      console.log("LINE follow event recorded for", lineUserId);
    } catch (e) {
      console.error("LINE follow event handling failed", e);
    }
  }

  res.status(200).json({ ok: true });
});

// ===============================================================
// 業主審文案（2026-11-16）。規格與「為什麼這樣做」見 src/lib/captionReview.ts 開頭。
//
// - 送審：小編按鈕 → POST /api/posts/caption-review/send → notify('caption_review') 發到該 IP 的客戶群組
// - 業主在 LINE 按鈕／打字：handleCaptionLineEvent（由 /api/webhook/line 呼叫）
// - 文案頁：GET /c/:token（每個 IP 一條固定連結，代碼存 captionLinks；免登入）
// ⚠️ captionLinks collection 只有這裡（admin SDK）讀寫（captionFeedbackWindows 11-18 起不再使用），
//    firestore.rules 沒有開放＝前端與剪輯師帳號都碰不到，不要去規則裡加。
// ===============================================================
const CAPTION_LINKS = "captionLinks";

const taipeiMonthNow = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7);
/** 這篇貼文在文案頁的哪個月：照「歸檔月份」，跟貼文管理同一個口徑（1/29 的片可能算 2 月份） */
const captionPostMonth = (p: any) => isMonthKey(p?.targetMonth) ? p.targetMonth
  : isMonthKey(String(p?.scheduledAt || '').slice(0, 7)) ? String(p.scheduledAt).slice(0, 7) : taipeiMonthNow();

/** 這個 IP 的文案頁代碼（沒有就建一個；之後永遠同一條連結，業主可以存起來） */
async function ensureCaptionToken(vendorId: string): Promise<string> {
  const q = await adminDb.collection(CAPTION_LINKS).where("vendorId", "==", vendorId).limit(1).get();
  if (!q.empty) return q.docs[0].id;
  const token = crypto.randomBytes(15).toString('base64url');
  await adminDb.collection(CAPTION_LINKS).doc(token).set({ vendorId, createdAt: new Date().toISOString() });
  return token;
}

/** 某位同事綁定的 LINE（users.lineUserId 存的是 line_connections 文件 id，要再查一次才是真的 LINE id） */
async function userTargetByUid(uid: string): Promise<NotifyTarget[]> {
  if (!uid) return [];
  const u = (await adminDb.collection("users").doc(uid).get()).data();
  if (!u?.lineUserId) return [];
  const c = await adminDb.collection("line_connections").doc(u.lineUserId).get();
  const id = c.exists ? c.data()?.lineUserId : null;
  return id ? [{ type: "user", id, label: u.displayName || u.username || "同事" }] : [];
}

/** 業主有動作（要修改／在文案頁改了字／按 OK）→ 通知送審的那位小編（12-02 使用者：按 OK 也要通知，小編才不用一直刷） */
async function notifyCaptionFeedback(post: any, what: string) {
  try {
    const vendor = (await adminDb.collection("vendors").doc(String(post.vendorId)).get()).data() || {};
    const targets = await userTargetByUid(String(post.captionReview?.sentByUid || post.createdBy || ''));
    const when = captionDateLabel(post.scheduledAt);
    const text = `📝 ${vendor.name || ''}｜${when ? `${when} ` : ''}《${String(post.title || '未命名').slice(0, 20)}》\n${what}`;
    await notify("caption_feedback", targets, [{ type: "text", text }], text.replace(/\n/g, ' '));
  } catch (e: any) {
    console.error("caption feedback notify failed", e?.message);
  }
}

/** 這篇貼文掛的片：直接掛（assetId）或排上片日指過來（asset.plannedPostId），同 clientPortalData */
async function captionAssetOfPost(p: any): Promise<any | null> {
  if (p.assetId && p.assetId !== 'to_be_added') {
    const s = await adminDb.collection("assets").doc(String(p.assetId)).get();
    if (s.exists) return { id: s.id, ...s.data() };
  }
  const q = await adminDb.collection("assets").where("plannedPostId", "==", String(p.id)).limit(3).get();
  const d = q.docs.find((x: any) => !x.data()?.voidedAt);
  return d ? { id: d.id, ...d.data() } : null;
}

/**
 * 文案卡片的封面小圖＋「看影片」（12-02）。沒掛片、雲端還沒產好縮圖 → 什麼都不給，卡片照舊只有片名。
 * 封面網址走自己的 /c/<代碼>/cover/<素材>，?f= 帶檔案 id 前幾碼：片換了版本網址就不同，LINE 不會拿到舊圖。
 */
async function captionCardMedia(p: any, token: string, base: string): Promise<{ coverUrl?: string; videoUrl?: string }> {
  try {
    const a = await captionAssetOfPost(p);
    const fileId = captionCoverFileId(a);
    if (!a || !fileId || !isFullDriveConfigured()) return {};
    const thumb = await getThumbnailFull(fileId, 64); // 先確認雲端已經有縮圖（小張就好）
    if (!thumb) return {};
    const preview = captionPreviewToken(a);
    return {
      coverUrl: `${base}/c/${token}/cover/${a.id}?f=${encodeURIComponent(fileId.slice(0, 10))}`,
      ...(preview ? { videoUrl: `${base}/v/${preview}` } : {}),
    };
  } catch (e: any) {
    console.error("caption card media failed:", e?.message);
    return {};
  }
}

app.post("/api/posts/caption-review/send", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "沒有權限" });
    const ids: string[] = [...new Set<string>((Array.isArray(req.body?.postIds) ? req.body.postIds : []).map(String))];
    if (!ids.length) return res.status(400).json({ error: "沒有選貼文" });
    if (ids.length > CAPTION_CARDS_MAX) return res.status(400).json({ error: `一次最多送 ${CAPTION_CARDS_MAX} 篇` });
    const snaps = await Promise.all(ids.map(id => adminDb.collection("posts").doc(id).get()));
    if (snaps.some((s: any) => !s.exists)) return res.status(404).json({ error: "有貼文已經不存在，請重新整理" });
    const posts: any[] = snaps.map((s: any) => ({ id: s.id, ...s.data() }))
      .sort((a: any, b: any) => String(a.scheduledAt || '9').localeCompare(String(b.scheduledAt || '9')));
    const vendorId = String(posts[0].vendorId);
    if (posts.some(p => p.vendorId !== vendorId)) return res.status(400).json({ error: "一次只能送同一個 IP 的文案" });
    const bad = posts.find(p => !canSendCaption(p));
    if (bad) return res.status(400).json({ error: `「${String(bad.title || '').slice(0, 30)}」還沒寫文案或已經發布，不能送審` });
    const vendor = (await adminDb.collection("vendors").doc(vendorId).get()).data();
    if (!vendor) return res.status(404).json({ error: "找不到這個 IP" });
    if (!vendor.clientLineGroupId) return res.status(409).json({ error: "這個 IP 還沒綁客戶 LINE 群組，請先到「LINE 串接管理 → 客戶群組」綁定" });

    const token = await ensureCaptionToken(vendorId);
    const base = PUBLIC_BASE_URL;
    const media = await Promise.all(posts.map(p => captionCardMedia(p, token, base)));
    const messages: any[] = buildCaptionReviewMessages(posts.map((p, i) => ({
      postId: p.id, vendorName: vendor.name || '', title: p.title || '', content: p.content || '',
      scheduledAt: p.scheduledAt, platforms: p.platforms, sendCount: (p.captionReview?.sendCount || 0) + 1,
      pageUrl: `${base}/c/${token}?m=${captionPostMonth(p)}&p=${p.id}`,
      ...media[i],
    })));
    // 卡片被 LINE 拒絕時 notify() 會改發這段純文字（沒有按鈕，但文案與連結都還在）
    messages[0]._fallbackText = (`文案確認｜${vendor.name || ''}\n\n` + posts.map(p =>
      `${captionDateLabel(p.scheduledAt)} ${p.title || ''}\n${p.content || ''}`).join('\n\n────\n\n')).slice(0, 4500)
      + `\n\n確認或修改請開：${base}/c/${token}`;
    const r = await notify("caption_review", [{ type: "group", id: String(vendor.clientLineGroupId), label: `客戶群組（${vendor.name || ''}）` }],
      messages, `${vendor.name || ''}：${posts.length} 篇文案送業主確認`, { vendorOpen: vendor.captionReviewOpen === true });
    if (r.mode === 'off') return res.status(409).json({ error: "「業主審文案」通知目前是關閉的，請到「LINE 串接管理 → 通知規則」打開" });
    if (!r.sent) return res.status(502).json({ error: "LINE 沒有發出去，請到通知中心看原因" });
    // 測試（這個 IP 還沒開放）：卡片只到管理者，業主根本沒看到 → 貼文不標「已送審」，免得以為在等業主
    if (r.mode === 'test') return res.json({ ok: true, mode: r.mode, count: posts.length });

    const now = new Date().toISOString();
    const batch = adminDb.batch();
    for (const p of posts) {
      batch.update(adminDb.collection("posts").doc(p.id), {
        clientConfirmed: false,
        "captionReview.sentAt": now,
        "captionReview.sentByUid": me.uid,
        "captionReview.sentByName": me.displayName || '',
        "captionReview.sendCount": FieldValue.increment(1),
        "captionReview.approvedAt": FieldValue.delete(),
        "captionReview.approvedVia": FieldValue.delete(),
        "captionReview.approvedByName": FieldValue.delete(),
        "captionReview.approvedContent": FieldValue.delete(),
        "captionReview.changeRequestedAt": FieldValue.delete(),
        "captionReview.changeRequestedByName": FieldValue.delete(),
      });
    }
    await batch.commit();
    return res.json({ ok: true, mode: r.mode, count: posts.length });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("caption review send failed:", e?.message);
    return res.status(502).json({ error: "送審失敗，請再試一次" });
  }
});

/** 小編拿某個 IP 的文案頁連結（沒綁群組時手動貼給業主用） */
app.post("/api/posts/caption-review/link", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role === 'editor') return res.status(403).json({ error: "沒有權限" });
    const vendorId = String(req.body?.vendorId || '');
    if (!vendorId || !(await adminDb.collection("vendors").doc(vendorId).get()).exists) return res.status(404).json({ error: "找不到這個 IP" });
    // 一個 IP 永遠同一條、不帶月份（11-18 使用者：要貼在記事本上固定用；打開預設當月，業主自己切月份）
    return res.json({ url: `${PUBLIC_BASE_URL}/c/${await ensureCaptionToken(vendorId)}` });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("caption review link failed:", e?.message);
    return res.status(502).json({ error: "拿不到連結，請再試一次" });
  }
});

/** 按按鈕的人在 LINE 上的名字（群組成員／個人），查不到就叫「業主」 */
async function captionActorName(src: any): Promise<string> {
  try {
    const url = src.type === 'group'
      ? `https://api.line.me/v2/bot/group/${encodeURIComponent(src.groupId)}/member/${encodeURIComponent(src.userId)}`
      : `https://api.line.me/v2/bot/profile/${encodeURIComponent(src.userId)}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    return (r.ok ? String(((await r.json()) as any)?.displayName || '') : '').slice(0, 40) || '業主';
  } catch {
    return '業主';
  }
}

/**
 * 這個來源可以對這個 IP 的文案按按鈕嗎：
 * - 群組：必須是該 IP 綁定的客戶群組（卡片被轉傳到別的群組，按了無效）
 * - 個人：必須是綁了系統帳號的同事（測試模式卡片發給管理者本人）
 */
async function captionSourceAllowed(src: any, vendorId: string): Promise<boolean> {
  if (src.type === 'group') {
    const v = (await adminDb.collection("vendors").doc(String(vendorId)).get()).data();
    return !!v?.clientLineGroupId && v.clientLineGroupId === src.groupId;
  }
  if (src.type === 'user') {
    const c = await adminDb.collection("line_connections").where("lineUserId", "==", src.userId).limit(1).get();
    return !c.empty && !!c.docs[0].data()?.UserId;
  }
  return false;
}

/**
 * LINE 事件裡跟審文案有關的部分：只處理卡片上的按鈕（postback）。回 true＝已處理完；回 false＝webhook 照原本的流程繼續。
 *
 * 11-18 拿掉「按要修改後 10 分鐘內打的字收成意見」：業主在群組跟別人聊天、講別篇的事都會被亂收（使用者：這機制危險）。
 * 改文案一律到客戶端網頁（直接改字或留言），群組聊天內容系統一概不存。
 * 新卡片只剩「文案確認」一顆 postback；舊卡片的「要修改」只回一句請他開網頁。
 */
async function handleCaptionLineEvent(event: any): Promise<boolean> {
  if (!adminDb || event?.type !== 'postback') return false;
  const src = event?.source || {};
  const reply = async (text: string) => {
    if (!event.replyToken) return;
    try { await sendLineReplyMessage(event.replyToken, { type: "text", text }); } catch (e: any) { console.error("caption reply failed", e?.message); }
  };
  const pb = parseCaptionPostback(event.postback?.data);
  if (!pb) return false;
  const ref = adminDb.collection("posts").doc(pb.postId);
  const snap = await ref.get();
  if (!snap.exists) { await reply(captionReplyText('gone')); return true; }
  const p: any = { id: snap.id, ...snap.data() };
  if (!(await captionSourceAllowed(src, p.vendorId))) { await reply(captionReplyText('wrong_group')); return true; }
  if (p.status === 'published') { await reply(captionReplyText('published', p)); return true; }
  if (pb.action === 'fix') { await reply(captionReplyText('fix', p)); return true; }
  if (p.clientConfirmed) { await reply(captionReplyText('already', p)); return true; }
  const byName = await captionActorName(src);
  const now = new Date().toISOString();
  // 業主確認＝業主審核＋內部檢核一起打勾（11-18 使用者：送出去的就是內部看過的版本，不用再回後台勾）
  await ref.update({
    clientConfirmed: true, internalConfirmed: true,
    "captionReview.approvedAt": now, "captionReview.approvedVia": 'line',
    "captionReview.approvedByName": byName, "captionReview.approvedContent": String(p.content || ''),
    "captionReview.changeRequestedAt": FieldValue.delete(), "captionReview.changeRequestedByName": FieldValue.delete(),
  });
  await reply(captionReplyText('ok', p));
  await notifyCaptionFeedback(p, `✅ ${byName && byName !== '業主' ? `業主（${byName}）` : '業主'}在 LINE 按了「文案 OK」`);
  return true;
}

/**
 * 客戶端（業主看的那一面）。畫面是獨立的前端入口 client.html → src/client/（跟主系統同一套樣式，但不載入主系統與 Firebase）。
 * - 正式站：vercel.json 把 /c/<代碼> 直接改寫到靜態的 /client.html，不會進到這支；這裡是本機與非 Vercel 環境用的。
 * - 資料一律走下面的 /c/:token/data，由 src/lib/clientPortal.ts 白名單挑欄位（業主的瀏覽器不直接讀資料庫）。
 */
let viteDev: any = null;
app.get("/c/:token", async (_req, res, next) => {
  try {
    if (viteDev) {
      const html = await viteDev.transformIndexHtml("/client.html", readFileSync(path.join(process.cwd(), "client.html"), "utf8"));
      return res.status(200).type('html').set('Cache-Control', 'no-store').send(html);
    }
    return res.sendFile(path.join(process.cwd(), "dist", "client.html"));
  } catch (e) {
    return next(e);
  }
});

/** 這支片是不是內部剪輯（不用上傳雲端，業主通過就直接可排程）。判定同 src/lib/editorRoster.ts isInternalWork */
async function assetIsInternal(a: any, get: (ref: any) => Promise<any> = (ref) => ref.get()): Promise<boolean> {
  if (a?.internalEdit) return true;
  let editorId = String(a?.billableEditorId || a?.editorId || '');
  if (!editorId && a?.vendorId) editorId = String((await get(adminDb.collection("vendors").doc(String(a.vendorId)))).data()?.editorId || '');
  if (!editorId) return false;
  return (await get(adminDb.collection("editors").doc(editorId))).data()?.kind === 'internal';
}

app.get("/c/:token/data", async (req, res) => {
  try {
    const link = await adminDb.collection(CAPTION_LINKS).doc(String(req.params.token)).get();
    if (!link.exists) return res.status(404).json({ error: '這個連結已經失效，請向聚浪窗口索取新的連結' });
    const vendorId = String(link.data().vendorId);
    const month = isMonthKey(req.query.m) ? String(req.query.m) : taipeiMonthNow();
    const data = await loadClientPortalData(vendorId, month, {
      db: adminDb, presign: (key) => presignGet(key), isInternal: (a) => assetIsInternal(a),
    });
    return res.set('Cache-Control', 'no-store').json(data);
  } catch (e: any) {
    console.error("client portal data failed:", e?.message);
    return res.status(502).json({ error: '資料暫時讀不到，請稍後再試' });
  }
});

/**
 * 文案卡片上的封面小圖（12-02）。LINE 開卡片時來拿；只認這個 IP 的固定代碼＋這個 IP 的片。
 * 圖片從雲端縮圖轉出來，CDN 快取一週（一張約幾十 KB，不會吃流量）。
 */
app.get("/c/:token/cover/:assetId", async (req, res) => {
  try {
    const link = await adminDb.collection(CAPTION_LINKS).doc(String(req.params.token)).get();
    if (!link.exists) return res.status(404).end();
    const snap = await adminDb.collection("assets").doc(String(req.params.assetId)).get();
    if (!snap.exists || snap.data()?.vendorId !== link.data()?.vendorId) return res.status(404).end();
    const fileId = captionCoverFileId({ id: snap.id, ...snap.data() });
    const thumb = fileId && isFullDriveConfigured() ? await getThumbnailFull(fileId, 640) : null;
    if (!thumb) return res.status(404).end();
    return res.status(200).type(thumb.contentType)
      .set('Cache-Control', 'public, max-age=604800, s-maxage=604800').send(thumb.bytes);
  } catch (e: any) {
    console.error("caption cover failed:", e?.message);
    return res.status(502).end();
  }
});

/** 業主在客戶端按影片「審核通過」。效果跟 /v/:token/approve 完全一樣（同一個 clientApproveAsset） */
app.post("/c/:token/video-approve", async (req, res) => {
  try {
    const linkRef = adminDb.collection(CAPTION_LINKS).doc(String(req.params.token));
    const assetId = String(req.body?.assetId || '');
    if (!assetId) return res.status(400).json({ error: '找不到這支影片' });
    const result = await adminDb.runTransaction(async (tx: any) => {
      const link = await tx.get(linkRef);
      if (!link.exists) return { status: 404, error: '這個連結已經失效' };
      const ref = adminDb.collection("assets").doc(assetId);
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data().vendorId !== link.data().vendorId) return { status: 404, error: '找不到這支影片' };
      await clientApproveAsset(tx, ref, snap.data(), { byName: '業主（客戶端）', note: '業主在客戶端按審核通過' });
      return { status: 200 };
    });
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    return res.json({ ok: true });
  } catch (e: any) {
    console.error("client portal video approve failed:", e?.message);
    return res.status(502).json({ error: '送出失敗' });
  }
});

/**
 * 業主在文案頁按「文案 OK」（action=approve）或改字後「儲存並確認」（action=edit）。
 * 只能動「這條連結的 IP、已送審過、還沒發布」的貼文；改字會把改之前的版本留在 captionReview.history。
 */
async function captionPageWrite(token: string, postId: string, newContent: string | null) {
  const linkRef = adminDb.collection(CAPTION_LINKS).doc(token);
  return adminDb.runTransaction(async (tx: any) => {
    const link = await tx.get(linkRef);
    if (!link.exists) return { status: 404, error: '這個連結已經失效' };
    const ref = adminDb.collection("posts").doc(postId);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data().vendorId !== link.data().vendorId) return { status: 404, error: '找不到這篇貼文' };
    const p: any = { id: snap.id, ...snap.data() };
    if (p.status === 'published') return { status: 409, error: '這篇已經發布了' };
    if (!p.captionReview?.sentAt && !p.clientConfirmed) return { status: 409, error: '這篇文案還在準備中' };
    const now = new Date().toISOString();
    const before = String(p.content || '');
    const edited = newContent !== null && newContent !== before;
    if (newContent === null && p.clientConfirmed) return { status: 200, post: p, edited: false, already: true };
    tx.update(ref, {
      clientConfirmed: true, internalConfirmed: true, // 同 LINE 按 OK：業主確認＝兩個勾一起打（11-18）
      ...(edited ? {
        content: newContent,
        "captionReview.history": [...(p.captionReview?.history || []), { at: now, by: 'client', byName: '業主（文案頁）', before, after: newContent }].slice(-20),
      } : {}),
      "captionReview.approvedAt": now,
      "captionReview.approvedVia": edited ? 'page_edit' : 'page',
      "captionReview.approvedByName": '業主（文案頁）',
      "captionReview.approvedContent": edited ? newContent : before,
      "captionReview.changeRequestedAt": FieldValue.delete(),
      "captionReview.changeRequestedByName": FieldValue.delete(),
    });
    return { status: 200, post: p, edited };
  });
}

app.post("/c/:token/approve", async (req, res) => {
  try {
    const r: any = await captionPageWrite(String(req.params.token), String(req.body?.postId || ''), null);
    if (r.status !== 200) return res.status(r.status).json({ error: r.error });
    if (!r.already) await notifyCaptionFeedback(r.post, '✅ 業主在文案頁按了「文案 OK」');
    return res.json({ ok: true });
  } catch (e: any) {
    console.error("caption page approve failed:", e?.message);
    return res.status(502).json({ error: '送出失敗' });
  }
});

app.post("/c/:token/edit", async (req, res) => {
  try {
    const content = String(req.body?.content ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) return res.status(400).json({ error: '文案不能是空的' });
    if (content.length > CAPTION_MAX_LEN) return res.status(400).json({ error: `文案最多 ${CAPTION_MAX_LEN} 字` });
    const r: any = await captionPageWrite(String(req.params.token), String(req.body?.postId || ''), content);
    if (r.status !== 200) return res.status(r.status).json({ error: r.error });
    // 11-19 使用者嫌太長：直接列改了哪裡（最多 3 處），不再解釋修改紀錄在哪
    if (r.edited) await notifyCaptionFeedback(r.post, ['業主改了文案並確認：', ...diffSummaryLines(String(r.post.content || ''), content).map(l => `・${l}`)].join('\n'));
    return res.json({ ok: true });
  } catch (e: any) {
    console.error("caption page edit failed:", e?.message);
    return res.status(502).json({ error: '儲存失敗' });
  }
});

/**
 * 業主在網頁留言給小編（11-18：取代 LINE「要修改後 10 分鐘內打字」）。
 * 記在貼文的業主意見、拿掉確認勾、狀態變「依您的意見修改中」，並通知送審的小編。小編改好重送會清掉。
 */
app.post("/c/:token/comment", async (req, res) => {
  try {
    const text = String(req.body?.text ?? '').replace(/\r\n/g, '\n').trim();
    if (!text) return res.status(400).json({ error: '請寫要修改的地方' });
    if (text.length > 2000) return res.status(400).json({ error: '留言最多 2000 字' });
    const token = String(req.params.token);
    const postId = String(req.body?.postId || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(postId) || !/^[A-Za-z0-9_-]{1,64}$/.test(token)) return res.status(400).json({ error: '找不到這篇貼文' });
    const r: any = await adminDb.runTransaction(async (tx: any) => {
      const link = await tx.get(adminDb.collection(CAPTION_LINKS).doc(token));
      if (!link.exists) return { status: 404, error: '這個連結已經失效' };
      const ref = adminDb.collection("posts").doc(postId);
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data().vendorId !== link.data().vendorId) return { status: 404, error: '找不到這篇貼文' };
      const p: any = { id: snap.id, ...snap.data() };
      if (p.status === 'published') return { status: 409, error: '這篇已經發布了，要調整請直接在群組告訴我們' };
      if (!p.captionReview?.sentAt && !p.clientConfirmed) return { status: 409, error: '這篇文案還在準備中' };
      // 一篇最多留 30 則（連結外流被灌爆、每則都會 LINE 通知小編）
      if ((p.captionReview?.feedback || []).length >= 30) return { status: 429, error: '這篇的留言太多了，請直接在群組告訴我們' };
      const now = new Date().toISOString();
      tx.update(ref, {
        clientConfirmed: false,
        "captionReview.feedback": FieldValue.arrayUnion({ at: now, byName: '業主（文案頁）', text, via: 'page' }),
        "captionReview.changeRequestedAt": now, "captionReview.changeRequestedByName": '業主（文案頁）',
        "captionReview.approvedAt": FieldValue.delete(), "captionReview.approvedVia": FieldValue.delete(),
        "captionReview.approvedByName": FieldValue.delete(), "captionReview.approvedContent": FieldValue.delete(),
      });
      return { status: 200, post: p };
    });
    if (r.status !== 200) return res.status(r.status).json({ error: r.error });
    await notifyCaptionFeedback(r.post, `業主在網頁留言要修改文案：\n「${text.slice(0, 300)}${text.length > 300 ? '…' : ''}」`);
    return res.json({ ok: true });
  } catch (e: any) {
    console.error("caption page comment failed:", e?.message);
    return res.status(502).json({ error: '送出失敗' });
  }
});

// ===============================================================
// LINE 影片庫存告急主動推播（每日彙整一則，只推 severity='shoot' 的IP）
// ===============================================================
async function sendLinePushMessage(to: string, message: any) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken) throw new Error("LINE_CHANNEL_ACCESS_TOKEN not configured");
  const res = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ to, messages: [message] }),
  });
  if (!res.ok) {
    throw new Error(`LINE push failed (${res.status}): ${await res.text()}`);
  }
}

/** 一次推多則（最多 5 則；LINE 一次呼叫只算一則額度） */
async function sendLinePushMessages(to: string, messages: any[]) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken) throw new Error("LINE_CHANNEL_ACCESS_TOKEN not configured");
  const res = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ to, messages: messages.slice(0, 5) }),
  });
  if (!res.ok) throw new Error(`LINE push failed (${res.status}): ${await res.text()}`);
}

// ===============================================================
// 通知中心（2026-11-05）：所有 LINE 推播的單一出口，見 src/lib/notify/kinds.ts
// 規則（關閉／測試／正式）存在 appConfig/notifications，畫面在「LINE 串接管理 → 通知規則」。
// ⚠️ 新的推播一律走 notify()，不要再直接 sendLinePushMessage —— 不然規則管不到、紀錄也看不到。
//    （只有工程師按的「發測試」按鈕例外，那是測線路本身。）
// ===============================================================
type NotifyTarget = { type: "group" | "user"; id: string; label: string };

let notifyRulesCache: { at: number; rules: NotifyRules } | null = null;
/** 規則讀一次快取 10 分鐘（省資料庫讀取）；畫面改規則時會清掉 */
async function getNotifyRules(): Promise<NotifyRules> {
  if (notifyRulesCache && Date.now() - notifyRulesCache.at < 10 * 60_000) return notifyRulesCache.rules;
  const snap = await adminDb.collection("appConfig").doc("notifications").get();
  const rules = (snap.exists ? snap.data()?.rules : null) || {};
  notifyRulesCache = { at: Date.now(), rules };
  return rules;
}

/** 某些角色的人綁定的 LINE（不受舊總開關影響；開不開由 notify 的規則決定） */
async function userTargetsByRoles(roles: string[]): Promise<NotifyTarget[]> {
  const snaps = await Promise.all(roles.map((role) => adminDb.collection("users").where("role", "==", role).get()));
  const users = snaps.flatMap((s: any) => s.docs).map((d: any) => d.data()).filter((u: any) => u.lineUserId);
  const out: NotifyTarget[] = [];
  for (const u of users) {
    const c = await adminDb.collection("line_connections").doc(u.lineUserId).get();
    const id = c.exists ? c.data()?.lineUserId : null;
    if (id && !out.some((t) => t.id === id)) out.push({ type: "user", id, label: u.displayName || u.username || "同事" });
  }
  return out;
}

/** 老闆：engineer 綁定的 LINE ＋ PUBLISH_AUDIT_LINE_TO（備援）。測試模式也發到這裡 */
async function ownerTargets(): Promise<NotifyTarget[]> {
  const t = await userTargetsByRoles(["engineer"]);
  for (const id of String(process.env.PUBLISH_AUDIT_LINE_TO || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    if (!t.some((x) => x.id === id)) t.push({ type: "user", id, label: "管理者" });
  }
  return t;
}

/** 群組人數（LINE 推到群組是按人數扣額度）。存在 line_groups，一天更新一次 */
async function groupMemberCount(groupId: string): Promise<number> {
  try {
    const ref = adminDb.collection("line_groups").doc(groupId);
    const g = (await ref.get()).data() || {};
    if (g.memberCount && Date.now() - Date.parse(g.memberCountAt || "") < 86400_000) return g.memberCount;
    const r = await fetch(`https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/members/count`, {
      headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` },
    });
    const count = r.ok ? Number(((await r.json()) as any)?.count) || 0 : 0;
    if (count) await ref.set({ memberCount: count, memberCountAt: new Date().toISOString() }, { merge: true });
    return count || 1;
  } catch {
    return 1;
  }
}

/**
 * 發通知的唯一入口。
 * - off：不發、不記
 * - test：改發給老闆，前面多一則「［測試］…正式時會發給：…」
 * - live：照 targets 發
 * 有發的每次都寫一筆 notificationLogs（發給誰、成功沒、扣幾則），通知中心頁看得到。
 */
async function notify(kind: string, targets: NotifyTarget[], messages: any[], summary: string,
  opts: { vendorOpen?: boolean } = {}): Promise<{ mode: NotifyMode; sent: number; units: number }> {
  const def = NOTIFY_KIND_MAP.get(kind);
  const globalMode = resolveNotifyMode(kind, await getNotifyRules(), personalPushEnabled());
  // 逐 IP 開放的通知（業主審文案）：廠商卡有勾才正式發，沒勾＝測試
  const mode = def?.perVendor ? resolvePerVendorMode(globalMode, Boolean(opts.vendorOpen)) : globalMode;
  if (mode === "off" || !def) return { mode, sent: 0, units: 0 };
  let actual = targets;
  let msgs = messages;
  if (mode === "test") {
    actual = await ownerTargets();
    const who = targets.map((t) => t.label).join("、") || "（沒有收件人）";
    msgs = [{ type: "text", text: `［測試］${def.label}，正式時會發給：${who}` }, ...messages]; // 測試＝改發管理者
  }
  const results: any[] = [];
  for (const t of actual) {
    const units = t.type === "group" ? await groupMemberCount(t.id) : 1;
    try {
      const own = t.type === "group" ? msgs : plainMentions(msgs); // 個人聊天不能標註所有人
      try {
        await sendLinePushMessages(t.id, finalizeMessages(own));
      } catch (e: any) {
        // 標註被拒（400）→ 換成一般文字再發一次，卡片和按鈕要保住
        if (!own.some((m) => m?.type === "textV2") || !/\(400\)/.test(String(e?.message))) throw e;
        await sendLinePushMessages(t.id, finalizeMessages(plainMentions(own)));
      }
      results.push({ type: t.type, label: t.label, ok: true, units });
    } catch (e: any) {
      // 卡片格式被 LINE 拒絕（400）→ 改發純文字，通知不能因為版面漏掉
      if (msgs.some((m) => m?.type === "flex") && /\(400\)/.test(String(e?.message))) {
        try {
          await sendLinePushMessages(t.id, finalizeMessages(plainMentions(msgs), true));
          results.push({ type: t.type, label: t.label, ok: true, units, note: "卡片被拒，改發文字", error: String(e?.message || e).slice(0, 300) });
          continue;
        } catch (e2: any) { e = e2; }
      }
      results.push({ type: t.type, label: t.label, ok: false, units: 0, error: String(e?.message || e).slice(0, 300) });
    }
  }
  const sent = results.filter((r) => r.ok).length;
  const units = results.reduce((n, r) => n + (r.units || 0), 0);
  try {
    if (results.length) {
      await adminDb.collection("notificationLogs").add({
        kind, mode, summary: String(summary || "").slice(0, 200), at: new Date().toISOString(),
        intended: targets.map((t) => t.label), results, units,
      });
    }
  } catch (e: any) {
    console.error("notification log failed", e?.message);
  }
  return { mode, sent, units };
}

// 回覆（reply）不算每月訊息額度，推播（push）才算；replyToken 只能用一次、要在收到事件後盡快用
async function sendLineReplyMessage(replyToken: string, message: any) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken) throw new Error("LINE_CHANNEL_ACCESS_TOKEN not configured");
  const res = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ replyToken, messages: [message] }),
  });
  if (!res.ok) throw new Error(`LINE reply failed (${res.status}): ${await res.text()}`);
}

/** 群組裡打「待審」：列出這個群組的剪輯師所有還沒結束的送審片（見 src/lib/lineReviewNotify.ts listPendingReviews） */
async function buildGroupPendingList(groupId: string, baseUrl: string) {
  const editorIds = new Set((await adminDb.collection("editors").where("lineGroupId", "==", groupId).get()).docs
    .filter((d: any) => !d.data()?.leftAt).map((d: any) => d.id));
  if (!editorIds.size) return { type: "text", text: "這個群組還沒有設定給哪位剪輯師，請主管到「剪輯師管理」設定通知群組" };
  const vendorEditor = new Map<string, string>((await adminDb.collection("vendors").get()).docs
    .map((d: any) => [d.id, String(d.data()?.editorId || '')]));
  const assets = (await adminDb.collection("assets").where("flowStage", "in", ["client_review", "to_upload"]).get()).docs
    .map((d: any) => ({ id: d.id, ...d.data() }))
    .filter((a: any) => editorIds.has(a.editorId || vendorEditor.get(a.vendorId) || ''))
    .map((a: any) => ({ ...a, stage: deriveFlowStage(a) }));
  return buildPendingListMessage(listPendingReviews(assets), baseUrl);
}

const SEVERITY_COLOR = "#B95755"; // 使用者覺得原本#DC2626太飽和，改用磚紅色調，同樣目前只有shoot一種嚴重度會用到

function buildStockAlertBubble(
  vendor: any,
  alert: any,
  lastShootDate: string | null,
  monthProgress: { target: number; delivered: number }
) {
  const statusText = alert.owed > 0
    ? `已欠 ${alert.owed} 支`
    : `庫存剩 ${Math.max(0, Math.floor(alert.totalRunwayDays))} 天`;

  const row = (label: string, value: string) => ({
    type: "box",
    layout: "horizontal",
    margin: "sm",
    contents: [
      { type: "text", text: label, size: "sm", color: "#999999", flex: 2 },
      { type: "text", text: value, size: "sm", color: "#333333", flex: 5, wrap: true },
    ],
  });

  const monthPct = monthProgress.target > 0
    ? Math.max(0, Math.min(100, Math.round((monthProgress.delivered / monthProgress.target) * 100)))
    : 0;

  const monthProgressRow = {
    type: "box",
    layout: "vertical",
    margin: "sm",
    spacing: "xs",
    contents: [
      {
        type: "box",
        layout: "horizontal",
        contents: [
          { type: "text", text: "本月進度", size: "sm", color: "#999999", flex: 2 },
          { type: "text", text: `${monthProgress.delivered}/${monthProgress.target} 支`, size: "sm", color: "#333333", flex: 5 },
        ],
      },
      {
        type: "box",
        layout: "vertical",
        backgroundColor: "#EEEEEE",
        cornerRadius: "3px",
        height: "6px",
        contents: [
          { type: "box", layout: "vertical", backgroundColor: SEVERITY_COLOR, cornerRadius: "3px", width: `${monthPct}%`, height: "6px", contents: [] },
        ],
      },
    ],
  };

  return {
    type: "bubble",
    size: "kilo",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: SEVERITY_COLOR,
      paddingAll: "12px",
      contents: [
        { type: "text", text: "🔴 需拍片", color: "#FFFFFF", weight: "bold", size: "sm" },
      ],
    },
    body: {
      type: "box",
      layout: "vertical",
      paddingAll: "16px",
      contents: [
        { type: "text", text: vendor.name, weight: "bold", size: "xl" },
        { type: "separator", margin: "md" },
        row("狀態", statusText),
        monthProgressRow,
        row("庫存", `成片 ${alert.finishedStock}・素材 ${alert.rawStock}`),
        row("上次拍攝", lastShootDate || "尚無紀錄"),
      ],
    },
    footer: {
      type: "box",
      layout: "vertical",
      contents: [
        {
          type: "button",
          style: "primary",
          color: SEVERITY_COLOR,
          action: { type: "uri", label: "前往安排拍攝", uri: "https://julongsocial.vercel.app/?tab=shootBookings" },
        },
      ],
    },
  };
}

// 跟 Dashboard.tsx 的「影片素材警示」卡片同一套公式(getAvailableVideoAssets/getOwedVideoCount/getVideoStockAlert)，
// 避免前端跟推播兩邊各算一份、數字對不起來。
// 只推 severity==='shoot'（真的不夠/有積欠，最急迫）；'edit'(催剪輯)不推，那是內部流程不用主動吵。
// 7天內已有預約(status='booked')的IP先不推——已經排進去了，重複推是雜訊。
async function buildStockAlertMessage(): Promise<any | null> {
  const [vendorsSnap, postsSnap, assetsSnap, bookingsSnap] = await Promise.all([
    adminDb.collection("vendors").get(),
    adminDb.collection("posts").get(),
    adminDb.collection("assets").get(),
    adminDb.collection("shootBookings").get(),
  ]);
  const vendors = vendorsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const posts = postsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const assets = assetsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const bookings = bookingsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));

  const now = new Date();
  const month = now.toISOString().slice(0, 7);
  const today = now.toISOString().slice(0, 10);
  const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // 「上次拍攝」：預約＋素材拍攝日取最晚（見 src/lib/lastShoot.ts，只看結案預約會把大發 10 月的拍攝漏掉）
  const twToday = new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const lastShootLabel = (vendorId: string): string | null => {
    const d = lastShootDate(vendorId, bookings, assets, twToday);
    if (!d) return null;
    const [, m, day] = d.split("-");
    return `${m}/${day}`;
  };

  const urgentVendors = vendors
    .filter((v: any) => hasVideoTrackingScope(v, month))
    .map((vendor: any) => {
      const vendorAssets = getAvailableVideoAssets(vendor.id, assets, posts);
      const owed = getOwedVideoCount(vendor, posts, assets, vendorAssets.length);
      const alert = getVideoStockAlert(vendor, vendorAssets, owed);
      const hasUpcomingBooking = bookings.some((b: any) =>
        b.vendorId === vendor.id && isShootUpcoming(b, today) && b.scheduledDate <= sevenDaysFromNow
      );
      const monthEntry = getDeficitBreakdown(vendor, posts, assets, month).monthlyShortfalls.find((e: any) => e.month === month);
      const monthProgress = { target: monthEntry?.target ?? 0, delivered: monthEntry?.delivered ?? 0 };
      return { vendor, alert, hasUpcomingBooking, monthProgress };
    })
    .filter(({ alert, hasUpcomingBooking }: any) => alert.severity === "shoot" && !hasUpcomingBooking);

  if (urgentVendors.length === 0) return null;

  // LINE carousel 上限 12 張，超過整則會被回 400，告急家數一多反而一則都送不出去。
  // 欠片多的排前面，欠片一樣則庫存天數少的在前，被截掉的才是相對不那麼急的。
  const shown = [...urgentVendors]
    .sort((a: any, b: any) =>
      (b.alert.owed - a.alert.owed) || (a.alert.totalRunwayDays - b.alert.totalRunwayDays)
    )
    .slice(0, 12);

  const bubbles = shown.map(({ vendor, alert, monthProgress }: any) =>
    buildStockAlertBubble(vendor, alert, lastShootLabel(vendor.id), monthProgress)
  );

  // 數字給真的總數，但有截掉就要講，不然看到 12 張會以為就這些。
  const omitted = urgentVendors.length - shown.length;
  return {
    type: "flex",
    altText: omitted > 0
      ? `【聚浪拍攝提醒】${urgentVendors.length}個IP庫存告急，需盡快安排拍攝（卡片先附最急的 12 家）`
      : `【聚浪拍攝提醒】${urgentVendors.length}個IP庫存告急，需盡快安排拍攝`,
    contents: { type: "carousel", contents: bubbles },
  };
}

// 依角色找出已綁定LINE的推播對象。
//
// 注意：users.lineUserId 存的其實是 line_connections 的文件ID(UserManagement.tsx綁定時寫入的是
// connection.id，不是真正的LINE user ID)，要推播必須再查一次 line_connections 文件本身的
// lineUserId 欄位(U開頭)才是LINE Messaging API push要的真正對象。
// 同事個人 LINE 通知總開關（2026-10-30 使用者決定先全部關掉，省 LINE 則數）。
// 所有發給「個人」的推播（庫存警示、製作進度彙總、交棒通知、TimeTree 同步失敗警報）都經過這裡拿收件人，
// 關掉＝一律回空清單、一則都不發。群組通知（剪輯群組送審／提醒）不經過這裡，照常發。
// 要重新打開：Vercel 環境變數 LINE_PERSONAL_PUSH=on。
const personalPushEnabled = () => process.env.LINE_PERSONAL_PUSH === "on";

async function getRecipientsByRoles(roles: string[]): Promise<string[]> {
  if (!personalPushEnabled()) return [];
  const snaps = await Promise.all(
    roles.map((role) => adminDb.collection("users").where("role", "==", role).get())
  );
  const connectionIds = snaps
    .flatMap((snap: any) => snap.docs)
    .map((d: any) => d.data().lineUserId)
    .filter((id: any): id is string => !!id);

  const recipients = await Promise.all([...new Set(connectionIds)].map(async (connId: any) => {
    const connDoc = await adminDb.collection("line_connections").doc(connId).get();
    return connDoc.exists ? connDoc.data()?.lineUserId : null;
  }));
  return [...new Set(recipients.filter((id: any): id is string => !!id))];
}

async function getStockAlertRecipients(): Promise<string[]> {
  return getRecipientsByRoles(["engineer"]);
}

// ─── 製作交棒通知 ────────────────────────────────────────────────
// 這幾個事件就是過去只能靠 LINE 私訊口耳相傳、一漏就整條線斷掉的交接點。
//
// ⚠️ 現階段每種事件都只推給 engineer（老闆本人）——老闆明確說怕吵到同事，
// 等工作流跑順、大家習慣用系統之後，再把 roles 換成註解裡寫的真正對象即可，呼叫端不用改。
type FlowNotifyKind = "submitted" | "uploaded" | "client_slow" | "due_soon";

// ⚠️ 四種都還寫死 engineer，等於全部塞給老闆一個人 —— 這是「LINE 好吵」的第三個原因。
// 角色路由（藏鏡人／小編）還沒做，之後要拆的話改這裡就好。
// client_slow / due_soon 目前**沒有任何地方會送出**（卡關提醒已於 2026-08-12 拿掉），
// 型別與文案留著是為了將來要加回來時不用重寫。
const FLOW_NOTIFY_ROLES: Record<FlowNotifyKind, string[]> = {
  submitted: ["engineer"],   // 未來：藏鏡人 —— 有新片轉成片了，拿去給業主審
  uploaded: ["engineer"],    // 未來：小編 —— 雲端已上傳，可以排程了
  client_slow: ["engineer"], // 停用中
  due_soon: ["engineer"],    // 停用中
};

const FLOW_NOTIFY_STYLE: Record<FlowNotifyKind, { title: string; color: string }> = {
  submitted: { title: "🎬 有新片要給業主審", color: "#5A5A40" },
  uploaded: { title: "✅ 雲端已上傳，可排程", color: "#2F7D5B" },
  client_slow: { title: "⏳ 業主遲遲未回覆", color: "#B95755" },
  due_soon: { title: "⚠️ 快到發布日還沒片", color: "#B95755" },
};

// 業主審核拖過幾天才算「拖太久」。跟前端 FLOW_STALE_DAYS.client_review 一致。
const CLIENT_REVIEW_SLOW_DAYS = 3;
// 發布日前幾天內還沒走到「可排程」就提醒
const DUE_SOON_DAYS = 3;

function buildFlowBubble(
  kind: FlowNotifyKind,
  info: { vendorName: string; title: string; stageLabel: string; scheduledAt?: string | null; days?: number; note?: string | null; revisionCount?: number }
) {
  const style = FLOW_NOTIFY_STYLE[kind];
  const row = (label: string, value: string) => ({
    type: "box",
    layout: "horizontal",
    margin: "sm",
    contents: [
      { type: "text", text: label, size: "sm", color: "#999999", flex: 2 },
      { type: "text", text: value, size: "sm", color: "#333333", flex: 5, wrap: true },
    ],
  });

  const rows: any[] = [row("IP", info.vendorName), row("目前狀態", info.stageLabel)];
  if (info.scheduledAt) {
    const d = new Date(info.scheduledAt);
    if (!Number.isNaN(d.getTime())) {
      rows.push(row("預定發布", `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`));
    }
  }
  if (typeof info.days === "number") rows.push(row("已停留", `${info.days} 天`));
  if (info.revisionCount) rows.push(row("退回次數", `${info.revisionCount} 次`));
  if (info.note) rows.push(row("業主意見", info.note));

  return {
    type: "bubble",
    size: "kilo",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: style.color,
      paddingAll: "12px",
      contents: [{ type: "text", text: style.title, color: "#FFFFFF", weight: "bold", size: "sm" }],
    },
    body: {
      type: "box",
      layout: "vertical",
      paddingAll: "16px",
      contents: [
        // 片名放最大：老闆特別要求通知要帶片名，不然收到也不知道是哪一支
        { type: "text", text: info.title, weight: "bold", size: "lg", wrap: true },
        { type: "separator", margin: "md" },
        ...rows,
      ],
    },
    footer: {
      type: "box",
      layout: "vertical",
      contents: [
        {
          type: "button",
          style: "primary",
          color: style.color,
          action: { type: "uri", label: "查看製作進度", uri: "https://julongsocial.vercel.app/?tab=shootBookings" },
        },
      ],
    },
  };
}

// 剪輯師/小編在畫面上推進交棒後，前端呼叫這支發即時通知。
// 內容一律由伺服器重新讀 Firestore 組出來，不採用前端傳來的文字，避免被偽造成任意推播內容。
//
// ⚠️ Vercel serverless 在回應後就會凍結執行，所以推播一定要 await 完才 res.json，
// 不能為了讓前端快一點而 fire-and-forget（那在正式站會靜默不送）。
app.post("/api/notify/flow-event", async (req, res) => {
  const { idToken, assetId, kind } = req.body as { idToken?: string; assetId?: string; kind?: FlowNotifyKind };
  if (!idToken || !assetId || !kind) return res.status(400).json({ error: "Missing idToken/assetId/kind" });
  if (!(kind in FLOW_NOTIFY_ROLES)) return res.status(400).json({ error: "Unknown kind" });
  if (!adminAuth || !adminDb) return res.status(500).json({ error: "Firebase Admin not initialized" });

  try {
    // 只要是本系統的登入者就能觸發（剪輯師也要能觸發「轉成片」通知）；
    // 內容不由呼叫端決定，所以不需要再限角色。
    // ⚠️ 但一定要是系統建立的帳號（有 users 文件），不然任何 Google 帳號都能拿來狂推 LINE。
    await requireUser(req);

    const assetDoc = await adminDb.collection("assets").doc(assetId).get();
    if (!assetDoc.exists) return res.status(404).json({ error: "asset not found" });
    const asset: any = assetDoc.data();

    const vendorDoc = await adminDb.collection("vendors").doc(asset.vendorId).get();
    const vendorName = vendorDoc.exists ? vendorDoc.data()?.name || "未知IP" : "未知IP";

    let scheduledAt: string | null = null;
    if (asset.usedInPostId) {
      const postDoc = await adminDb.collection("posts").doc(asset.usedInPostId).get();
      if (postDoc.exists) scheduledAt = postDoc.data()?.scheduledAt || null;
    }

    const message = {
      type: "flex",
      altText: `【聚浪製作進度】${FLOW_NOTIFY_STYLE[kind].title}：${asset.title}`,
      contents: buildFlowBubble(kind, {
        vendorName,
        title: asset.title || "(未命名素材)",
        stageLabel: FLOW_STAGE_LABEL[deriveFlowStage(asset)] || "未知",
        scheduledAt,
        revisionCount: asset.revisionCount,
      }),
    };

    const r = await notify("flow_event", await userTargetsByRoles(FLOW_NOTIFY_ROLES[kind]), [message], `${FLOW_NOTIFY_STYLE[kind].title}：${asset.title || ''}`);
    res.json({ pushed: r.sent > 0, recipientCount: r.sent, mode: r.mode });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("flow-event notify failed", e);
    res.status(500).json({ error: e.message || "unknown error" });
  }
});

/**
 * 剪輯費等董事付款（2026-12-15）。規則與文字在 src/lib/notify/payableNotice.ts。
 * 董事還沒綁 LINE 時改推管理者並註明，不要無聲漏掉。
 */
async function pushPayableNotice(kind: "new" | "reminder", now = new Date()): Promise<{ sent: number; reachedChairman: boolean }> {
  const none = { sent: 0, reachedChairman: false };
  const invoices = (await adminDb.collection("editorInvoices").where("status", "in", ["approved", "released", "payment_processing"]).get()).docs.map((d: any) => d.data());
  if (kind === "reminder" && !shouldRemindPayable(invoices, now)) return none;
  const text = payableMessage(invoices, kind, now, PUBLIC_BASE_URL);
  if (!text) return none;
  const chairmen = await userTargetsByRoles(["chairman"]);
  const targets = chairmen.length ? chairmen : (await ownerTargets()).map((t) => ({ ...t, label: "董事（還沒綁 LINE，先發管理者）" }));
  const r = await notify("payable_waiting", targets,
    [textToFlex(text, { footnote: chairmen.length ? undefined : "董事還沒綁 LINE，先通知管理者" })], text.split("\n")[0]);
  return { sent: r.sent, reachedChairman: r.mode === "live" && chairmen.length > 0 && r.sent > 0 };
}

// 主管按「請款單送審」後前端呼叫。內容由伺服器重讀請款單組出來，不採用前端的文字或金額。
// 只認「這個人在 10 分鐘內剛送審的單」，避免被拿來重複推播。
app.post("/api/notify/payable-approved", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role !== "engineer" && me.role !== "manager") return res.status(403).json({ error: "只有主管可以用" });
    const invoiceId = String(req.body?.invoiceId || "");
    const inv: any = invoiceId && !invoiceId.includes("/") ? (await adminDb.collection("editorInvoices").doc(invoiceId).get()).data() : null;
    if (inv?.status !== "approved" || inv.approvedByUid !== me.uid || Date.now() - Date.parse(inv.approvedAt) > 10 * 60_000) {
      return res.status(400).json({ error: "這張單不是剛送審的" });
    }
    res.json(await pushPayableNotice("new"));
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("payable-approved notify failed", e);
    res.status(500).json({ error: e.message || "unknown error" });
  }
});

// 每日掃「卡住的片」：業主拖太久、以及快到發布日卻還沒走到可排程。
// 這是老闆最痛的那一刀——過去要等小編排程時才發現沒片，那時候已經來不及了。
// 每日交片彙總：昨天到今天有哪些片「交片送審」或「上傳雲端」，一天推一則。
//
// 為什麼不再即時推：老闆 2026-08-12 回報「LINE 好吵」，剪輯師每轉一支成片就跳一則。
// 交片這件事本身不急（球在業主那邊，我們也不是收到通知就馬上能做什麼），彙總成一則就夠。
//
// 為什麼卡關提醒(業主遲遲未回覆／快到發布日)整個拿掉：老闆 2026-08-12 決定不要這種提醒。
// 原本的實作還有兩個 bug 讓它特別吵——沒有排除「不列入統計/冷凍中/已終止」的廠商
// （實測 32 張卡有 31 張是秀姨、小馬的練習片跟已終止的二寶P媽），而且每天重推同一批、
// 完全沒有去重（有一支已經連推 89 天）。整條拿掉之後這兩個問題自然消失。
// ⚠️ 如果哪天要把「快到發布日還沒片」加回來，記得先做廠商過濾跟去重，不然會重演。
async function buildFlowDigestMessage(): Promise<any | null> {
  const [assetsSnap, postsSnap, vendorsSnap] = await Promise.all([
    adminDb.collection("assets").get(),
    adminDb.collection("posts").get(),
    adminDb.collection("vendors").get(),
  ]);
  const posts = postsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const postById = new Map(posts.map((p: any) => [p.id, p]));

  // 只推「還在跑的客戶」。不列入統計(秀姨/小馬等內部練習帳號)、冷凍中、已終止的一律不吵。
  // 這是原本卡關提醒最大的雜訊來源，新的彙總不能再犯。
  const today = new Date().toISOString().slice(0, 10);
  const activeVendor = new Map<string, string>();
  for (const d of vendorsSnap.docs) {
    const v: any = d.data();
    if (v.excludeFromStats) continue;
    if (v.status === "ended") continue;
    if (v.status === "paused" && (!v.pausedUntil || v.pausedUntil > today)) continue;
    activeVendor.set(d.id, v.name || "未知IP");
  }

  const now = new Date();
  const since = now.getTime() - 24 * 60 * 60 * 1000;
  const inWindow = (iso?: string) => !!iso && new Date(iso).getTime() >= since;

  const bubbles: any[] = [];
  for (const d of assetsSnap.docs) {
    const asset: any = { id: d.id, ...d.data() };
    if (asset.type !== "video" || asset.status === "archived" || asset.voidedAt) continue;
    const vName = activeVendor.get(asset.vendorId);
    if (!vName) continue;

    // 一支片同一天可能又送審又上傳，以較後面那一棒為準，只推一張卡
    const kind: FlowNotifyKind | null = inWindow(asset.cloudUploadedAt)
      ? "uploaded"
      : inWindow(asset.submittedAt)
        ? "submitted"
        : null;
    if (!kind) continue;

    const post: any = asset.usedInPostId ? postById.get(asset.usedInPostId) : null;
    bubbles.push({
      kind,
      bubble: buildFlowBubble(kind, {
        vendorName: vName,
        title: asset.title || "(未命名素材)",
        stageLabel: FLOW_STAGE_LABEL[deriveFlowStage(asset)] || "未知",
        scheduledAt: post?.scheduledAt || null,
        revisionCount: asset.revisionCount,
      }),
    });
  }

  if (bubbles.length === 0) return null;
  // 可排程的排前面（那是小編真的能動手的），LINE carousel 上限 12
  const ordered = [...bubbles.filter(b => b.kind === "uploaded"), ...bubbles.filter(b => b.kind !== "uploaded")].slice(0, 12);
  return {
    type: "flex",
    altText: `【聚浪製作進度】今日交片 ${bubbles.length} 支`,
    contents: { type: "carousel", contents: ordered.map(b => b.bubble) },
  };
}

/** 每位有設 LINE 群組的剪輯師：挑出該提醒的片，一群一則 */
async function pushReviewReminders(baseUrl: string) {
  const editors = (await adminDb.collection("editors").get()).docs
    .map((d: any) => ({ id: d.id, ...d.data() })).filter((e: any) => e.lineGroupId && !e.leftAt);
  if (!editors.length) return { groups: 0 };
  const vendorEditor = new Map<string, string>((await adminDb.collection("vendors").get()).docs
    .map((d: any) => [d.id, String(d.data()?.editorId || '')]));
  const assets = (await adminDb.collection("assets").where("flowStage", "in", ["client_review", "to_upload"]).get()).docs
    .map((d: any) => ({ id: d.id, ...d.data() }));
  const sent: any[] = [];
  for (const ed of editors) {
    const mine = assets
      .filter((a: any) => (a.editorId || vendorEditor.get(a.vendorId)) === ed.id)
      .map((a: any) => ({ ...a, stage: deriveFlowStage(a) }));
    const picked = pickReviewReminders(mine);
    const message = buildReminderMessage(picked, baseUrl);
    if (!message) continue;
    await notify("editor_reminder", [{ type: "group", id: ed.lineGroupId, label: `剪輯群組（${ed.name || ''}）` }], [message],
      `客戶還沒審 ${picked.clientSlow.length}、待完成 ${picked.notCompleted.length}`);
    sent.push({ editor: ed.name, clientSlow: picked.clientSlow.length, notCompleted: picked.notCompleted.length });
  }
  return { groups: sent.length, sent };
}

app.get("/api/cron/flow-digest-push", async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: "unauthorized" });
  }
  if (!adminDb) return res.status(500).json({ error: "Firebase Admin not initialized" });

  // 剪輯群組的每 2 天審片提醒（見 src/lib/lineReviewNotify.ts）。跟彙總互不影響，任一邊失敗另一邊照發。
  let reminders: any = null;
  try {
    reminders = await pushReviewReminders(PUBLIC_BASE_URL);
  } catch (e: any) {
    console.error("review reminders failed", e);
  }

  // 剪輯費送審後一直沒付款 → 上班日提醒董事（失敗不影響其他通知）
  try {
    await pushPayableNotice("reminder");
  } catch (e: any) {
    console.error("payable reminder failed", e);
  }

  try {
    const message = await buildFlowDigestMessage();
    if (!message) return res.json({ pushed: false, reason: "no handoffs today", reminders });

    const r = await notify("flow_digest",
      await userTargetsByRoles([...new Set([...FLOW_NOTIFY_ROLES.submitted, ...FLOW_NOTIFY_ROLES.uploaded])]),
      [message], "製作進度彙總");
    res.json({ pushed: r.sent > 0, recipientCount: r.sent, mode: r.mode, reminders });
  } catch (e: any) {
    console.error("flow-digest-push failed", e);
    res.status(500).json({ error: e.message || "unknown error" });
  }
});

// 剪輯群組的送審通知／審片提醒長什麼樣子：主管／工程師帳號往「機器人所在的群組」發一則【測試】（2026-10-22）。
// LINE 金鑰是 Vercel 敏感變數，本機拿不到，只能由正式站發。群組必須在 line_groups 裡，不能亂指定對象。
app.post("/api/admin/test-review-notify", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role !== 'engineer' && me.role !== 'manager') return res.status(403).json({ error: "只有主管可以用" });
    const groupId = String(req.body?.groupId || '');
    const group = groupId ? await adminDb.collection("line_groups").doc(groupId).get() : null;
    if (!group?.exists || group.data()?.leftAt) return res.status(400).json({ error: "機器人不在這個群組" });
    // 拿最近一支還在審核中的真片當樣本：已完成的片檔案搬走了、公開連結也收掉，按鈕會打不開（10-22 第一次測試就踩到）
    const snap = await adminDb.collection("assets").where("flowStage", "in", ["client_review", "to_upload"]).get();
    const sample: any = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))
      .filter((a: any) => a.reviewFiles?.length && !a.cloudUploadedAt)
      .sort((a: any, b: any) => String(b.reviewFiles.at(-1).uploadedAt).localeCompare(String(a.reviewFiles.at(-1).uploadedAt)))[0];
    if (!sample) return res.status(404).json({ error: "還沒有走系統送審的片可當樣本" });
    const latest = sample.reviewFiles.at(-1);
    const baseUrl = PUBLIC_BASE_URL;
    const vendorEditorId = String((await adminDb.collection("vendors").doc(sample.vendorId).get()).data()?.editorId || '');
    const editorName = String((await adminDb.collection("editors").doc(sample.editorId || vendorEditorId || '_').get()).data()?.name || '');
    const title = `【測試】${sample.title || ''}`;
    await sendLinePushMessage(groupId, buildReviewNotifyMessage({
      vendorName: sample.vendorName || '', title, version: latest.version || 1, editorName,
      previewUrl: `${baseUrl}/v/${latest.previewToken}`, fileId: latest.fileId,
    }));
    const item = { assetId: sample.id, title, vendorName: sample.vendorName || '', days: 2, previewToken: latest.previewToken, version: latest.version };
    await sendLinePushMessage(groupId, buildReminderMessage({ clientSlow: [item], notCompleted: [{ ...item, days: 2 }] }, baseUrl));
    return res.json({ ok: true, sample: sample.title });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("test-review-notify failed", e);
    return res.status(500).json({ error: e?.message || "失敗" });
  }
});

// 同事個人通知：綁好之後發一則【測試】給本人（2026-12-16）。只能發給已綁定系統帳號的人，文字固定，不能自訂。
app.post("/api/admin/test-person-notify", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role !== 'engineer' && me.role !== 'manager') return res.status(403).json({ error: "只有主管可以用" });
    const id = String(req.body?.connectionId || '');
    const conn: any = id && !id.includes('/') ? (await adminDb.collection("line_connections").doc(id).get()).data() : null;
    const user: any = conn?.UserId ? (await adminDb.collection("users").doc(String(conn.UserId)).get()).data() : null;
    // 兩邊都要對得起來：正式通知是從 users.lineUserId 找人，只看一邊會測過了卻收不到
    if (!conn?.lineUserId || !user || user.lineUserId !== id) return res.status(400).json({ error: "這個 LINE 還沒綁好系統帳號" });
    await sendLinePushMessages(conn.lineUserId, finalizeMessages([textToFlex(`✅ LINE 綁定成功\n${conn.lineDisplayName || ''}，你已經綁定聚浪系統。\n之後需要你處理的事，會從這裡通知。`, { footnote: "這是測試訊息，不用回覆" })]));
    res.json({ ok: true });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("test-person-notify failed", e);
    res.status(500).json({ error: e?.message || "失敗" });
  }
});

// LINE 串接管理頁的「帳號狀態」（2026-10-30）：現在連的是哪個官方帳號、Webhook 有沒有指到這裡、本月用了幾則。
// 金鑰只在伺服器，前端只拿結果。只有主管／工程師。
app.post("/api/admin/line-status", async (req, res) => {
  try {
    const me = await requireUser(req);
    if (me.role !== 'engineer' && me.role !== 'manager') return res.status(403).json({ error: "只有主管可以看" });
    const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
    if (!token) return res.json({ configured: false });
    const H = { Authorization: `Bearer ${token}` };
    const get = async (url: string) => { const r = await fetch(url, { headers: H }); return r.ok ? r.json() : null; };
    const [info, webhook, quota, used]: any[] = await Promise.all([
      get("https://api.line.me/v2/bot/info"),
      get("https://api.line.me/v2/bot/channel/webhook/endpoint"),
      get("https://api.line.me/v2/bot/message/quota"),
      get("https://api.line.me/v2/bot/message/quota/consumption"),
    ]);
    return res.json({
      configured: true,
      botName: info?.displayName || null,
      basicId: info?.basicId || null,
      pictureUrl: info?.pictureUrl || null,
      webhookUrl: webhook?.endpoint || null,
      webhookActive: !!webhook?.active,
      // 只比路徑：本機預覽時 host 是 localhost，比整串網址會誤報「指到別的網址」
      webhookPointsHere: !!webhook?.endpoint && String(webhook.endpoint).replace(/\/$/, '').endsWith('/api/webhook/line'),
      quotaType: quota?.type || null, // none＝沒有上限（付費加購）、limited＝有上限
      quota: quota?.value ?? null,
      used: used?.totalUsage ?? null,
      personalPush: personalPushEnabled(),
    });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("line-status failed", e);
    return res.status(500).json({ error: e?.message || "失敗" });
  }
});

// 後台「測試製作進度推播」用，方便驗證不用等隔天排程
app.post("/api/admin/test-flow-digest-push", async (req, res) => {
  const { idToken } = req.body;
  if (!idToken) return res.status(400).json({ error: "Missing idToken" });
  if (!adminAuth || !adminDb) return res.status(500).json({ error: "Firebase Admin not initialized" });

  try {
    const decodedToken = await adminAuth.verifyIdToken(idToken);
    const requesterDoc = await adminDb.collection("users").doc(decodedToken.uid).get();
    if (requesterDoc.data()?.role !== "engineer") {
      return res.status(403).json({ error: "Unauthorized: engineer only" });
    }

    const message = await buildFlowDigestMessage();
    if (!message) return res.json({ pushed: false, reason: "no handoffs today" });

    const recipients = await getRecipientsByRoles(["engineer"]);
    if (recipients.length === 0) return res.json({ pushed: false, reason: "no recipients bound" });

    await Promise.all(recipients.map((to) => sendLinePushMessage(to, message)));
    res.json({ pushed: true, recipientCount: recipients.length, message });
  } catch (error: any) {
    console.error("test-flow-digest-push failed", error);
    res.status(500).json({ error: error.message || "Unknown error occurred" });
  }
});

// ===============================================================
// 發布稽核（2026-11-05）：排程 vs IG/FB 實際發出去的貼文，見 src/lib/publishAudit.ts
// 每分鐘由 Cloudflare Worker 打一次（Vercel 免費方案的 cron 一天只能一次）。
// ===============================================================

/** 指定幾個同事（uid）綁定的 LINE；沒綁的也回傳名字，給「正式時會發給誰」看 */
async function userTargetsByUids(uids: string[]): Promise<{ bound: NotifyTarget[]; names: string[] }> {
  const bound: NotifyTarget[] = [];
  const names: string[] = [];
  for (const uid of [...new Set(uids)]) {
    const u = (await adminDb.collection("users").doc(uid).get()).data();
    if (!u) continue;
    const name = u.displayName || u.username || "同事";
    let id: string | null = null;
    if (u.lineUserId) id = (await adminDb.collection("line_connections").doc(u.lineUserId).get()).data()?.lineUserId || null;
    names.push(id ? name : `${name}（還沒綁 LINE）`);
    if (id && !bound.some((t) => t.id === id)) bound.push({ type: "user", id, label: name });
  }
  return { bound, names };
}

/**
 * 拍攝前確認：先藏鏡人（src/lib/shootStaffCheck.ts）、他確認了才發給客戶（src/lib/shootConfirm.ts）。
 * 每個整點由審片 Worker 叫 publish-audit 時順便跑，只讀接下來兩週的預約（通常十筆內）。
 * 測試模式兩張都只發管理者，紀錄標 test，切正式後作廢重來。
 */
async function runShootConfirm(now = new Date()): Promise<number> {
  const rules = await getNotifyRules();
  const staffMode = resolveNotifyMode("shoot_staff_check", rules, personalPushEnabled());
  const clientMode = resolveNotifyMode("shoot_reminder", rules, personalPushEnabled());
  if (staffMode === "off" && clientMode === "off") return 0;
  const snap = await adminDb.collection("shootBookings").where("scheduledDate", "in", staffDaysToScan(now)).get();
  let sent = 0;
  for (const d of snap.docs) {
    const raw = { id: d.id, ...d.data() } as ShootBookingLike & { note?: string };
    const ask = staffMode === "off" ? null : dueStaff(dropTestState(raw, staffMode === "live"), now);
    // 客戶那張切正式後，測試時管理者按的「藏鏡人確認」不算數
    const c = dropTestState(raw, clientMode === "live");
    const toClient = clientMode !== "off" && Boolean(staffMode === "off" || staffStateFor(c).confirmedAt) && shouldNotifyClient(c, now);
    if (!ask && !toClient) continue;
    const v = (await adminDb.collection("vendors").doc(String(raw.vendorId)).get()).data() || {};

    if (ask) {
      const b = dropTestState(raw, staffMode === "live");
      const uids = [...(v.assignedUserIds || []), ...(ask === "remind" ? v.pmUserIds || [] : [])];
      const { bound, names } = await userTargetsByUids(uids);
      const targets = bound.length ? bound : (await ownerTargets()).map((t) => ({ ...t, label: names.join("、") || "管理者" }));
      const r = await notify("shoot_staff_check", targets,
        [buildStaffCheckMessage({ booking: b, vendorName: v.name || "", kind: ask, hasClientGroup: !!v.clientLineGroupId, now })],
        `${v.name || ""} ${slotOf(b)} 藏鏡人${ask === "ask" ? "確認" : "還沒確認"}`);
      sent += r.sent;
      // 沒送出去（LINE 出錯）就不記，下個整點再試：漏了這張，客戶也不會收到通知
      if (r.sent) await d.ref.update({ staffConfirm: { ...staffStateFor(b), ...(r.mode === "test" ? { test: true } : {}), [ask === "ask" ? "askedAt" : "remindedAt"]: now.toISOString() } });
    }

    if (toClient && v.clientLineGroupId) {
      const changed = clientHasOtherTime(c as BookingLike);
      const r = await notify("shoot_reminder", [{ type: "group", id: String(v.clientLineGroupId), label: `客戶群組（${v.name || ""}）` }],
        [mentionAll(changed ? "拍攝時間有異動，請協助確認。" : "拍攝時間通知，請協助確認。"), buildShootConfirmMessage({ booking: c, vendorName: v.name || "", now, changed })],
        `${v.name || ""} ${slotOf(c)} 拍攝確認`);
      sent += r.sent;
      // 整個 clientConfirm 換掉（不用 merge）：時間改過的話，舊那場的紀錄要一起清掉
      // 沒送出去就不記，下個整點再試
      const check = (raw as BookingLike).bookingCheck;
      if (r.sent) await d.ref.update({ ...(check && r.mode === "live" ? { "bookingCheck.clientSlot": slotOf(c) } : {}), clientConfirm: { ...stateFor(c), ...(r.mode === "test" ? { test: true } : {}), firstSentAt: now.toISOString() } });
    }
  }
  return sent;
}

/** 按按鈕的人是不是這個 IP 的藏鏡人／PM、主管或工程師；是就回名字 */
async function shootStaffName(event: any, v: any): Promise<string | null> {
  if (event.source?.type !== "user") return null;
  const conn = (await adminDb.collection("line_connections").where("lineUserId", "==", event.source.userId).limit(1).get()).docs[0]?.data();
  const u = conn?.UserId ? (await adminDb.collection("users").doc(String(conn.UserId)).get()).data() : null;
  if (!u || u.disabledAt) return null;
  const ok = ["engineer", "manager"].includes(u.role) || [...(v.assignedUserIds || []), ...(v.pmUserIds || [])].includes(conn.UserId);
  return ok ? String(u.displayName || u.username || "同事") : null;
}

/** 收工回報：問拍了幾支＋提醒上傳毛片（src/lib/shootWrap.ts）。跟拍攝確認同一個整點跑 */
async function runShootWrap(now = new Date()): Promise<number> {
  const mode = resolveNotifyMode("shoot_wrapup", await getNotifyRules(), personalPushEnabled());
  if (mode === "off") return 0;
  const snap = await adminDb.collection("shootBookings").where("scheduledDate", "in", wrapDaysToScan(now)).get();
  let sent = 0;
  for (const d of snap.docs) {
    const b = dropTestWrap({ id: d.id, ...d.data() } as WrapBooking, mode === "live");
    const kind = dueWrap(b, now);
    if (!kind) continue;
    const assets = (await adminDb.collection("assets").where("createdAt", ">=", taipeiAt(b.scheduledDate, "00:00").toISOString()).get()).docs.map((x: any) => x.data());
    const uploaded = uploadedSince(b, assets);
    if (isCounted(b) && uploaded) continue;
    const v = (await adminDb.collection("vendors").doc(String(b.vendorId)).get()).data() || {};
    const { bound, names } = await userTargetsByUids(v.assignedUserIds || []);
    const targets = bound.length ? bound : (await ownerTargets()).map((t) => ({ ...t, label: names.join("、") || "管理者" }));
    const r = await notify("shoot_wrapup", targets,
      [buildWrapMessage({ booking: b, vendorName: v.name || "", kind, uploaded, uploadUrl: "https://julongsocial.vercel.app/?tab=videos", now })],
      `${v.name || ""} ${slotOf(b)} 收工回報${kind === "remind" ? "提醒" : ""}`);
    sent += r.sent;
    if (r.sent) await d.ref.update({ wrapUp: { ...wrapStateFor(b), ...(r.mode === "test" ? { test: true } : {}), [kind === "ask" ? "askedAt" : "remindedAt"]: now.toISOString() } });
  }
  return sent;
}

/** 收工卡片的按鈕：幾支／沒拍成／先取消。「選新的時間」走 handleShootStaffEvent。回 true＝已處理完 */
async function handleShootWrapEvent(event: any): Promise<boolean> {
  if (!adminDb || event?.type !== "postback") return false;
  const pb = parseWrapPostback(event.postback?.data);
  if (!pb) return false;
  const reply = async (m: string | object) => {
    if (!event.replyToken) return;
    try { await sendLineReplyMessage(event.replyToken, typeof m === "string" ? { type: "text", text: m } : m); } catch (e: any) { console.error("shoot wrap reply failed", e?.message); }
  };
  const ref = adminDb.collection("shootBookings").doc(pb.bookingId);
  const snap = await ref.get();
  const b = { id: snap.id, ...snap.data() } as WrapBooking & { changeLog?: any[] };
  if (!snap.exists || (b.status !== "booked" && b.status !== "completed")) { await reply("這場拍攝已取消或已改期"); return true; }
  const v = (await adminDb.collection("vendors").doc(String(b.vendorId)).get()).data() || {};
  const byName = await shootStaffName(event, v);
  if (!byName) { await reply("只有這個客戶的藏鏡人可以回報"); return true; }
  if (slotCode(b) !== pb.slot) { await reply(`這張是舊的通知，拍攝時間已改成 ${shootWhenLabel(b)}`); return true; }
  const now = new Date();
  const at = now.toISOString();
  const test = !!wrapStateFor(b).test;

  if (pb.action === "n") {
    if (test) { await reply(`［測試］按鈕正常，正式時會記錄拍了 ${pb.count} 支。這次沒有真的記。`); return true; }
    // 按錯可以再按一次別的數字，以最後一次為準
    await ref.update({ status: "completed", deliveredCount: pb.count, resolvedAt: at, wrapUp: { ...wrapStateFor(b), countedAt: at, countedByName: byName } });
    await reply(`已記錄 ${v.name || ""} 拍了 ${pb.count} 支，辛苦了！\n毛片還沒傳的話，記得上傳。按錯的話，再點一次正確的數字就好。`);
    return true;
  }
  if (b.status === "completed" && isCounted(b)) { await reply(`這場已回報拍了 ${b.deliveredCount} 支，要更改請到系統的拍攝行事曆`); return true; }
  if (pb.action === "none") { await reply(buildNotShotMessage(b, v.name || "", now)); return true; }
  if (test) { await reply("［測試］按鈕正常，正式時會取消這場拍攝。這次沒有真的取消。"); return true; }
  await ref.update({ status: "cancelled", reason: "other", resolvedAt: at, changeLog: [...(b.changeLog || []), { at, by: byName, note: "LINE 回報沒拍成，先取消" }] });
  await reply("已取消這場拍攝。約好新時間後，請在 TimeTree 新增一筆（改舊的那筆不會進系統）。");
  return true;
}

/** 告訴藏鏡人客戶什麼時候會收到；系統來不及發的要講明，不能讓他以為有人通知了 */
function clientNoticeNote(b: ShootBookingLike, v: any, now: Date): string {
  if (!v.clientLineGroupId) return "這個客戶還沒綁 LINE 群組，需自行告知客戶。";
  const at = nextClientNotice(b, now);
  if (!at) return "⚠ 離開拍太近，系統來不及通知客戶，請自行告知客戶。";
  return `系統會在 ${taipeiDay(at).slice(5).replace("-", "/")} ${taipeiTime(at)} 通知客戶。`;
}

/** 藏鏡人卡片的按鈕：會準時到／改時間／確定改。回 true＝已處理完 */
async function handleShootStaffEvent(event: any): Promise<boolean> {
  if (!adminDb || event?.type !== "postback") return false;
  const pb = parseStaffPostback(event.postback?.data);
  if (!pb) return false;
  const reply = async (m: string | object) => {
    if (!event.replyToken) return;
    try { await sendLineReplyMessage(event.replyToken, typeof m === "string" ? { type: "text", text: m } : m); } catch (e: any) { console.error("shoot staff reply failed", e?.message); }
  };
  const ref = adminDb.collection("shootBookings").doc(pb.bookingId);
  const snap = await ref.get();
  const b = { id: snap.id, ...snap.data() } as ShootBookingLike & { timetreeUuid?: string; timeOverride?: { from: string } | null; changeLog?: any[] };
  const now = new Date();
  // 改時間要多放行一種：收工時按「沒拍成」，那場已經過了（一週內、沒回報過拍完的）
  const canMove = pb.action !== "go" && b.status === "booked" && b.scheduledDate >= taipeiDay(new Date(now.getTime() - 7 * 86400_000));
  if (!snap.exists || !(isShootUpcoming(b, taipeiDay(now)) || canMove)) { await reply("這場拍攝已取消或已結束"); return true; }
  const v = (await adminDb.collection("vendors").doc(String(b.vendorId)).get()).data() || {};

  const byName = await shootStaffName(event, v);
  if (!byName) { await reply("只有這個客戶的藏鏡人可以確認"); return true; }
  if (slotCode(b) !== pb.slot) { await reply(`這張是舊的通知，拍攝時間已改成 ${shootWhenLabel(b)}`); return true; }

  const st = staffStateFor(b);
  const tag = st.test ? "［測試］" : "";
  if (pb.action === "go") {
    if (st.confirmedAt) { await reply(`${tag}${shootWhenLabel(b)} 已由${st.confirmedByName || "同事"}確認過`); return true; }
    await ref.update({ staffConfirm: { ...st, confirmedAt: now.toISOString(), confirmedByName: byName } });
    await reply(`${tag}已確認 ${v.name || ""} ${shootWhenLabel(b)} 會準時到。\n${clientNoticeNote(b, v, now)}`);
    return true;
  }
  const to = pb.action === "set" ? { date: pb.date, time: pb.time } : parsePicked(event.postback?.params?.datetime);
  if (!to || taipeiAt(to.date, to.time) <= now) { await reply("選的時間已經過了，請重新選"); return true; }
  if (to.date === b.scheduledDate && to.time === b.startTime) { await reply("時間跟原本一樣，沒有變更"); return true; }
  if (pb.action === "pick") { await reply(buildMoveConfirmMessage(b, v.name || "", to, now)); return true; }
  const when = shootWhenLabel({ scheduledDate: to.date, startTime: to.time });
  // 從收工卡片來的看收工通知是不是測試，其他看藏鏡人確認是不是測試（兩個開關可能不同時切正式）
  const w = wrapStateFor(b as WrapBooking);
  if (w.askedAt ? w.test : st.test) { await reply(`［測試］按鈕正常，正式時會改成 ${when}。這次沒有真的改。`); return true; }
  const update = moveUpdate(b, to, byName, now);
  await ref.update(update);
  const moved = { ...b, scheduledDate: to.date, startTime: to.time };
  const note = (update.staffConfirm.confirmedAt ? clientNoticeNote(moved, v, now) : "拍攝前一個上班日會再請你確認一次。")
    + (update.timeOverride ? "\nTimeTree 不會自動更新，記得也改一下。" : "");
  await reply(buildMovedMessage(moved, v.name || "", note, now));
  return true;
}

const bookingLive = async (kind: string) => resolveNotifyMode(kind, await getNotifyRules(), personalPushEnabled());

/**
 * 先佔位再發，發失敗就還原：TimeTree 同步（每 5 分鐘）和整點排程會在同一分鐘跑，PM 也可能連按兩下，
 * 沒佔位同一張會發兩次。ready 在交易裡用最新資料再判斷一次，回 null＝別人已經發了。
 */
async function claimBooking(id: string, live: boolean, ready: (b: BookingLike) => boolean, patch: Partial<BookingCheckState>): Promise<{ b: BookingLike; undo: () => Promise<any> } | null> {
  const ref = adminDb.collection("shootBookings").doc(id);
  return adminDb.runTransaction(async (tx: any) => {
    const raw = (await tx.get(ref)).data();
    if (!raw) return null;
    const b = dropTestBooking({ ...raw, id } as BookingLike, live);
    if (!ready(b)) return null;
    const before = bookingStateFor(b);
    const { test: _t, ...clean } = { ...before, ...patch } as any;
    const next = { ...clean, ...((patch.test ?? before.test) ? { test: true } : {}) };
    if (patch.clientSentAt && !patch.clientTest) { delete next.clientTest; next.clientSlot = before.slot; }
    // 客戶剛收到新時間 → 前一天通知記的舊時間作廢，之後又改回去才會再通知
    const stale = next.clientSlot === slotOf(b) && patch.clientSentAt && raw.clientConfirm && raw.clientConfirm.slot !== slotOf(b);
    tx.update(ref, { bookingCheck: next, ...(stale ? { clientConfirm: null } : {}) });
    return { b: { ...b, bookingCheck: next }, undo: () => ref.update({ bookingCheck: raw.bookingCheck || null, ...(stale ? { clientConfirm: raw.clientConfirm } : {}) }) };
  });
}

/** PM 按過了 → 通知客戶。回傳這次有沒有發、是不是測試 */
async function sendBookingToClient(id: string, v: any, now: Date): Promise<"sent" | "test" | "none"> {
  if (!v.clientLineGroupId) return "none";
  const [pmMode, mode] = await Promise.all(["shoot_booking_check", "shoot_booking"].map(bookingLive));
  if (mode === "off") return "none";
  let changed = false; // 要在記錄「客戶收過這個時間」之前判斷
  const c = await claimBooking(id, pmMode === "live", (b) => { changed = clientHasOtherTime(b); return shouldSendBooking(b, now, mode === "live"); },
    { clientSentAt: now.toISOString(), ...(mode === "test" ? { clientTest: true } : {}) });
  if (!c) return "none";
  const r = await notify("shoot_booking", [{ type: "group", id: String(v.clientLineGroupId), label: `客戶群組（${v.name || ""}）` }],
    [...(changed ? [mentionAll("拍攝時間有異動，請留意。")] : []), buildBookingNotice(c.b, v.name || "", changed)], `${v.name || ""} ${slotOf(c.b)} 拍攝預約`);
  if (!r.sent) { await c.undo(); return "none"; }
  return r.mode === "live" ? "sent" : "test";
}

/** 新預約請 PM 核對；PM 晚上按的、或沒發成功的，順便補發給客戶。TimeTree 同步有新增或改動時跑，整點也跑一次 */
async function runShootBooking(now = new Date()): Promise<number> {
  const mode = await bookingLive("shoot_booking_check");
  const clientMode = await bookingLive("shoot_booking");
  if (mode === "off") return 0;
  let sent = 0;
  for (const d of (await adminDb.collection("shootBookings").where("scheduledDate", ">=", taipeiDay(now)).get()).docs) {
    const b = dropTestBooking({ ...d.data(), id: d.id } as BookingLike, mode === "live");
    const ask = shouldAskPm(b, now);
    if (!ask && !shouldSendBooking(b, now, clientMode === "live")) continue;
    const v = (await adminDb.collection("vendors").doc(String(b.vendorId)).get()).data() || {};
    if (!ask) { if ((await sendBookingToClient(d.id, v, now)) !== "none") sent++; continue; }
    const c = await claimBooking(d.id, mode === "live", (x) => shouldAskPm(x, now), { askedAt: now.toISOString(), ...(mode === "test" ? { test: true } : {}) });
    if (!c) continue;
    let { bound, names } = await userTargetsByUids(v.pmUserIds || []);
    if (!bound.length) ({ bound, names } = await userTargetsByUids(v.assignedUserIds || []));
    const targets = bound.length ? bound : (await ownerTargets()).map((t) => ({ ...t, label: names.join("、") || "管理者" }));
    const r = await notify("shoot_booking_check", targets, [buildPmCheckMessage(c.b, v.name || "", !!v.clientLineGroupId)], `${v.name || ""} ${slotOf(c.b)} 請 PM 核對預約`);
    if (!r.sent) await c.undo();
    sent += r.sent;
  }
  return sent;
}

/** PM 按「時間正確，通知客戶」。回 true＝已處理完 */
async function handleBookingEvent(event: any): Promise<boolean> {
  if (!adminDb || event?.type !== "postback") return false;
  const pb = parseBookingPostback(event.postback?.data);
  if (!pb) return false;
  const reply = async (text: string) => {
    if (!event.replyToken) return;
    try { await sendLineReplyMessage(event.replyToken, { type: "text", text }); } catch (e: any) { console.error("booking reply failed", e?.message); }
  };
  const now = new Date();
  const snap = await adminDb.collection("shootBookings").doc(pb.bookingId).get();
  const b = { ...snap.data(), id: snap.id } as BookingLike;
  if (!snap.exists || !isShootUpcoming(b, taipeiDay(now))) { await reply("這場拍攝已取消或已結束"); return true; }
  const v = (await adminDb.collection("vendors").doc(String(b.vendorId)).get()).data() || {};
  const byName = await shootStaffName(event, v);
  if (!byName) { await reply("只有這個客戶的 PM 或藏鏡人可以確認"); return true; }
  if (slotCode(b) !== pb.slot) { await reply(`這張是舊的通知，拍攝時間已改成 ${shootWhenLabel(b)}`); return true; }
  const tag = bookingStateFor(b).test ? "［測試］" : "";
  const when = `${v.name || ""} ${shootWhenLabel(b)}`;
  const c = await claimBooking(b.id, false, (x) => slotCode(x) === pb.slot && !bookingStateFor(x).confirmedAt, { confirmedAt: now.toISOString(), confirmedByName: byName });
  if (!c) { await reply(`${tag}${when} 已經核對過了`); return true; }
  const r = await sendBookingToClient(b.id, v, now);
  const next = nextBookingSend(b, now);
  const note = !v.clientLineGroupId ? "這個客戶還沒綁 LINE 群組，需自行告知客戶。"
    : r === "sent" ? "已通知客戶。"
      : r === "test" ? "客戶通知還在測試，這次只發給管理者，客戶沒有收到。"
        : tag ? "這次是測試，沒有發給客戶。"
          : (await bookingLive("shoot_booking")) === "off" ? "客戶通知目前關閉，需自行告知客戶。"
            : now >= firstDueAt(b) || !next ? "離拍攝很近，會由拍攝前一天的通知告知客戶。"
              : isQuietHour(now) ? `現在是休息時間，系統會在 ${taipeiDay(next).slice(5).replace("-", "/")} 08:00 通知客戶。`
                : "客戶通知沒發成功，系統下個整點會再試一次。";
  await reply(`${tag}已核對 ${when}。\n${note}`);
  return true;
}

/** 整點跑的拍攝通知。兩件分開接錯誤：一件壞了另一件照發 */
async function runShootHourly(): Promise<number> {
  const a = await runShootConfirm().catch((e: any) => { console.error("shoot-confirm failed", e?.message); return 0; });
  const b = await runShootWrap().catch((e: any) => { console.error("shoot-wrap failed", e?.message); return 0; });
  const c = await runShootBooking().catch((e: any) => { console.error("shoot-booking failed", e?.message); return 0; });
  return a + b + c;
}

/** 通知某個 IP 的藏鏡人（沒設定或都沒綁 LINE → 改通知管理者，訊息裡寫明原本該給誰） */
async function notifyShootStaff(vendor: any, body: string, summary: string) {
  const { bound, names } = await userTargetsByUids(vendor.assignedUserIds || []);
  const note = bound.length ? "" : `這個 IP 的藏鏡人${names.length ? `（${names.join("、")}）` : "還沒設定"}，先通知管理者`;
  const targets = bound.length ? bound : (await ownerTargets()).map((t) => ({ ...t, label: names.join("、") || "管理者" }));
  return notify("shoot_feedback", targets, [textToFlex(body, { footnote: note || undefined })], summary);
}

/** LINE 拍攝確認卡片的按鈕。回 true＝已處理完 */
async function handleShootLineEvent(event: any): Promise<boolean> {
  if (!adminDb || event?.type !== "postback") return false;
  const pb = parseShootPostback(event.postback?.data);
  if (!pb) return false;
  const src = event?.source || {};
  const reply = async (text: string) => {
    if (!event.replyToken) return;
    try { await sendLineReplyMessage(event.replyToken, { type: "text", text }); } catch (e: any) { console.error("shoot reply failed", e?.message); }
  };
  const ref = adminDb.collection("shootBookings").doc(pb.bookingId);
  const snap = await ref.get();
  if (!snap.exists) { await reply(shootReplyText("gone")); return true; }
  const b = { id: snap.id, ...snap.data() } as ShootBookingLike;
  if (!(await captionSourceAllowed(src, b.vendorId))) { await reply(shootReplyText("wrong_group")); return true; }
  if (!isShootUpcoming(b, taipeiDay(new Date()))) { await reply(shootReplyText(b.status === "booked" || b.status === "completed" ? "past" : "gone")); return true; }
  if (slotCode(b) !== pb.slot) { await reply(shootReplyText("stale", b)); return true; }
  if (startAt(b).getTime() < Date.now()) { await reply(shootReplyText("past")); return true; }
  // 只有客戶群組裡按的才算業主確認；管理者在私訊按測試卡片不寫入、不通知藏鏡人
  if (src.type !== "group") { await reply(shootReplyText("test", b)); return true; }
  const st = stateFor(b);
  const v = (await adminDb.collection("vendors").doc(String(b.vendorId)).get()).data() || {};
  const byName = await captionActorName(src);
  const now = new Date().toISOString();
  if (st.confirmedAt) { await reply(shootReplyText("already", b)); return true; }
  await ref.update({ clientConfirm: { ...st, confirmedAt: now, confirmedByName: byName } });
  await reply(shootReplyText("ok", b));
  await notifyShootStaff(v, staffShootText("ok", v.name || "", b, byName), `${v.name || ""} 業主確認拍攝 ${slotOf(b)}`);
  return true;
}

/**
 * 內部催片（2026-11-05）：上片前 48、24 小時還沒過業主審 → 通知該 IP 的藏鏡人＋PM。規則在 src/lib/notify/reviewChase.ts。
 * 一天只在平日 09:30／週末 13:00 跑一次（使用者：晚上是同事休息時間），由 Worker 照小抄的 chaseMinutes 帶 chase=1 叫。
 * 省讀取：先只讀 48 小時內的貼文；有候選才去讀素材與 IP。
 */
async function runReviewChase(now = new Date()): Promise<number> {
  // 保險：只在當天的催片時刻前後 10 分鐘內才發（平日 09:30、週末 13:00），深夜誤觸也不會吵到同事
  const at = chaseTimeFor(now);
  const diff = Math.abs((Number(taipeiTime(now).slice(0, 2)) * 60 + Number(taipeiTime(now).slice(3))) - (Number(at.slice(0, 2)) * 60 + Number(at.slice(3))));
  if (diff > 10) return 0;
  const stamp = (d: Date) => `${taipeiDay(d)}T${taipeiTime(d)}`;
  const snap = await adminDb.collection("posts")
    .where("scheduledAt", ">", stamp(now)).where("scheduledAt", "<=", stamp(new Date(now.getTime() + 48 * 3600_000))).get();
  const posts: ChasePost[] = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  // 先不看素材，挑出「這一級還沒催過」的；沒有就直接結束（大部分時候）
  const cands = pickChases(posts, () => null, now);
  if (!cands.length) return 0;
  const candPosts = posts.filter((x) => cands.some((c) => c.postId === x.id));
  // 片在哪：貼文直接掛的（assetId），或「排上片日」指到這篇的（asset.plannedPostId）
  const byPost = new Map<string, any>();
  for (const p of candPosts) {
    const id = directAssetId(p);
    if (id) { const a = (await adminDb.collection("assets").doc(id).get()).data(); if (a) byPost.set(p.id, a); }
  }
  const missing = candPosts.filter((p) => !byPost.has(p.id)).map((p) => p.id);
  for (let i = 0; i < missing.length; i += 30) {
    const s = await adminDb.collection("assets").where("plannedPostId", "in", missing.slice(i, i + 30)).get();
    s.docs.forEach((d: any) => { const a = d.data(); if (!a.voidedAt && !byPost.has(a.plannedPostId)) byPost.set(a.plannedPostId, a); });
  }
  const items = pickChases(candPosts, (p) => byPost.get(p.id) || null, now);
  const byVendor = new Map<string, ChaseItem[]>();
  for (const it of items) byVendor.set(it.vendorId, [...(byVendor.get(it.vendorId) || []), it]);
  let sent = 0;
  for (const [vendorId, list] of byVendor) {
    const v = (await adminDb.collection("vendors").doc(vendorId).get()).data() || {};
    const { bound, names } = await userTargetsByUids([...(v.assignedUserIds || []), ...(v.pmUserIds || [])]);
    // 藏鏡人／PM 都沒綁 LINE（或沒設定）→ 改推管理者，訊息裡寫明原本該給誰
    const targets = bound.length ? bound : await ownerTargets();
    const note = bound.length ? "" : `這個 IP 的藏鏡人／PM ${names.length ? names.join("、") : "還沒設定"}，先通知管理者`;
    const r = await notify("review_chase", bound.length ? bound : targets.map((t) => ({ ...t, label: names.join("、") || "管理者" })),
      [textToFlex(chaseMessage(v.name || "", list), { footnote: note || undefined })], `${v.name || ""} ${list.length} 支還沒審完`);
    if (r.mode !== "off") sent += r.sent;
    if (r.mode !== "off") {
      for (const it of list) {
        await adminDb.collection("posts").doc(it.postId).set({
          reviewChase: { [`h${it.tier}`]: now.toISOString(), forScheduledAt: it.scheduledAt },
        }, { merge: true });
      }
    }
  }
  return sent;
}

/** 發布稽核推給老闆（11-05 使用者決定），開關在通知中心「發布稽核」 */
async function pushPublishAudit(text: string, opts?: FlexOptions): Promise<number> {
  if (process.env.PUBLISH_AUDIT_PUSH === "off") return 0; // 緊急關閉用的環境變數，保留
  // 排成卡片（11-06）；卡片被拒時 notify 會退回純文字（上限 5000 字）
  const r = await notify("publish_audit", await ownerTargets(), [textToFlex(text.slice(0, 4900), opts)], text.split("\n")[0].slice(0, 120));
  return r.sent;
}

function publishAuditDeps(extra: { dryRun?: boolean; now?: Date } = {}) {
  const metaToken = process.env.META_PUBLISH_AUDIT_TOKEN;
  if (!metaToken) throw Object.assign(new Error("META_PUBLISH_AUDIT_TOKEN 沒有設定"), { httpStatus: 500 });
  return {
    db: adminDb, metaToken, push: pushPublishAudit,
    appUrl: PUBLIC_BASE_URL, ...extra,
  };
}

app.get("/api/cron/publish-audit", async (req, res) => {
  // 每分鐘的觸發來自審片搬運那支 Cloudflare Worker（review-media-worker），沿用它本來就有的 REVIEW_MEDIA_SECRET，
  // 不另外發一把新密碼；CRON_SECRET 留給手動或之後改用 Vercel cron。
  const auth = req.headers.authorization || "";
  const ok = [process.env.CRON_SECRET, process.env.REVIEW_MEDIA_SECRET].some((s) => s && auth === `Bearer ${s}`);
  if (!ok) return res.status(401).json({ error: "unauthorized" });
  if (!adminDb) return res.status(500).json({ error: "Firebase Admin not initialized" });
  try {
    // 整點（或催片時刻但不在稽核時間點）：只重算小抄＋跑催片，不跑發布稽核（Worker 帶 mode=refresh）。
    // 小抄只在這裡重算（一小時一次），省資料庫讀取；稽核時間點的呼叫不回傳小抄。
    if (req.query.mode === "refresh") {
      // 催片只在 Worker 帶 chase=1 時跑（平日 09:30／週末 13:00），整點更新小抄不催
      const chased = req.query.chase === "1"
        ? await runReviewChase().catch((e: any) => { console.error("review-chase failed", e?.message); return 0; })
        : 0;
      const shootConfirm = await runShootHourly();
      return res.json({ refreshed: true, chased, shootConfirm, plan: await buildCheckPlan(adminDb) });
    }
    const r = await runPublishAudit(publishAuditDeps());
    const chased = req.query.chase === "1"
      ? await runReviewChase().catch((e: any) => { console.error("review-chase failed", e?.message); return 0; })
      : 0;
    // 整點剛好也是稽核時間點（例如 20:00 有片）：跑完稽核也要順便重算小抄，也順便跑拍攝確認（整點那一輪才跑）
    const plan = req.query.refreshPlan === "1" ? await buildCheckPlan(adminDb) : undefined;
    const shootConfirm = req.query.refreshPlan === "1"
      ? await runShootHourly()
      : 0;
    res.json({ checked: r.checked, changed: r.changed, alerts: r.alerts.length, report: !!r.report, reminder: !!r.reminder, chased, shootConfirm, plan });
  } catch (e: any) {
    console.error("publish-audit failed", e);
    res.status(e?.httpStatus || 500).json({ error: e?.message || "unknown error" });
  }
});

/** 工程師手動跑一次（預設只算不寫、不推）。`now` 可指定時間重播某一刻，例如 "2026-11-03T20:06:00+08:00" */
app.post("/api/admin/publish-audit/run", async (req, res) => {
  try {
    const user = await requireUser(req);
    if (user.role !== "engineer") return res.status(403).json({ error: "只有工程師可以手動執行" });
    const dryRun = req.body?.dryRun !== false;
    const now = req.body?.now ? new Date(req.body.now) : undefined;
    const r = await runPublishAudit(publishAuditDeps({ dryRun, now }));
    res.json(r);
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("publish-audit run failed", e);
    res.status(500).json({ error: e?.message || "unknown error" });
  }
});

// 通知中心：讀規則／改規則（主管、工程師）。改規則走伺服器，不開前端直寫 appConfig。
app.post("/api/admin/notify-rules", async (req, res) => {
  try {
    const user = await requireUser(req);
    if (user.role !== "engineer" && user.role !== "manager") return res.status(403).json({ error: "只有主管可以看" });
    const rules = await getNotifyRules();
    const kinds = [...NOTIFY_KIND_MAP.values()].map((k) => ({ ...k, mode: resolveNotifyMode(k.id, rules, personalPushEnabled()), rule: rules[k.id] || null }));
    // 「給管理者」實際會發給誰：工程師帳號＋LINE 有沒有綁好（使用者 11-05 問「老闆是誰」）
    const engineers = (await adminDb.collection("users").where("role", "==", "engineer").get()).docs.map((d: any) => d.data());
    const managers = await Promise.all(engineers.map(async (u: any) => {
      let bound = false;
      if (u.lineUserId) bound = !!(await adminDb.collection("line_connections").doc(u.lineUserId).get()).data()?.lineUserId;
      return { name: u.displayName || u.username || "（沒有名字）", bound };
    }));
    res.json({ kinds, personalSwitch: personalPushEnabled(), managers });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    res.status(500).json({ error: e?.message || "unknown error" });
  }
});

app.post("/api/admin/notify-rules/set", async (req, res) => {
  try {
    const user = await requireUser(req);
    if (user.role !== "engineer" && user.role !== "manager") return res.status(403).json({ error: "只有主管可以改" });
    const { kind, mode } = req.body || {};
    const def = NOTIFY_KIND_MAP.get(String(kind));
    if (!def) return res.status(400).json({ error: "沒有這種通知" });
    if (!["off", "test", "live"].includes(mode)) return res.status(400).json({ error: "模式不對" });
    // 還在規劃中的通知不能切正式：功能沒做完就發給客戶最危險
    if (def.planned && mode === "live") return res.status(400).json({ error: "這種通知還在規劃中，最多只能開測試" });
    await adminDb.collection("appConfig").doc("notifications").set({
      rules: { [def.id]: { mode, updatedAt: new Date().toISOString(), updatedBy: user.displayName || user.uid } },
    }, { merge: true });
    notifyRulesCache = null;
    res.json({ ok: true, kind: def.id, mode });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    res.status(500).json({ error: e?.message || "unknown error" });
  }
});

/** 廠商設定的「FB 粉專」下拉選單：這把 token 管得到的粉專（不回傳 token） */
app.post("/api/admin/meta-pages", async (req, res) => {
  try {
    const user = await requireUser(req);
    if (user.role !== "engineer" && user.role !== "manager") return res.status(403).json({ error: "只有主管可以設定" });
    const token = process.env.META_PUBLISH_AUDIT_TOKEN;
    if (!token) return res.status(500).json({ error: "META_PUBLISH_AUDIT_TOKEN 沒有設定" });
    const pages = await listMetaPages(token);
    res.json({ pages: pages.map((p) => ({ id: p.id, name: p.name, igUsername: p.igUsername || null })) });
  } catch (e: any) {
    if (e?.httpStatus) return sendAuthError(res, e);
    console.error("meta-pages failed", e);
    res.status(500).json({ error: e?.message || "unknown error" });
  }
});

// Vercel Cron 排程打這支，用 CRON_SECRET 擋住，避免被外部亂打。
app.get("/api/cron/stock-alert-push", async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: "unauthorized" });
  }
  if (!adminDb) return res.status(500).json({ error: "Firebase Admin not initialized" });

  try {
    const message = await buildStockAlertMessage();
    if (!message) return res.json({ pushed: false, reason: "no urgent vendors" });

    const r = await notify("stock_alert", await userTargetsByRoles(["engineer"]), [message], "影片庫存告急");
    res.json({ pushed: r.sent > 0, recipientCount: r.sent, mode: r.mode });
  } catch (e: any) {
    console.error("stock-alert-push failed", e);
    res.status(500).json({ error: e.message || "unknown error" });
  }
});

// 後台「測試推播」按鈕用：只要是engineer本人登入就能手動觸發一次，方便驗證不用等明天9點的排程
app.post("/api/admin/test-stock-alert-push", async (req, res) => {
  const { idToken } = req.body;
  if (!idToken) return res.status(400).json({ error: "Missing idToken" });
  if (!adminAuth || !adminDb) return res.status(500).json({ error: "Firebase Admin not initialized" });

  try {
    const decodedToken = await adminAuth.verifyIdToken(idToken);
    const requesterDoc = await adminDb.collection("users").doc(decodedToken.uid).get();
    const requesterData = requesterDoc.data();
    if (!requesterData || requesterData.role !== "engineer") {
      return res.status(403).json({ error: "Unauthorized: engineer only" });
    }

    const message = await buildStockAlertMessage();
    if (!message) return res.json({ pushed: false, reason: "no urgent vendors" });

    const recipients = await getStockAlertRecipients();
    if (recipients.length === 0) return res.json({ pushed: false, reason: "no recipients bound" });

    await Promise.all(recipients.map((to) => sendLinePushMessage(to, message)));
    res.json({ pushed: true, recipientCount: recipients.length, message });
  } catch (error: any) {
    console.error("test-stock-alert-push failed", error);
    res.status(500).json({ error: error.message || "Unknown error occurred" });
  }
});

// TimeTree → 預約拍攝（2026-10-29）。Cloudflare Worker 每幾分鐘讀一次 TimeTree「聚浪行銷」日曆，
// 送來「拍攝／諮詢／簽約／會議／數據分析」的變動：系統內 IP 的拍攝進 shootBookings（新建／合併／改期／取消的規則在
// src/lib/shootSync.ts），其他進 calendarEvents 給拍攝行事曆看。
// Worker 讀不到 TimeTree 時也走這支送 alert，由這邊推 LINE 給工程師（Worker 手上沒有 LINE 金鑰）。
// NAS 同步程式每輪先拿這份 IP 名單（含 TimeTree 簡稱）判斷「這是不是我們的 IP」：
// 在 ERP 新增 IP 或填簡稱，下一輪（5 分鐘內）就認得，不用改 NAS 上的程式。
app.get("/api/shoot-sync/vendors", async (req, res) => {
  const secret = process.env.SHOOT_SYNC_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "unauthorized" });
  if (!adminDb) return res.status(500).json({ error: "Firebase Admin not initialized" });
  try {
    const vendors = (await adminDb.collection("vendors").get()).docs
      .map((d: any) => d.data())
      .filter((v: any) => v.name)
      .map((v: any) => ({ name: String(v.name), aliases: Array.isArray(v.timetreeAliases) ? v.timetreeAliases.map(String).filter(Boolean) : [] }));
    res.json({ vendors });
  } catch (e: any) {
    console.error("shoot-sync vendors failed", e);
    res.status(500).json({ error: e?.message || "unknown error" });
  }
});

app.post("/api/shoot-sync", async (req, res) => {
  const secret = process.env.SHOOT_SYNC_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "unauthorized" });
  if (!adminDb) return res.status(500).json({ error: "Firebase Admin not initialized" });

  try {
    if (req.body?.alert) {
      const r = await notify("shoot_sync_alert", await userTargetsByRoles(["engineer"]),
        [{ type: "text", text: `⚠ TimeTree 同步：${String(req.body.alert).slice(0, 500)}` }], String(req.body.alert).slice(0, 120));
      return res.json({ alerted: r.sent, mode: r.mode });
    }

    const changes: TimetreeShootChange[] = Array.isArray(req.body?.changes) ? req.body.changes : [];
    const vendorIdByName = new Map<string, string>(
      (await adminDb.collection("vendors").get()).docs.map((d: any) => [String(d.data().name || ""), d.id])
    );
    const bookings: any[] = (await adminDb.collection("shootBookings").get()).docs.map((d: any) => ({ id: d.id, ...d.data() }));
    const now = new Date();
    const today = new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
    const results: any[] = [];

    // 行事曆用的其他行程一次可能好幾百筆（第一次匯入），用 batch 寫，一批最多 500
    let batch = adminDb.batch();
    let batchOps = 0;
    const queue = async (fn: (b: any) => void) => {
      fn(batch);
      if (++batchOps >= 450) { await batch.commit(); batch = adminDb.batch(); batchOps = 0; }
    };
    const calendarIds = new Set<string>(
      (await adminDb.collection("calendarEvents").select().get()).docs.map((d: any) => d.id)
    );

    for (const change of changes) {
      if (!change?.uuid || (change.action !== "upsert" && change.action !== "delete")) {
        results.push({ uuid: change?.uuid, op: "none", reason: "格式不對" });
        continue;
      }
      const toBooking = change.action === "upsert" && isBookingChange(change);
      // 行事曆那份：不是預約的照寫，其他（刪除、或改成系統內拍攝）就把舊的拿掉
      const ev = toCalendarEvent(change);
      if (ev) { await queue((b) => b.set(adminDb.collection("calendarEvents").doc(change.uuid), ev)); calendarIds.add(change.uuid); }
      else if (calendarIds.has(change.uuid)) { await queue((b) => b.delete(adminDb.collection("calendarEvents").doc(change.uuid))); calendarIds.delete(change.uuid); }

      // 預約那份：不再是系統內拍攝（刪除、或標題改掉了）就當成 TimeTree 刪除
      const bookingChange: TimetreeShootChange = toBooking ? change : { uuid: change.uuid, action: "delete" };
      const vendorId = toBooking && change.vendorName ? vendorIdByName.get(change.vendorName) || null : null;
      const plan = planShootSync(bookingChange, vendorId, bookings, today, now.toISOString());
      if (plan.op === "create") {
        const ref = await adminDb.collection("shootBookings").add(plan.data);
        bookings.push({ id: ref.id, ...plan.data });
        results.push({ uuid: change.uuid, op: "create", id: ref.id });
      } else if (plan.op === "update") {
        await adminDb.collection("shootBookings").doc(plan.id).update(plan.data);
        Object.assign(bookings.find((b) => b.id === plan.id), plan.data);
        results.push({ uuid: change.uuid, op: "update", id: plan.id });
      } else {
        results.push({ uuid: change.uuid, op: ev ? "calendar" : "none", reason: plan.reason });
      }
    }
    if (batchOps) await batch.commit();
    // 有新的或改過的預約 → 請 PM 核對。發失敗不影響同步，整點會再試
    if (results.some((r) => r.op === "create" || r.op === "update")) await runShootBooking().catch((e: any) => console.error("shoot-booking failed", e?.message));
    res.json({ results });
  } catch (e: any) {
    console.error("shoot-sync failed", e);
    res.status(500).json({ error: e?.message || "unknown error" });
  }
});

// Vite middleware for development
async function setupServer() {
  console.log("Starting setupServer...");
  initializeFirebaseAdmin();

  if (process.env.NODE_ENV !== "production") {
    console.log("Setting up Vite middleware...");
    try {
      // vite/rollup只有本機開發要用，動態import讓production bundle完全不碰它們，
      // 順便閃過rollup平台原生二進位optional dependency在Vercel Linux runtime常見的npm bug
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      viteDev = vite; // 客戶端入口 /c/<代碼> 要靠它轉 client.html
      app.use(vite.middlewares);
      console.log("Vite middleware attached.");
    } catch (err) {
      console.error("Error setting up Vite middleware:", err);
    }
  } else {
    console.log("Serving static files from dist...");
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }
}

setupServer().catch(err => {
  console.error("Failed to setup server middleware:", err);
});

// Global Error Handler
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error("Global error handler:", err);
  res.status(500).json({ error: err.message || "Internal Server Error" });
});

export default app;
