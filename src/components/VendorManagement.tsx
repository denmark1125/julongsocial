import React, { useState, useEffect } from 'react';
import EditorRosterModal from './EditorRosterModal';
import { format } from 'date-fns';
import {
  collection,
  query,
  onSnapshot,
  addDoc,
  updateDoc,
  deleteDoc,
  doc,
  writeBatch,
  serverTimestamp,
  orderBy
} from 'firebase/firestore';
import { db, auth } from '../firebase';
import { Vendor, SocialAccount, OperationType, Editor, PauseRecord, UserProfile, VendorTargetChange, VendorSecrets, socialAccountKey, platformOptionsFor, platformsFromHabits } from '../types';
import { openFolderPicker, getPickerApiKey, isPickerConfigured } from '../lib/drivePicker';
import { Plus, Trash2, Edit2, ExternalLink, Shield, X, Eye, EyeOff, Users, ChevronDown, ChevronUp, Settings2, Snowflake, RotateCcw, PowerOff, Link2 } from 'lucide-react';
import { copyCaptionPageLink } from '../lib/captionReviewClient';
import toast from 'react-hot-toast';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { getContractTargets, getEffectiveVendorStatus } from '../lib/vendorStatus';
import { assignableEditors, vendorEditorIds } from '../lib/editorRoster';

function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

type StatusTab = 'active' | 'paused' | 'ended';

/** 用 Picker 指定的四種雲端資料夾。後端 set-vendor-folder 的 field 值與這裡一一對應 */
type FolderField = 'raw' | 'broll' | 'finished' | 'client';
const FOLDER_FIELD_KEYS = {
  raw: ['rawFootageFolderId', 'rawFootageFolderName'],
  broll: ['brollFolderId', 'brollFolderName'],
  finished: ['finishedFolderId', 'finishedFolderName'],
  client: ['clientFolderId', 'clientFolderName'],
} as const;
const FOLDER_FIELD_LABEL: Record<FolderField, string> = {
  raw: '毛片資料夾',
  broll: '共用 B-roll 資料夾',
  finished: '成片資料夾',
  client: '客戶端資料夾',
};

// 第一次變更合約片數時，會自動把「原本的數字」補成一筆基準紀錄墊在最前面，這樣歷史月份才有東西可以對照。
// 廠商沒填合作起始月(自然風就是空的)時用這個哨兵月份，語意等同 pauseHistory 的 '9999-12-31'。
const BASELINE_FROM_MONTH = '1970-01';

/**
 * 廠商表單的空白初始值。
 *
 * ⚠️ 抽出來是因為原本有**三處各自寫一份**（初始、存檔後重設、按「建立廠商資料」重設），
 *    而且欄位不一致 —— 有一份少了 editorId、另一份少了四個 Drive 欄位。
 *    新增欄位時只改一處，否則會在某些路徑靜靜遺失。
 */
function emptyVendorForm() {
  return {
    name: '',
    // TimeTree 標題裡同事對這個 IP 的叫法，逗號分開；拍攝同步（NAS）靠它認出是哪個 IP
    timetreeAliasesText: '',
    socialAccounts: [{ platform: 'IG', username: '', password: '' }],
    postingHabits: [] as any[],
    cooperationItems: [] as string[],
    // 預設短影音 8、圖文 0：這是短影音公司，圖文才是少數。
    // 以前反過來，導致只勾短影音的客戶也被塞進 8 支圖文目標（極酵文創就是這樣建出來的）。
    monthlyTargetPosts: 0,
    monthlyTargetVideos: 8,
    targetHistory: [] as VendorTargetChange[],
    cooperationStartMonth: '',
    weeklyPattern: null as number[] | null,
    excludeFromStats: false,
    pauseHistory: [] as PauseRecord[],
    assignedUserIds: [] as string[],
    pmUserIds: [] as string[],
    editorId: '',
    editorName: '',
    // 這家所有負責的剪輯師（含預設那位）。見 types.ts Vendor.editorIds
    editorIds: [] as string[],
    selfPublishing: false,
    defaultPlatforms: { video: [] as string[], post: [] as string[] },
    // 這個 IP 的毛片放在雲端哪裡。⚠️ 只能用 Google Picker 指，不能手打路徑或貼網址：
    // 授權範圍是 drive.file，看不到「不是這個 app 建立的」資料夾，貼進來也讀不到（404）。
    rawFootageFolderId: '',
    rawFootageFolderName: '',
    // 跨場次共用的 B-roll 素材庫（佐禾的「01-Broll下層素材庫」就是這種）
    brollFolderId: '',
    brollFolderName: '',
    // 剪輯師系統內上傳成片的落點、業主通過後自動複製過去的客戶資料夾（同樣只能用 Picker 指）
    finishedFolderId: '',
    finishedFolderName: '',
    clientFolderId: '',
    clientFolderName: '',
    // 發布稽核（2026-11-05）：準時 IP＋粉專對應，見 src/lib/publishAudit.ts
    strictTiming: false,
    metaFbPageId: '',
    metaIgPageId: '',
    coverMode: 'first_frame' as 'first_frame' | 'custom',
    tiktokBsId: '',
    tiktokHandle: '',
    auditSkipPlatforms: [] as string[],
    captionReviewOpen: false,
  };
}

export default function VendorManagement() {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [editors, setEditors] = useState<Editor[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isEditorModalOpen, setIsEditorModalOpen] = useState(false);
  const [editingVendor, setEditingVendor] = useState<Vendor | null>(null);
  const [visiblePasswords, setVisiblePasswords] = useState<Record<string, boolean>>({});
  const [vendorSecrets, setVendorSecrets] = useState<Record<string, Record<string, string>>>({});
  const [visibleFormPasswords, setVisibleFormPasswords] = useState<Record<number, boolean>>({});
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [statusTab, setStatusTab] = useState<StatusTab>('active');
  const [pauseModalVendor, setPauseModalVendor] = useState<Vendor | null>(null);
  const [pauseFromInput, setPauseFromInput] = useState('');
  const [pauseUntilInput, setPauseUntilInput] = useState('');
  const [endModalVendor, setEndModalVendor] = useState<Vendor | null>(null);
  const [endedAtInput, setEndedAtInput] = useState('');
  const [customPlatformInput, setCustomPlatformInput] = useState<{ video: string; post: string }>({ video: '', post: '' });
  const [targetChangeMonth, setTargetChangeMonth] = useState('');
  const [targetChangeReason, setTargetChangeReason] = useState('');
  const currentMonth = format(new Date(), 'yyyy-MM');
  const [formData, setFormData] = useState(emptyVendorForm());
  // 指定資料夾只開給 engineer/manager（後端也會再擋一次）
  const [myRole, setMyRole] = useState<string>('');
  const [pickingFolder, setPickingFolder] = useState<FolderField | null>(null);
  // 新增廠商時預設只顯示必要欄位，其餘收進「其他設定」。編輯既有廠商時一律全開。
  const [showAllFields, setShowAllFields] = useState(false);
  const isManagerRole = myRole === 'engineer' || myRole === 'manager';
  /** 新增時只有必要欄位；編輯時或按了「其他設定」才全部顯示 */
  const showField = Boolean(editingVendor) || showAllFields;
  // 發布稽核的粉專下拉：表單打開才去問（只有主管看得到這區）
  const [metaPages, setMetaPages] = useState<{ id: string; name: string; igUsername: string | null }[] | null>(null);
  const [metaPagesError, setMetaPagesError] = useState('');
  useEffect(() => {
    if (!isModalOpen || !isManagerRole || metaPages) return;
    (async () => {
      try {
        const idToken = await auth.currentUser?.getIdToken();
        const r = await fetch('/api/admin/meta-pages', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d?.error || `伺服器回 ${r.status}`);
        setMetaPages(d.pages || []);
      } catch (e: any) {
        setMetaPagesError(e?.message || '讀不到粉專清單');
      }
    })();
  }, [isModalOpen, isManagerRole, metaPages]);

  /**
   * 指定這個 IP 的毛片資料夾。
   *
   * ⚠️ 只能用 Google Picker 挑，**不能讓人打路徑或貼網址**：授權範圍是 drive.file，
   *    看不到「不是這個 app 建立的」資料夾，貼進來的 id 一律 404。
   * ⚠️ 要挑**毛片實際放的那一層**（剪輯／剪輯_謝／2 剪輯／毛片區），不要挑 IP 的最上層。
   *    挑上層的話系統看不到裡面既有的「剪輯」，會再建一個同名的出來，變成兩個剪輯資料夾。
   * 廠商還在建檔中（還沒有 id）時，後端只驗證不寫入，值跟著廠商資料一起存。
   */
  const handlePickRawFolder = async (field: FolderField = 'raw') => {
    setPickingFolder(field);
    try {
      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) throw new Error('認證已過期，請重新登入');
      const call = async (path: string, body: any) => {
        const r = await fetch(path, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken, ...body }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d?.message || d?.error || `伺服器回 ${r.status}`);
        return d;
      };
      const cred = await call('/api/drive/picker-auth', {});
      const picked = await openFolderPicker({
        accessToken: cred.accessToken,
        apiKey: getPickerApiKey(),
        appId: cred.appId,
        title: `選擇「${formData.name || '這個 IP'}」的${FOLDER_FIELD_LABEL[field]}`,
      });
      if (!picked) return;
      // 2026-10-15 自然風實際踩過：要挑「0成片」卻選到上一層的毛片夾「剪輯_謝」。
      // Picker 裡單擊是選取、雙擊才是進入，停在上一層按「選取」就會這樣。成片跟毛片混在一起一定是挑錯。
      if (field === 'finished' && picked.id === formData.rawFootageFolderId) {
        toast.error(`「${picked.name}」是毛片資料夾。請在視窗裡連點兩下進到裡面，選放成片的那個資料夾。`);
        return;
      }
      // 有 id 就順便寫回（編輯既有廠商）；沒有就只驗證，等按儲存時一起寫
      const saved = await call('/api/drive/set-vendor-folder', {
        vendorId: editingVendor?.id, folderId: picked.id, field,
      });
      const [idKey, nameKey] = FOLDER_FIELD_KEYS[field];
      setFormData(prev => ({ ...prev, [idKey]: saved.folderId, [nameKey]: saved.folderName }));
      toast.success(saved.saved ? `已指定：${saved.folderName}` : `已選擇：${saved.folderName}（按儲存後生效）`);
    } catch (e: any) {
      toast.error(e?.message || '指定資料夾失敗');
    } finally {
      setPickingFolder(null);
    }
  };

  useEffect(() => {
    const uid = auth.currentUser?.uid;
    if (!uid) return;
    return onSnapshot(doc(db, 'users', uid), snap => {
      if (snap.exists()) setMyRole((snap.data() as UserProfile).role || '');
    });
  }, []);

  useEffect(() => {
    const uq = query(collection(db, 'users'));
    const uUnsub = onSnapshot(uq, (snapshot) => {
      setUsers(snapshot.docs.map(d => d.data() as UserProfile));
    });
    return () => uUnsub();
  }, []);

  useEffect(() => {
    const q = query(collection(db, 'vendors'));
    const unsubscribe = onSnapshot(q, (snapshot) => {
      const vendorList = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Vendor));
      setVendors(vendorList);
    }, (error) => {
      console.error('Firestore Error:', error);
      toast.error('讀取廠商資料失敗');
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    const q = query(collection(db, 'editors'), orderBy('name'));
    const unsubscribe = onSnapshot(q, (snapshot) => {
      setEditors(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Editor)));
    }, (error) => {
      console.error('Firestore Error:', error);
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    const unsubscribe = onSnapshot(collection(db, 'vendorSecrets'), snapshot => {
      const map: Record<string, Record<string, string>> = {};
      snapshot.docs.forEach(d => { map[d.id] = (d.data() as VendorSecrets).passwords || {}; });
      setVendorSecrets(map);
    }, error => console.error('Firestore Error (vendorSecrets):', error));
    return () => unsubscribe();
  }, []);

  const resolvePassword = (vendorId: string | undefined, acc: SocialAccount): string => {
    if (vendorId) {
      const value = vendorSecrets[vendorId]?.[socialAccountKey(acc)];
      if (typeof value === 'string') return value;
    }
    return acc.password || '';
  };



  const handleAddAccount = () => {
    setFormData({
      ...formData,
      socialAccounts: [...formData.socialAccounts, { platform: 'IG', username: '', password: '' }]
    });
  };

  const handleRemoveAccount = (index: number) => {
    const newAccounts = formData.socialAccounts.filter((_, i) => i !== index);
    setFormData({ ...formData, socialAccounts: newAccounts });
  };

  const handleAccountChange = (index: number, field: keyof SocialAccount, value: string) => {
    const newAccounts = [...formData.socialAccounts];
    newAccounts[index] = { ...newAccounts[index], [field]: value };
    setFormData({ ...formData, socialAccounts: newAccounts });
  };

  const handleAddHabit = () => {
    setFormData({
      ...formData,
      postingHabits: [...(formData.postingHabits || []), { daysOfWeek: [1, 3], time: '20:00', contentTypes: ['video'], platforms: ['IG', 'TikTok'] }]
    });
  };

  const handleRemoveHabit = (index: number) => {
    const newHabits = formData.postingHabits.filter((_, i) => i !== index);
    setFormData({ ...formData, postingHabits: newHabits });
  };

  const handleHabitChange = (index: number, field: string, value: any) => {
    const newHabits = [...formData.postingHabits];
    newHabits[index] = { ...newHabits[index], [field]: value };
    setFormData({ ...formData, postingHabits: newHabits });
  };

  const toggleDay = (habitIndex: number, day: number) => {
    const habit = formData.postingHabits[habitIndex];
    const newDays = habit.daysOfWeek.includes(day)
      ? habit.daysOfWeek.filter((d: number) => d !== day)
      : [...habit.daysOfWeek, day].sort();
    handleHabitChange(habitIndex, 'daysOfWeek', newDays);
  };

  const toggleContentType = (habitIndex: number, type: string) => {
    const habit = formData.postingHabits[habitIndex];
    const newTypes = habit.contentTypes.includes(type)
      ? habit.contentTypes.filter((t: string) => t !== type)
      : [...habit.contentTypes, type];
    handleHabitChange(habitIndex, 'contentTypes', newTypes);
  };

  const togglePlatform = (habitIndex: number, platform: string) => {
    const habit = formData.postingHabits[habitIndex];
    const newPlatforms = habit.platforms.includes(platform)
      ? habit.platforms.filter((p: string) => p !== platform)
      : [...habit.platforms, platform];
    handleHabitChange(habitIndex, 'platforms', newPlatforms);
  };

  // 剪輯師登入帳號看得到哪些 IP 不手動維護，唯一入口是這裡的「負責剪輯師」。
  // 存完廠商請後端照全部廠商重算（users 只有主管能寫，前端自己寫的話一般同事改了不會生效）。
  const syncEditorVendorAccess = async () => {
    try {
      const idToken = await auth.currentUser?.getIdToken();
      const res = await fetch('/api/editors/sync-access', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }),
      });
      if (!res.ok) throw new Error(String(res.status));
    } catch (error) {
      console.error('Sync editor vendor access failed:', error);
      toast.error('剪輯師帳號的 IP 範圍沒同步成功，請再存一次');
    }
  };

  /** 這一排是廠商卡上明確存過的，還是剛才從發布習慣帶進來的（只影響提示文字） */
  const formDataHasExplicit = (kind: 'video' | 'post') =>
    Boolean(editingVendor?.defaultPlatforms?.[kind]?.length);

  const toggleDefaultPlatform = (kind: 'video' | 'post', platform: string) => {
    const current = formData.defaultPlatforms?.[kind] || [];
    const next = current.includes(platform)
      ? current.filter(p => p !== platform)
      : [...current, platform];
    setFormData({
      ...formData,
      defaultPlatforms: { ...formData.defaultPlatforms, [kind]: next },
    });
  };

  const addCustomPlatform = (kind: 'video' | 'post') => {
    const name = (customPlatformInput[kind] || '').trim();
    if (!name) return;
    const current = formData.defaultPlatforms?.[kind] || [];
    // 大小寫不同但其實是同一個平台（youtube / YouTube）會變成兩顆各自獨立的按鈕，先擋掉
    if (current.some(p => p.toLowerCase() === name.toLowerCase())) {
      toast.error(`「${name}」已經在清單裡了`);
      return;
    }
    setFormData({
      ...formData,
      defaultPlatforms: { ...formData.defaultPlatforms, [kind]: [...current, name] },
    });
    setCustomPlatformInput({ ...customPlatformInput, [kind]: '' });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!auth.currentUser) return;

    try {
      // 冷凍紀錄可能在這個表單裡被直接改過（例如刪掉誤加的一筆），
      // 所以即時的 status/pausedUntil 要跟著重新推算，不然刪除紀錄後畫面還是卡在冷凍中
      const statusFields: Partial<Vendor> = {};
      if (editingVendor && editingVendor.status !== 'ended') {
        const today = format(new Date(), 'yyyy-MM-dd');
        const openRecord = formData.pauseHistory.find(r => r.from <= today && (!r.until || r.until > today));
        statusFields.status = openRecord ? 'paused' : 'active';
        statusFields.pausedUntil = openRecord?.until || '';
      }

      // 合約片數被改動時，一定要留下逐月變更紀錄，不能只覆蓋單一欄位——
      // 月目標是「從錨點月即時重算到今天」的，直接改會把歷史每個月的目標與欠片一起改寫
      let targetHistory: VendorTargetChange[] = [...formData.targetHistory];
      const prevVideos = editingVendor?.monthlyTargetVideos || 0;
      const prevPosts = editingVendor?.monthlyTargetPosts || 0;
      const targetsChanged = Boolean(editingVendor) &&
        (formData.monthlyTargetVideos !== prevVideos || formData.monthlyTargetPosts !== prevPosts);

      if (targetsChanged) {
        // ⚠️ 改支數**永遠不擋存檔**。以前這裡沒填生效月份就 return，等於為了修正一個
        //    建檔時的預設值（沒人要的圖文 8 支）被擋在外面，而那家根本還沒有任何歷史要保護。
        //    沒填就當成「從這個月起生效」：更早的月份仍然沿用舊數字，歷史欠片一樣不會被改寫。
        const effectiveFrom = targetChangeMonth || format(new Date(), 'yyyy-MM');
        if (targetHistory.length === 0) {
          // 沒有任何紀錄時先把「原本的數字」補成基準，否則變更月之前的月份會找不到對照而拿到新數字
          targetHistory.push({
            fromMonth: editingVendor!.cooperationStartMonth || BASELINE_FROM_MONTH,
            videos: prevVideos,
            posts: prevPosts,
            reason: '原始合約（系統自動記錄）',
            createdAt: new Date().toISOString()
          });
        }
        targetHistory = [
          ...targetHistory.filter(r => r.fromMonth !== effectiveFrom),
          {
            fromMonth: effectiveFrom,
            videos: formData.monthlyTargetVideos,
            posts: formData.monthlyTargetPosts,
            createdAt: new Date().toISOString(),
            // reason 空白就整個 key 不要放：Firestore SDK 對 undefined 是丟例外不是忽略，
            // 會讓整筆廠商設定存不進去（pauseHistory 踩過同一個雷）
            ...(targetChangeReason.trim() ? { reason: targetChangeReason.trim() } : {})
          }
        ].sort((a, b) => a.fromMonth.localeCompare(b.fromMonth));
      }

      // 單一欄位維持「現行合約」語意＝最新一筆變更的數字，給沒有 targetHistory 的舊資料與外部腳本 fallback
      const latestTargets = targetHistory.length > 0 ? targetHistory[targetHistory.length - 1] : null;

      const accountsForVendor: SocialAccount[] = formData.socialAccounts.map(({ platform, username }) => ({ platform, username }));
      const passwordMap: Record<string, string> = {};
      formData.socialAccounts.forEach(acc => {
        if (acc.password) passwordMap[socialAccountKey(acc)] = acc.password;
      });

      const { timetreeAliasesText, ...formFields } = formData;
      const data = {
        ...formFields,
        // 預設那位一定在名單裡、不重複
        editorIds: vendorEditorIds(formData),
        timetreeAliases: [...new Set((timetreeAliasesText || "").split(/[,，、\s]+/).map(a => a.trim()).filter(a => a && a !== formData.name))],
        socialAccounts: accountsForVendor,
        targetHistory,
        ...(latestTargets ? { monthlyTargetVideos: latestTargets.videos, monthlyTargetPosts: latestTargets.posts } : {}),
        ...statusFields,
        // 編輯時不可覆寫這兩個欄位——以前每存一次檔，建檔日期就被洗成當下時間，
        // 「這家什麼時候開始合作」的線索等於每次編輯都消失一次。
        ...(editingVendor
          ? {}
          : {
              createdBy: auth.currentUser.uid,
              createdAt: new Date().toISOString(),
              // 非管理者建立的一律待核准，核准前不進任何目標/欠片/庫存計算。
              // ⚠️ 規則層也擋著同一件事（firestore.rules 的 vendors create），
              //    這裡只是讓畫面行為一致，不是唯一防線。
              pendingApproval: !isManagerRole,
            }),
      };

      let savedVendorId = editingVendor?.id;

      const vendorRef = editingVendor ? doc(db, 'vendors', editingVendor.id!) : doc(collection(db, 'vendors'));
      savedVendorId = vendorRef.id;
      const batch = writeBatch(db);
      editingVendor ? batch.update(vendorRef, data) : batch.set(vendorRef, data);
      // ⚠️ 沒有任何密碼就不要碰 vendorSecrets。這個 batch 是原子的，多寫一張表就多一道
      //    可能被規則擋下的關卡，而簡版新增表單根本不含社群帳號。
      //    有填過密碼的才寫（含「本來有、這次清空」的情況：editingVendor 一律重寫整份）。
      if (Object.keys(passwordMap).length > 0 || editingVendor) {
        batch.set(doc(db, 'vendorSecrets', savedVendorId), {
          passwords: passwordMap,
          updatedAt: new Date().toISOString(),
          updatedBy: auth.currentUser.uid,
        });
      }
      await batch.commit();
      toast.success(editingVendor ? '廠商資料已更新' : '廠商資料已建立');

      const editorsChanged = [...vendorEditorIds(editingVendor || undefined)].sort().join(',')
        !== [...vendorEditorIds(data as Vendor)].sort().join(',');
      if (editorsChanged) await syncEditorVendorAccess();


      setIsModalOpen(false);
      setEditingVendor(null);
      setTargetChangeMonth('');
      setTargetChangeReason('');
      setFormData(emptyVendorForm());
      setShowAllFields(false);
    } catch (error) {
      // ⚠️ 原本只 toast「儲存失敗」，把真正的原因吞掉。開放同事建廠商之後，
      //    被規則擋下是最可能的失敗，看不到原因等於沒辦法自己解決。
      console.error('儲存廠商失敗', error);
      toast.error(`儲存失敗：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const openEndModal = (vendor: Vendor) => {
    setEndModalVendor(vendor);
    setEndedAtInput(vendor.endedAt || format(new Date(), 'yyyy-MM-dd'));
  };

  const handleConfirmEnd = async () => {
    if (!endModalVendor?.id) return;
    if (!endedAtInput) {
      toast.error('請輸入終止合作日期');
      return;
    }
    try {
      await updateDoc(doc(db, 'vendors', endModalVendor.id), { status: 'ended', endedAt: endedAtInput });
      toast.success('已終止合作');
      setEndModalVendor(null);
      setEndedAtInput('');
    } catch (error) {
      toast.error('操作失敗');
    }
  };

  const handleResume = async (id: string) => {
    try {
      const vendor = vendors.find(v => v.id === id);
      const today = format(new Date(), 'yyyy-MM-dd');
      const history = vendor?.pauseHistory || [];
      // 如果最後一筆冷凍紀錄還沒填恢復日，順手補上今天，讓歷史紀錄保持完整
      const closedHistory = history.length > 0 && !history[history.length - 1].until
        ? history.map((rec, i) => i === history.length - 1 ? { ...rec, until: today } : rec)
        : history;
      // endedAt 一併清掉，否則從「已終止」恢復後，終止月(含)之後仍會被當成不追蹤
      await updateDoc(doc(db, 'vendors', id), { status: 'active', pausedUntil: '', endedAt: '', pauseHistory: closedHistory });
      toast.success('已恢復合作');
    } catch (error) {
      toast.error('操作失敗');
    }
  };

  /**
   * 核准一家同事建立的廠商：拿掉待核准旗標，它才開始進目標/欠片/庫存計算。
   * ⚠️ 規則層只允許管理者做這件事（firestore.rules 的 selfApproves），
   *    這裡的按鈕顯示條件只是讓畫面一致，不是唯一防線。
   */
  const approveVendor = async (vendor: Vendor) => {
    if (!vendor.id) return;
    if (!window.confirm(
      `核准「${vendor.name}」？\n\n核准後這家就會開始計入目標、欠片與庫存警示。` +
      `\n請先確認每月支數（目前 ${vendor.monthlyTargetVideos ?? 0} 支）與第一支上片時間是對的。`
    )) return;
    try {
      await updateDoc(doc(db, 'vendors', vendor.id), { pendingApproval: false });
      toast.success(`「${vendor.name}」已核准，開始計入統計`);
    } catch (error) {
      console.error('核准廠商失敗', error);
      toast.error(`核准失敗：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const openPauseModal = (vendor: Vendor) => {
    setPauseModalVendor(vendor);
    const history = vendor.pauseHistory || [];
    // 目前正在冷凍中的話，一律把最後一筆紀錄當成「這次冷凍」來預填修正，
    // 不能只看 until 是否留空——已經填了預計恢復日、但還沒真的恢復，也算目前這筆
    const currentRecord = vendor.status === 'paused' && history.length > 0 ? history[history.length - 1] : null;
    setPauseFromInput(currentRecord?.from || format(new Date(), 'yyyy-MM-dd'));
    setPauseUntilInput(vendor.pausedUntil || currentRecord?.until || '');
  };

  const handleConfirmPause = async () => {
    if (!pauseModalVendor?.id) return;
    if (!pauseFromInput) {
      toast.error('請輸入冷凍起始日期');
      return;
    }
    try {
      const history = pauseModalVendor.pauseHistory || [];
      const wasAlreadyPaused = pauseModalVendor.status === 'paused';
      // ⚠️ 沒填解除日期時「整個 until 這個 key 都不能放」，不能寫 until: undefined。
      // Firestore SDK 對 undefined 是丟例外不是忽略，整筆 updateDoc 會被拒收 ——
      // 症狀就是「設了冷凍起始日、沒選解除日期，按下去說操作失敗」。
      // 同一個雷在下面的廠商編輯表單（新增冷凍期那顆按鈕）早就處理過，這條路徑漏掉了。
      const newRecord: PauseRecord = pauseUntilInput
        ? { from: pauseFromInput, until: pauseUntilInput }
        : { from: pauseFromInput };
      // 如果本來就是冷凍中，這次視為修正同一段紀錄的日期；否則是開一段新的冷凍期（支援多次冷凍）
      const newHistory = wasAlreadyPaused && history.length > 0
        ? history.map((rec, i) => i === history.length - 1 ? newRecord : rec)
        : [...history, newRecord];

      await updateDoc(doc(db, 'vendors', pauseModalVendor.id), {
        status: 'paused',
        pausedUntil: pauseUntilInput || '',
        pauseHistory: newHistory
      });
      toast.success('已設為冷凍中');
      setPauseModalVendor(null);
      setPauseFromInput('');
      setPauseUntilInput('');
    } catch (error) {
      // 把真正的原因印出來。原本只有「操作失敗」三個字，出事時完全查不到方向
      console.error('設定冷凍失敗:', error);
      toast.error(`設定冷凍失敗：${error instanceof Error ? error.message : '未知錯誤'}`);
    }
  };

  const handleHardDelete = async (id: string) => {
    if (window.confirm('此操作將永久刪除該廠商資料，無法復原，確定要繼續嗎？')) {
      try {
        await deleteDoc(doc(db, 'vendors', id));
        toast.success('已永久刪除');
      } catch (error) {
        toast.error('刪除失敗');
      }
    }
  };

  const weekDays = ['日', '一', '二', '三', '四', '五', '六'];

  const statusTabs: { id: StatusTab; label: string }[] = [
    { id: 'active', label: '進行中' },
    { id: 'paused', label: '冷凍中' },
    { id: 'ended', label: '已終止' }
  ];
  const displayedVendors = vendors.filter(v => getEffectiveVendorStatus(v) === statusTab);

  // 表單裡的片數跟存檔前的值不一樣＝這次要記一筆合約變更，生效月份才變成必填
  const targetsChangedInForm = Boolean(editingVendor) && (
    formData.monthlyTargetVideos !== (editingVendor?.monthlyTargetVideos || 0) ||
    formData.monthlyTargetPosts !== (editingVendor?.monthlyTargetPosts || 0)
  );
  // 手填欠片紀錄會把該月(含)以前凍結成固定數字，改合約片數對那些月份沒有作用，要當場講清楚
  const deficitLockMonth = (editingVendor?.deficitEntries || [])
    .reduce<string | null>((max, e) => (!max || e.month > max ? e.month : max), null);
  const sortedTargetHistory = [...formData.targetHistory].sort((a, b) => a.fromMonth.localeCompare(b.fromMonth));

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div className="hidden md:block space-y-1">
          <h2 className="text-2xl font-bold serif text-[#5A5A40]">廠商管理</h2>
          <p className="text-sm text-gray-500">管理您的 IP 帳號與客戶廠商資料</p>
        </div>
        <div className="flex gap-2 w-full sm:w-auto">
          <button 
            onClick={() => setIsEditorModalOpen(true)}
            className="flex-1 sm:flex-none bg-white text-[#5A5A40] px-4 py-3 rounded-xl border border-[#5A5A40]/20 flex items-center justify-center shadow-sm hover:bg-gray-50 transition-all"
          >
            <Users size={20} className="mr-2" /> 剪輯師管理
          </button>
          <button 
            onClick={() => {
              setEditingVendor(null);
              setShowAdvanced(false);
              setTargetChangeMonth('');
              setTargetChangeReason('');
              setFormData(emptyVendorForm());
              // 新增時預設收起管理類欄位
              setShowAllFields(false);
              setIsModalOpen(true);
            }}
            className="flex-1 sm:flex-none bg-[#5A5A40] text-white px-6 py-3 rounded-xl flex items-center justify-center shadow-lg hover:bg-[#4a4a35] transition-all"
          >
            <Plus size={20} className="mr-2" /> 建立廠商資料
          </button>
        </div>
      </div>

      <div className="flex gap-2">
        {statusTabs.map(tab => (
          <button
            key={tab.id}
            onClick={() => setStatusTab(tab.id)}
            className={cn(
              "px-4 py-2 rounded-xl text-sm font-bold transition-all",
              statusTab === tab.id
                ? "bg-[#5A5A40] text-white shadow-sm"
                : "bg-white text-gray-500 border border-black/5 hover:bg-gray-50"
            )}
          >
            {tab.label}
            <span className="ml-1.5 text-xs font-normal opacity-70">
              {vendors.filter(v => getEffectiveVendorStatus(v) === tab.id).length}
            </span>
          </button>
        ))}
      </div>

      {displayedVendors.length === 0 && (
        <div className="text-center py-16 text-gray-400 text-sm italic">
          {statusTab === 'ended' ? '目前沒有已終止合作的廠商' : statusTab === 'paused' ? '目前沒有冷凍中的廠商' : '目前沒有進行中的廠商'}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 md:gap-6">
        {displayedVendors.map((vendor) => (
          <div key={vendor.id} className="bg-white p-6 rounded-2xl shadow-sm border border-black/5 hover:shadow-md transition-all group">
            <div className="flex justify-between items-start mb-4">
              <h3 className="text-lg font-bold serif">{vendor.name}</h3>
              <div className="flex space-x-2 opacity-0 group-hover:opacity-100 transition-opacity">
                <button 
                  onClick={() => {
                    setEditingVendor(vendor);
                    setFormData({
                      name: vendor.name,
                      timetreeAliasesText: (vendor.timetreeAliases || []).join('、'),
                      socialAccounts: vendor.socialAccounts.map(a => ({ ...a, password: resolvePassword(vendor.id, a) })),
                      postingHabits: vendor.postingHabits || [],
                      cooperationItems: vendor.cooperationItems || [],
                      monthlyTargetPosts: vendor.monthlyTargetPosts || 0,
                      monthlyTargetVideos: vendor.monthlyTargetVideos || 0,
                      targetHistory: vendor.targetHistory || [],
                      cooperationStartMonth: vendor.cooperationStartMonth || '',
                      weeklyPattern: vendor.weeklyPattern && vendor.weeklyPattern.length === 4 ? vendor.weeklyPattern : null,
                      excludeFromStats: vendor.excludeFromStats || false,
                      pauseHistory: vendor.pauseHistory || [],
                      assignedUserIds: vendor.assignedUserIds || [],
                      pmUserIds: vendor.pmUserIds || [],
                      editorId: vendor.editorId || '',
                      editorName: vendor.editorName || '',
                      editorIds: vendorEditorIds(vendor),
                      selfPublishing: vendor.selfPublishing || false,
                      rawFootageFolderId: vendor.rawFootageFolderId || '',
                      rawFootageFolderName: vendor.rawFootageFolderName || '',
                      brollFolderId: vendor.brollFolderId || '',
                      brollFolderName: vendor.brollFolderName || '',
                      finishedFolderId: vendor.finishedFolderId || '',
                      finishedFolderName: vendor.finishedFolderName || '',
                      clientFolderId: vendor.clientFolderId || '',
                      clientFolderName: vendor.clientFolderName || '',
                      strictTiming: vendor.strictTiming || false,
                      metaFbPageId: vendor.metaFbPageId || '',
                      metaIgPageId: vendor.metaIgPageId || '',
                      coverMode: vendor.coverMode || 'first_frame',
                      tiktokBsId: vendor.tiktokBsId || '',
                      tiktokHandle: vendor.tiktokHandle || '',
                      auditSkipPlatforms: vendor.auditSkipPlatforms || [],
                      captionReviewOpen: vendor.captionReviewOpen === true,
                      // 還沒在這張卡上明確設定的，先帶入「發布習慣」裡已經設好的平台：
                      // 老闆原本就在那裡設過，打開來應該是已經勾好的狀態，不是一張空表。
                      // 按下儲存就會變成這張卡上的正式設定，之後不再依賴發布習慣。
                      defaultPlatforms: {
                        video: vendor.defaultPlatforms?.video?.length
                          ? vendor.defaultPlatforms.video
                          : platformsFromHabits(vendor.postingHabits, 'video'),
                        post: vendor.defaultPlatforms?.post?.length
                          ? vendor.defaultPlatforms.post
                          : platformsFromHabits(vendor.postingHabits, 'post'),
                      },
                    });
                    setTargetChangeMonth('');
                    setTargetChangeReason('');
                    setShowAdvanced(Boolean(vendor.selfPublishing));
                    setIsModalOpen(true);
                  }}
                  className="p-2 text-blue-500 hover:bg-blue-50 rounded-lg"
                >
                  <Edit2 size={16} />
                </button>
                {statusTab === 'active' && (
                  <button
                    onClick={() => openPauseModal(vendor)}
                    className="p-2 text-cyan-600 hover:bg-cyan-50 rounded-lg"
                    title="設為冷凍中"
                  >
                    <Snowflake size={16} />
                  </button>
                )}
                {statusTab === 'paused' && (
                  <>
                    <button
                      onClick={() => openPauseModal(vendor)}
                      className="p-2 text-cyan-600 hover:bg-cyan-50 rounded-lg"
                      title="修改冷凍日期"
                    >
                      <Snowflake size={16} />
                    </button>
                    <button
                      onClick={() => handleResume(vendor.id!)}
                      className="p-2 text-green-600 hover:bg-green-50 rounded-lg"
                      title="恢復合作"
                    >
                      <RotateCcw size={16} />
                    </button>
                  </>
                )}
                {statusTab !== 'ended' && (
                  <button
                    onClick={() => openEndModal(vendor)}
                    className="p-2 text-red-500 hover:bg-red-50 rounded-lg"
                    title="終止合作"
                  >
                    <PowerOff size={16} />
                  </button>
                )}
                {statusTab === 'ended' && (
                  <>
                    <button
                      onClick={() => handleResume(vendor.id!)}
                      className="p-2 text-green-600 hover:bg-green-50 rounded-lg"
                      title="恢復合作"
                    >
                      <RotateCcw size={16} />
                    </button>
                    {/* 規則只允許工程師刪（firestore.rules 的 allow delete: isAdmin）。
                        原本沒有前端判斷，其他人按下去才看到「刪除失敗」——直接不顯示比較誠實。 */}
                    {myRole === 'engineer' && (
                    <button
                      onClick={() => handleHardDelete(vendor.id!)}
                      className="p-2 text-red-500 hover:bg-red-50 rounded-lg"
                      title="永久刪除"
                    >
                      <Trash2 size={16} />
                    </button>
                    )}
                  </>
                )}
              </div>
            </div>

            <div className="space-y-3">
              {/* 客戶端固定連結（11-18）：一個 IP 永遠同一條，複製後可以存在記事本、貼給業主 */}
              {statusTab !== 'ended' && (
                <button type="button" onClick={() => void copyCaptionPageLink(vendor.id!)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[13px] font-bold bg-white border border-[#5A5A40]/20 text-[#5A5A40] hover:bg-[#5A5A40]/5 whitespace-nowrap">
                  <Link2 size={14} /> 複製客戶端連結
                </button>
              )}
              <div className="flex flex-wrap gap-2 items-center">
                {statusTab === 'paused' && (
                  <div className="flex items-center text-xs font-bold text-cyan-700 bg-cyan-50 px-2 py-1 rounded-lg border border-cyan-100 w-fit">
                    <Snowflake size={12} className="mr-1" />
                    <span>冷凍中{vendor.pausedUntil ? `（預計 ${vendor.pausedUntil} 恢復）` : ''}</span>
                  </div>
                )}
                {statusTab === 'ended' && (
                  <div className="flex items-center text-xs font-bold text-gray-500 bg-gray-100 px-2 py-1 rounded-lg border border-gray-200 w-fit">
                    <PowerOff size={12} className="mr-1" />
                    <span>已終止合作{vendor.endedAt ? `（${vendor.endedAt}）` : ''}</span>
                  </div>
                )}
                {vendorEditorIds(vendor).length > 0 && (
                  <div className="flex items-center text-xs font-bold text-[#5A5A40] bg-[#5A5A40]/5 px-2 py-1 rounded-lg border border-[#5A5A40]/10 w-fit">
                    <span className="mr-1">剪輯師:</span>
                    <span>{vendorEditorIds(vendor).map(id => {
                      const n = editors.find(e => e.id === id)?.name || (id === vendor.editorId ? vendor.editorName : '') || '?';
                      return vendorEditorIds(vendor).length > 1 && id === vendor.editorId ? `${n}（預設）` : n;
                    }).join('、')}</span>
                  </div>
                )}
                {vendor.assignedUserIds && vendor.assignedUserIds.length > 0 && (
                  <div className="flex items-center text-xs font-bold text-blue-600 bg-blue-50 px-2 py-1 rounded-lg border border-blue-100 w-fit">
                    <span className="mr-1">藏鏡人:</span>
                    <span>{vendor.assignedUserIds.map(uid => users.find(u => u.uid === uid)?.displayName || '?').join('、')}</span>
                  </div>
                )}
                {vendor.pmUserIds && vendor.pmUserIds.length > 0 && (
                  <div className="flex items-center text-xs font-bold text-[#5A5A40] bg-[#5A5A40]/10 px-2 py-1 rounded-lg border border-[#5A5A40]/20 w-fit">
                    <span className="mr-1">PM:</span>
                    <span>{vendor.pmUserIds.map(uid => users.find(u => u.uid === uid)?.displayName || '?').join('、')}</span>
                  </div>
                )}
                {vendor.excludeFromStats && (
                  <div className="flex items-center text-xs font-bold text-gray-500 bg-gray-100 px-2 py-1 rounded-lg border border-gray-200 w-fit">
                    <span>不列入統計</span>
                  </div>
                )}
                {/* 待核准：同事建的廠商，核准前不進任何目標/欠片/庫存計算 */}
                {vendor.pendingApproval && (
                  <div className="flex items-center gap-2 text-xs font-bold text-orange-700 bg-orange-50 px-2 py-1 rounded-lg border border-orange-200 w-fit">
                    <span>待核准・尚未計入統計</span>
                    {isManagerRole && (
                      <button
                        type="button"
                        onClick={() => approveVendor(vendor)}
                        className="underline decoration-dotted hover:text-orange-900"
                      >
                        核准
                      </button>
                    )}
                  </div>
                )}
                {vendor.cooperationStartMonth && vendor.cooperationStartMonth > format(new Date(), 'yyyy-MM') && (
                  <div className="flex items-center text-xs font-bold text-amber-600 bg-amber-50 px-2 py-1 rounded-lg border border-amber-100 w-fit">
                    <span>{vendor.cooperationStartMonth} 起才開始追蹤</span>
                  </div>
                )}
                {vendor.selfPublishing && (
                  <div className="flex items-center text-xs font-bold text-green-600 bg-green-50 px-2 py-1 rounded-lg border border-green-100 w-fit">
                    <span>廠商自行發布</span>
                  </div>
                )}
              </div>
              {vendor.cooperationItems && vendor.cooperationItems.length > 0 && (
                <div className="flex flex-wrap gap-1 mb-2">
                  {vendor.cooperationItems.map(item => (
                    <span key={item} className="bg-[#5A5A40]/10 text-[#5A5A40] text-[13px] px-2 py-0.5 rounded-full font-bold border border-[#5A5A40]/20">
                      {item === 'short_video' ? '短影音' : '圖文'}
                    </span>
                  ))}
                </div>
              )}

              {/* 顯示「這個月」實際生效的合約片數，不是單一欄位——合約中途改過片數時兩者會不一樣 */}
              <div className="flex gap-4 mb-2">
                <div className="bg-blue-50 p-2 rounded-xl flex-1 border border-blue-100">
                  <div className="text-[13px] text-blue-400 font-bold uppercase tracking-wider">圖文目標</div>
                  <div className="text-sm font-bold text-blue-700">{getContractTargets(vendor, currentMonth).posts} <span className="text-[13px] font-normal">/ 月</span></div>
                </div>
                <div className="bg-orange-50 p-2 rounded-xl flex-1 border border-orange-100">
                  <div className="text-[13px] text-orange-400 font-bold uppercase tracking-wider">影音目標</div>
                  <div className="text-sm font-bold text-orange-700">{getContractTargets(vendor, currentMonth).videos} <span className="text-[13px] font-normal">/ 月</span></div>
                </div>
              </div>
              {(() => {
                // 已經排定、但還沒生效的合約變更，先在卡片上預告，免得看到的數字跟剛剛改的對不起來
                const upcoming = [...(vendor.targetHistory || [])]
                  .filter(r => r.fromMonth > currentMonth)
                  .sort((a, b) => a.fromMonth.localeCompare(b.fromMonth))[0];
                if (!upcoming) return null;
                return (
                  <p className="text-[10.5px] text-amber-600 mb-2 leading-relaxed">
                    <span className="whitespace-nowrap">{upcoming.fromMonth} 起改為</span>
                    {' '}<span className="whitespace-nowrap">影音 {upcoming.videos} 支</span>
                    {' '}<span className="whitespace-nowrap">圖文 {upcoming.posts} 篇</span>
                  </p>
                );
              })()}

              <div className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-1">社群帳號</div>
              {vendor.socialAccounts.map((acc, idx) => {
                const passwordKey = `${vendor.id}-${idx}`;
                const isVisible = visiblePasswords[passwordKey];
                
                return (
                  <div key={idx} className="flex items-center justify-between p-3 bg-[#F5F5F0] rounded-xl text-sm">
                    <div className="flex items-center">
                      <span className="bg-[#5A5A40] text-white text-[13px] px-2 py-0.5 rounded-full mr-2 font-bold">{acc.platform}</span>
                      <span className="font-medium">{acc.username}</span>
                    </div>
                    <div className="flex items-center space-x-2">
                      <div className="flex items-center text-gray-400">
                        <Shield size={14} className="mr-1" />
                        <span className="font-mono">{isVisible ? (resolvePassword(vendor.id, acc) || '（未設定）') : '••••••'}</span>
                      </div>
                      <button 
                        onClick={() => setVisiblePasswords(prev => ({ ...prev, [passwordKey]: !isVisible }))}
                        className="text-gray-400 hover:text-[#5A5A40] transition-colors"
                      >
                        {isVisible ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                  </div>
                );
              })}

              {vendor.postingHabits && vendor.postingHabits.length > 0 && (
                <>
                  <div className="text-xs font-bold text-gray-400 uppercase tracking-wider mt-4 mb-1">發布習慣</div>
                  {vendor.postingHabits.map((habit, idx) => (
                    <div key={idx} className="p-3 bg-orange-50 rounded-xl text-xs border border-orange-100">
                      <div className="flex justify-between font-bold text-orange-800 mb-1">
                        <span>每週 {habit.daysOfWeek.map(d => weekDays[d]).join(', ')}</span>
                        <span>{habit.time}</span>
                      </div>
                      <div className="flex flex-wrap gap-1 mt-1">
                        {habit.contentTypes.map(t => (
                          <span key={t} className="bg-orange-200 text-orange-900 px-1.5 py-0.5 rounded text-[13px]">{t === 'post' ? '貼文' : '短影音'}</span>
                        ))}
                        {habit.platforms.map(p => (
                          <span key={p} className="bg-white/50 text-orange-700 px-1.5 py-0.5 rounded text-[13px] border border-orange-200">{p}</span>
                        ))}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      {isModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-2 sm:p-4">
          <div className="bg-white rounded-2xl sm:rounded-3xl w-full max-w-3xl max-h-[95vh] overflow-auto shadow-2xl">
            <div className="p-5 sm:p-8">
              <div className="flex justify-between items-center mb-6">
                <h3 className="text-xl sm:text-2xl font-bold serif">{editingVendor ? '編輯廠商' : '建立新廠商'}</h3>
                <button onClick={() => setIsModalOpen(false)} className="p-2 hover:bg-gray-100 rounded-full">
                  <X className="w-5 h-5 sm:w-6 sm:h-6" />
                </button>
              </div>

              <form onSubmit={handleSubmit} className="space-y-6 sm:space-y-8">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">廠商名稱</label>
                  <input 
                    type="text" 
                    required
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    className="w-full p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-[#5A5A40]"
                    placeholder="請輸入廠商名稱"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">TimeTree 簡稱（選填）</label>
                  <input
                    type="text"
                    value={formData.timetreeAliasesText}
                    onChange={(e) => setFormData({ ...formData, timetreeAliasesText: e.target.value })}
                    className="w-full p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-[#5A5A40]"
                    placeholder="同事在 TimeTree 對這個 IP 的叫法，例：中醫、漢源（用頓號分開）"
                  />
                  <p className="text-[13px] text-gray-400 mt-1">TimeTree 的拍攝標題寫廠商名稱或這裡的簡稱，就會自動進拍攝預約</p>
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">負責剪輯師</label>
                  {(() => {
                    // 一個 IP 可以給多位剪輯師（2026-11-30）。預設那位：沒逐支指派的片給他、還沒有片的日子也只有他看得到。
                    // 其他人只看得到逐支指派給他的片。
                    const picked = vendorEditorIds(formData);
                    const { external, internal } = assignableEditors(editors);
                    const list = [...external, ...internal, ...editors.filter(e => e.leftAt && picked.includes(e.id!))];
                    const setPicked = (ids: string[], def: string) => {
                      const nextDefault = ids.includes(def) ? def : (ids[0] || '');
                      setFormData({
                        ...formData,
                        editorIds: ids,
                        editorId: nextDefault,
                        editorName: editors.find(ed => ed.id === nextDefault)?.name || '',
                      });
                    };
                    const toggle = (id: string) => picked.includes(id)
                      ? setPicked(picked.filter(x => x !== id), formData.editorId)
                      : setPicked([...picked, id], formData.editorId || id);
                    return (
                      <div className="p-3 bg-[#F5F5F0] rounded-xl space-y-1">
                        {list.length === 0 && <p className="text-sm text-gray-400">還沒有剪輯師，請先到「剪輯師管理」新增</p>}
                        {list.map(ed => {
                          const on = picked.includes(ed.id!);
                          const isDefault = on && formData.editorId === ed.id;
                          return (
                            <div key={ed.id} className="flex items-center justify-between gap-2 py-1">
                              <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                                <input type="checkbox" checked={on} onChange={() => toggle(ed.id!)} className="w-4 h-4 accent-[#5A5A40]" />
                                <span className="truncate text-[15px] text-gray-800">{ed.name}{ed.leftAt ? '（已離職）' : ''}</span>
                              </label>
                              {isDefault ? (
                                <span className="shrink-0 px-2 py-0.5 rounded-full bg-[#5A5A40] text-white text-[13px] font-bold whitespace-nowrap">預設</span>
                              ) : on ? (
                                <button type="button" onClick={() => setPicked(picked, ed.id!)} className="shrink-0 text-[13px] font-bold text-[#5A5A40] hover:underline whitespace-nowrap">設為預設</button>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}
                  <p className="text-[13px] text-gray-400 mt-1">可以勾多位。沒指定剪輯師的片給「預設」那位；其他人只看得到指派給他的片</p>
                </div>

                {showField && isPickerConfigured() && (myRole === 'engineer' || myRole === 'manager') && (
                  <div className="space-y-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">毛片雲端資料夾</label>
                      <div className="flex items-center gap-3 flex-wrap">
                        <span className="text-sm text-gray-600">
                          {formData.rawFootageFolderName
                            ? <>目前：<span className="font-medium text-[#5A5A40]">{formData.rawFootageFolderName}</span></>
                            : <span className="text-amber-700">尚未指定，同事無法上傳毛片</span>}
                        </span>
                        <button
                          type="button"
                          onClick={() => handlePickRawFolder('raw')}
                          disabled={pickingFolder !== null}
                          className="px-3 py-1.5 rounded-xl bg-[#F5F5F0] text-[#5A5A40] text-sm font-medium hover:bg-[#EAEAE0] disabled:opacity-50"
                        >
                          {pickingFolder === 'raw' ? '開啟中…' : (formData.rawFootageFolderName ? '換一個' : '指定資料夾')}
                        </button>
                      </div>
                      <p className="text-xs text-gray-400 mt-2">
                        指到毛片實際放的那一層（剪輯／剪輯_謝／毛片區），不要指 IP 最上層。
                        之後同事上傳時，系統會自動在它底下建日期與素材資料夾，不用再進雲端硬碟。
                      </p>
                    </div>

                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">共用 B-roll 資料夾（選填）</label>
                      <div className="flex items-center gap-3 flex-wrap">
                        <span className="text-sm text-gray-600">
                          {formData.brollFolderName
                            ? <>目前：<span className="font-medium text-[#5A5A40]">{formData.brollFolderName}</span></>
                            : <span className="text-gray-400">尚未指定</span>}
                        </span>
                        <button
                          type="button"
                          onClick={() => handlePickRawFolder('broll')}
                          disabled={pickingFolder !== null}
                          className="px-3 py-1.5 rounded-xl bg-[#F5F5F0] text-[#5A5A40] text-sm font-medium hover:bg-[#EAEAE0] disabled:opacity-50"
                        >
                          {pickingFolder === 'broll' ? '開啟中…' : (formData.brollFolderName ? '換一個' : '指定資料夾')}
                        </button>
                      </div>
                      <p className="text-xs text-gray-400 mt-2">
                        跨場次累積、不屬於任何一支素材的補充畫面庫（例如「01-Broll下層素材庫」）。
                        沒指定也不影響毛片上傳。
                      </p>
                    </div>

                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">成片資料夾（剪輯師上傳）</label>
                      <div className="flex items-center gap-3 flex-wrap">
                        <span className="text-sm text-gray-600">
                          {formData.finishedFolderName
                            ? <>目前：<span className="font-medium text-[#5A5A40]">{formData.finishedFolderName}</span></>
                            : <span className="text-gray-400">尚未指定</span>}
                        </span>
                        <button
                          type="button"
                          onClick={() => handlePickRawFolder('finished')}
                          disabled={pickingFolder !== null}
                          className="px-3 py-1.5 rounded-xl bg-[#F5F5F0] text-[#5A5A40] text-sm font-medium hover:bg-[#EAEAE0] disabled:opacity-50"
                        >
                          {pickingFolder === 'finished' ? '開啟中…' : (formData.finishedFolderName ? '換一個' : '指定資料夾')}
                        </button>
                      </div>
                      <p className="text-xs text-gray-400 mt-2">
                        剪輯師在系統裡上傳的成片會放進這裡，檔案算聚浪的，不用另外開資料夾權限給剪輯師。
                        沒指定的話，剪輯師照舊自己傳、回來按「上傳雲端」。
                      </p>
                    </div>

                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">客戶端資料夾</label>
                      <div className="flex items-center gap-3 flex-wrap">
                        <span className="text-sm text-gray-600">
                          {formData.clientFolderName
                            ? <>目前：<span className="font-medium text-[#5A5A40]">{formData.clientFolderName}</span></>
                            : <span className="text-gray-400">尚未指定</span>}
                        </span>
                        <button
                          type="button"
                          onClick={() => handlePickRawFolder('client')}
                          disabled={pickingFolder !== null}
                          className="px-3 py-1.5 rounded-xl bg-[#F5F5F0] text-[#5A5A40] text-sm font-medium hover:bg-[#EAEAE0] disabled:opacity-50"
                        >
                          {pickingFolder === 'client' ? '開啟中…' : (formData.clientFolderName ? '換一個' : '指定資料夾')}
                        </button>
                      </div>
                      <p className="text-xs text-gray-400 mt-2">
                        客戶看得到的資料夾。業主審核通過後，系統會自動複製一份成片進來；還沒通過的不會出現在這裡。
                      </p>
                    </div>
                  </div>
                )}

                {showField && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">藏鏡人</label>
                  <div className="flex flex-wrap gap-2">
                    {users.filter(u => u.isCameraPerson).length === 0 && (
                      <p className="text-xs text-gray-400">尚未有成員被設為藏鏡人，請先到「成員管理」勾選。</p>
                    )}
                    {users.filter(u => u.isCameraPerson).map(u => {
                      const checked = formData.assignedUserIds.includes(u.uid);
                      return (
                        <label
                          key={u.uid}
                          className={cn(
                            "flex items-center gap-2 px-3 py-2 rounded-xl border cursor-pointer text-sm transition-all",
                            checked ? "bg-[#5A5A40] text-white border-[#5A5A40]" : "bg-[#F5F5F0] text-gray-600 border-transparent hover:border-[#5A5A40]/30"
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const next = e.target.checked
                                ? [...formData.assignedUserIds, u.uid]
                                : formData.assignedUserIds.filter(id => id !== u.uid);
                              setFormData({ ...formData, assignedUserIds: next });
                            }}
                            className="hidden"
                          />
                          {u.displayName || u.username}
                        </label>
                      );
                    })}
                  </div>
                  <p className="text-xs text-gray-400 mt-1">系統內的告警/鈴鐺不分派任何人都看得到全部；這裡指派的人是之後LINE推播通知的對象。</p>
                </div>
                )}

                {/* PM（2026-11-05）：盯這個 IP、盯藏鏡人的人，跟藏鏡人分開。催片通知藏鏡人＋PM 一起收。候選人＝主管與工程師帳號 */}
                {showField && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">PM</label>
                  <div className="flex flex-wrap gap-2">
                    {users.filter(u => u.role === 'manager' || u.role === 'engineer').map(u => {
                      const checked = formData.pmUserIds.includes(u.uid);
                      return (
                        <label
                          key={u.uid}
                          className={cn(
                            "flex items-center gap-2 px-3 py-2 rounded-xl border cursor-pointer text-sm transition-all",
                            checked ? "bg-[#5A5A40] text-white border-[#5A5A40]" : "bg-[#F5F5F0] text-gray-600 border-transparent hover:border-[#5A5A40]/30"
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const next = e.target.checked
                                ? [...formData.pmUserIds, u.uid]
                                : formData.pmUserIds.filter(id => id !== u.uid);
                              setFormData({ ...formData, pmUserIds: next });
                            }}
                            className="hidden"
                          />
                          {u.displayName || u.username}
                        </label>
                      );
                    })}
                  </div>
                  <p className="text-xs text-gray-400 mt-1">盯這個 IP 和藏鏡人的人；片子快到上片日還沒審完時，PM 會跟藏鏡人一起收到 LINE 提醒。</p>
                </div>
                )}

                {showField && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowAdvanced(!showAdvanced)}
                    className="w-full flex items-center justify-between p-4 bg-[#F5F5F0] rounded-2xl hover:bg-gray-100 transition-all"
                  >
                    <span className="flex items-center text-sm font-bold text-gray-600">
                      <Settings2 size={16} className="mr-2" /> 進階設定
                      <span className="ml-2 text-xs font-normal text-gray-400">自行發布</span>
                    </span>
                    {showAdvanced ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
                  </button>

                  {showAdvanced && (
                    <div className="mt-4 space-y-4">
                      <div className="bg-green-50/50 p-4 rounded-2xl border border-green-100/50">
                        <label className="flex items-center space-x-3 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={formData.selfPublishing}
                            onChange={(e) => setFormData({ ...formData, selfPublishing: e.target.checked })}
                            className="w-5 h-5 rounded border-green-300 text-green-600 focus:ring-green-500"
                          />
                          <div>
                            <span className="block text-sm font-bold text-green-800">廠商自行發布</span>
                            <span className="block text-xs text-green-600/70">勾選後，該廠商貼文可直接設為「服務次數認列」，不需強制排程日期。</span>
                          </div>
                        </label>
                      </div>
                    </div>
                  )}
                </div>
                )}

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">合作項目</label>
                  <div className="flex gap-4">
                    {[
                      { id: 'short_video', label: '短影音' },
                      { id: 'graphic_post', label: '圖文' }
                    ].map(item => (
                      <label key={item.id} className="flex items-center space-x-2 cursor-pointer">
                        <input 
                          type="checkbox"
                          checked={formData.cooperationItems.includes(item.id)}
                          onChange={() => {
                            const removing = formData.cooperationItems.includes(item.id);
                            const newItems = removing
                              ? formData.cooperationItems.filter(i => i !== item.id)
                              : [...formData.cooperationItems, item.id];
                            // 取消勾選就把那一類的月目標歸零：不然畫面上寫「不合作圖文」、
                            // 目標卻還掛著 8 篇，欠片會一路算給一個根本沒有的合作項目。
                            // （只在取消時動數字；勾選時不自作主張幫他填，要發幾支是他自己決定的）
                            const zeroed = removing
                              ? (item.id === 'graphic_post'
                                  ? { monthlyTargetPosts: 0 }
                                  : { monthlyTargetVideos: 0 })
                              : {};
                            setFormData({ ...formData, cooperationItems: newItems, ...zeroed });
                          }}
                          className="rounded border-gray-300 text-[#5A5A40] focus:ring-[#5A5A40]"
                        />
                        <span className="text-sm text-gray-700">{item.label}</span>
                      </label>
                    ))}
                  </div>
                </div>

                {/* 預設發布平台：建檔時就知道這個 IP 發哪裡，不該讓小編每則貼文重點一次。
                    漏點的後果是貼文詳情那張「逐平台標記已發布」的清單跟著錯，她得回頭改。 */}
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">預設發布平台</label>
                  <p className="text-[13px] text-gray-400 mb-3">
                    新增貼文時自動帶入這裡設定的平台，小編仍可逐篇增減。改這裡不會動到已經建好的貼文。
                  </p>
                  <div className="space-y-3">
                    {([
                      { kind: 'video' as const, label: '短影音' },
                      { kind: 'post' as const, label: '圖文' },
                    ]).map(({ kind, label }) => {
                      const selected = formData.defaultPlatforms?.[kind] || [];
                      const options = platformOptionsFor(formData as any, selected);
                      return (
                        <div key={kind} className="bg-[#F5F5F0] rounded-2xl p-3">
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-xs font-bold text-gray-600">{label}</span>
                            {selected.length === 0 ? (
                              <span className="text-[13px] text-gray-400">未設定＝小編自己點</span>
                            ) : !formDataHasExplicit(kind) ? (
                              <span className="text-[13px] text-gray-400">沿用下方「發布習慣」的設定，存檔後就以這裡為準</span>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {options.map(pf => (
                              <button
                                key={pf}
                                type="button"
                                onClick={() => toggleDefaultPlatform(kind, pf)}
                                className={cn(
                                  'px-3 py-1 rounded-full text-xs font-bold transition-all',
                                  selected.includes(pf)
                                    ? 'bg-[#5A5A40] text-white'
                                    : 'bg-white text-gray-400 border border-black/5'
                                )}
                              >
                                {pf}
                              </button>
                            ))}
                          </div>
                          <div className="flex items-center gap-2 mt-2">
                            <input
                              type="text"
                              value={customPlatformInput[kind]}
                              onChange={e => setCustomPlatformInput({ ...customPlatformInput, [kind]: e.target.value })}
                              onKeyDown={e => {
                                // 這是包在 <form> 裡的，Enter 不擋會直接送出整張廠商表單
                                if (e.key === 'Enter') { e.preventDefault(); addCustomPlatform(kind); }
                              }}
                              placeholder="自訂平台（例：小紅書）"
                              className="flex-1 min-w-0 px-3 py-1.5 bg-white rounded-xl border border-black/5 text-xs focus:outline-none focus:border-[#5A5A40]/30"
                            />
                            <button
                              type="button"
                              onClick={() => addCustomPlatform(kind)}
                              className="shrink-0 px-3 py-1.5 rounded-xl bg-white border border-black/5 text-xs font-bold text-gray-500 hover:text-[#5A5A40]"
                            >
                              加入
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 業主審文案逐 IP 開放（12-02）：先開鑫丰邑，其他 IP 逐步勾 */}
                {showField && isManagerRole && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">業主審文案</label>
                  <div className="bg-[#F5F5F0] rounded-2xl p-3">
                    <label className="flex items-start gap-3 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={formData.captionReviewOpen}
                        onChange={(e) => setFormData({ ...formData, captionReviewOpen: e.target.checked })}
                        className="mt-0.5 rounded border-gray-300 text-[#5A5A40] focus:ring-[#5A5A40]"
                      />
                      <span>
                        <span className="block text-sm font-bold text-gray-700">開放業主審文案</span>
                        <span className="block text-[13px] text-gray-400">勾選＝小編按「送業主審文案」，卡片會發進這個 IP 的客戶 LINE 群組。不勾＝只發測試卡片給管理者，業主收不到。</span>
                      </span>
                    </label>
                  </div>
                </div>
                )}

                {/* 發布稽核（2026-11-05）：系統每分鐘拿排程去比 IG/FB 實際發出去的貼文 */}
                {showField && isManagerRole && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">發布稽核</label>
                  <p className="text-[13px] text-gray-400 mb-3">
                    系統在排定時間後自動到 IG/FB 檢查有沒有發、發到哪個帳號、時間對不對，有問題推 LINE 給老闆。
                  </p>
                  <div className="bg-[#F5F5F0] rounded-2xl p-3 space-y-3">
                    <label className="flex items-start gap-3 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={formData.strictTiming}
                        onChange={(e) => setFormData({ ...formData, strictTiming: e.target.checked })}
                        className="mt-0.5 rounded border-gray-300 text-[#5A5A40] focus:ring-[#5A5A40]"
                      />
                      <span>
                        <span className="block text-sm font-bold text-gray-700">準時發布</span>
                        <span className="block text-[13px] text-gray-400">勾選＝一定要在排定時間發，沒發會警示。不勾＝做不出來就不發，沒發不算錯。</span>
                      </span>
                    </label>
                    {([
                      { key: 'metaFbPageId' as const, label: 'FB 粉專', hint: '' },
                      { key: 'metaIgPageId' as const, label: 'IG 帳號', hint: '不選＝跟 FB 粉專同一個' },
                    ]).map(({ key, label, hint }) => (
                      <div key={key} className="flex items-center gap-3">
                        <span className="shrink-0 w-16 text-xs font-bold text-gray-600 whitespace-nowrap">{label}</span>
                        <select
                          value={formData[key]}
                          onChange={(e) => setFormData({ ...formData, [key]: e.target.value })}
                          className="flex-1 min-w-0 px-3 py-1.5 bg-white rounded-xl border border-black/5 text-xs focus:outline-none focus:border-[#5A5A40]/30"
                        >
                          <option value="">{key === 'metaFbPageId' ? '不稽核' : hint}</option>
                          {/* 已存的值不在清單裡（例如權限被拿掉）也要留著顯示，不然一存檔就被洗掉 */}
                          {formData[key] && !metaPages?.some(p => p.id === formData[key]) && (
                            <option value={formData[key]}>{formData[key]}（目前讀不到這個粉專）</option>
                          )}
                          {(metaPages || []).map(p => (
                            <option key={p.id} value={p.id}>
                              {key === 'metaIgPageId' ? `${p.igUsername ? '@' + p.igUsername : '（沒有 IG）'}｜${p.name}` : p.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                    <div className="flex items-center gap-3">
                      <span className="shrink-0 w-16 text-xs font-bold text-gray-600 whitespace-nowrap">封面</span>
                      <select
                        value={formData.coverMode}
                        onChange={(e) => setFormData({ ...formData, coverMode: e.target.value as 'first_frame' | 'custom' })}
                        className="flex-1 min-w-0 px-3 py-1.5 bg-white rounded-xl border border-black/5 text-xs focus:outline-none focus:border-[#5A5A40]/30"
                      >
                        <option value="first_frame">封面＝影片第一幀（不是就通知）</option>
                        <option value="custom">封面另外設計（不判對錯，只給人看）</option>
                      </select>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="shrink-0 w-16 text-xs font-bold text-gray-600 whitespace-nowrap">TikTok</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={formData.tiktokBsId}
                        onChange={(e) => setFormData({ ...formData, tiktokBsId: e.target.value.replace(/\D/g, '') })}
                        placeholder="TikTok Business Suite 帳號 ID（不填＝不檢查 TikTok）"
                        className="flex-1 min-w-0 px-3 py-1.5 bg-white rounded-xl border border-black/5 text-xs focus:outline-none focus:border-[#5A5A40]/30"
                      />
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="shrink-0 w-16 text-xs font-bold text-gray-600 whitespace-nowrap">TikTok 帳號</span>
                      <input
                        type="text"
                        value={formData.tiktokHandle}
                        onChange={(e) => setFormData({ ...formData, tiktokHandle: e.target.value.trim() })}
                        placeholder="@ 後面那段，例 dafacar（客戶端「到 TikTok 帳號看」用；也可直接貼帳號網址）"
                        className="flex-1 min-w-0 px-3 py-1.5 bg-white rounded-xl border border-black/5 text-xs focus:outline-none focus:border-[#5A5A40]/30"
                      />
                    </div>
                    {/* 11-18 廣信：FB 發在孝文個人帳號、系統查不到 → 勾起來就不稽核那個平台，不再天天報「沒看到」 */}
                    <div className="flex items-start gap-3">
                      <span className="shrink-0 w-16 text-xs font-bold text-gray-600 whitespace-nowrap pt-0.5">個人帳號</span>
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap gap-x-4 gap-y-1">
                          {['IG', 'FB', 'TikTok'].map(pf => (
                            <label key={pf} className="flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer whitespace-nowrap">
                              <input type="checkbox" checked={formData.auditSkipPlatforms.includes(pf)}
                                onChange={(e) => setFormData({ ...formData, auditSkipPlatforms: e.target.checked
                                  ? [...formData.auditSkipPlatforms, pf] : formData.auditSkipPlatforms.filter(x => x !== pf) })}
                                className="rounded border-gray-300 text-[#5A5A40] focus:ring-[#5A5A40]" />
                              {pf}
                            </label>
                          ))}
                        </div>
                        <p className="text-[13px] text-gray-400 mt-1">勾＝這個平台發在業主個人帳號，系統查不到，不稽核也不通知</p>
                      </div>
                    </div>
                    {metaPagesError && <p className="text-[13px] text-red-500">{metaPagesError}</p>}
                    {!metaPages && !metaPagesError && <p className="text-[13px] text-gray-400">讀取粉專清單中…</p>}
                  </div>
                </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">每月預計圖文發布數</label>
                    <input 
                      type="number" 
                      min="0"
                      value={formData.monthlyTargetPosts}
                      onChange={(e) => setFormData({ ...formData, monthlyTargetPosts: parseInt(e.target.value) || 0 })}
                      className="w-full p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-[#5A5A40]"
                      placeholder="例如: 8"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">每月預計影音發布數</label>
                    <input 
                      type="number" 
                      min="0"
                      value={formData.monthlyTargetVideos}
                      onChange={(e) => setFormData({ ...formData, monthlyTargetVideos: parseInt(e.target.value) || 0 })}
                      className="w-full p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-[#5A5A40]"
                      placeholder="例如: 4"
                    />
                  </div>
                </div>

                {/* ⚠️ 只提示不擋存檔（「改支數永不擋存檔」是既有鐵則）。但支數 0 的後果很隱形：
                    hasVideoTrackingScope 會回 false，整家從拍攝進度與欠片管理消失、庫存警示也失效，
                    而且不會有任何錯誤訊息 —— 所以一定要在這裡講出來。 */}
                {(formData.monthlyTargetVideos || 0) <= 0 && !formData.excludeFromStats && (
                  <p className="text-[13px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-4 py-2">
                    影音支數是 0，這家不會出現在拍攝進度與欠片管理，也不會有庫存警示。
                    只做圖文的客戶這樣是對的；不是的話記得填支數。
                  </p>
                )}

                {showField && (
                <div className="bg-[#F5F5F0]/70 p-4 rounded-2xl border border-gray-200 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-gray-700">合約片數變更紀錄</span>
                    {targetsChangedInForm && (
                      <span className="text-[13px] font-bold text-amber-600 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200 shrink-0 whitespace-nowrap">
                        片數已改動
                      </span>
                    )}
                  </div>

                  {sortedTargetHistory.length > 0 ? (
                    <div className="space-y-1.5">
                      {sortedTargetHistory.map((rec) => (
                        <div key={rec.fromMonth} className="flex items-start justify-between gap-2 bg-white rounded-xl px-3 py-2 border border-gray-100">
                          <p className="text-xs text-gray-600 leading-relaxed">
                            <span className="font-bold text-gray-800 whitespace-nowrap">
                              {rec.fromMonth === BASELINE_FROM_MONTH ? '最初' : `${rec.fromMonth} 起`}
                            </span>
                            {' '}<span className="whitespace-nowrap">影音 {rec.videos} 支</span>
                            {' '}<span className="whitespace-nowrap">圖文 {rec.posts} 篇</span>
                            {rec.reason && <span className="text-gray-400">　{rec.reason}</span>}
                          </p>
                          <button
                            type="button"
                            onClick={() => setFormData({ ...formData, targetHistory: formData.targetHistory.filter(r => r.fromMonth !== rec.fromMonth) })}
                            className="p-1 text-gray-300 hover:text-red-500 shrink-0"
                            title="刪除這筆變更紀錄"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-gray-400 leading-relaxed">
                      還沒有變更紀錄，上面的數字就是每一個月的合約片數。改動數字並選好生效月份存檔後，系統會自動把原本的數字存成一筆基準，歷史月份就不會被改到。
                    </p>
                  )}

                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1.5">
                      這次變更從哪個月開始生效<span className="ml-1 font-normal text-gray-400">（選填）</span>
                    </label>
                    <input
                      type="month"
                      value={targetChangeMonth}
                      onChange={(e) => setTargetChangeMonth(e.target.value)}
                      disabled={!targetsChangedInForm}
                      className="w-full p-3 bg-white rounded-xl border border-gray-200 focus:ring-2 focus:ring-[#5A5A40] disabled:bg-gray-50 disabled:text-gray-300"
                    />
                    <p className="text-xs text-gray-400 mt-1 leading-relaxed">
                      從這個月起套用上面的片數；更早的月份不受影響，已結算的目標與欠片不會被改寫。
                      {targetsChangedInForm
                        ? `不填就是從本月（${format(new Date(), 'yyyy-MM')}）起生效。`
                        : '（先改上面的每月片數才需要填）'}
                    </p>
                    {targetsChangedInForm && deficitLockMonth && targetChangeMonth && targetChangeMonth <= deficitLockMonth && (
                      <p className="text-xs text-red-500 mt-1 leading-relaxed">
                        <span className="whitespace-nowrap">⚠️ {deficitLockMonth}（含）以前</span>
                        已由手填欠片紀錄鎖定，改這裡不會影響欠片總數，要調整請到拍攝進度頁的「校正起始欠片」。
                      </p>
                    )}
                    {targetsChangedInForm && (
                      <input
                        type="text"
                        value={targetChangeReason}
                        onChange={(e) => setTargetChangeReason(e.target.value)}
                        placeholder="變更原因（選填），例如：8月起合約調整為4支"
                        className="w-full mt-2 p-3 bg-white rounded-xl border border-gray-200 focus:ring-2 focus:ring-[#5A5A40] text-sm"
                      />
                    )}
                  </div>
                </div>
                )}

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">第一支上片時間（選填）</label>
                  <input
                    type="month"
                    value={formData.cooperationStartMonth}
                    onChange={(e) => setFormData({ ...formData, cooperationStartMonth: e.target.value })}
                    className="w-full p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-[#5A5A40]"
                  />
                  <p className="text-xs text-gray-400 mt-1">＝合作起算月。簽約了但還沒開始上片就填這個；這個月之前完全不列入目標/欠片/庫存追蹤，不會提早冒出欠片</p>
                </div>

                {showField && (
                <div className="bg-amber-50/50 p-4 rounded-2xl border border-amber-100 space-y-3">
                  <label className="flex items-center space-x-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formData.weeklyPattern !== null}
                      onChange={(e) => {
                        if (e.target.checked) {
                          const even = Math.round((formData.monthlyTargetVideos || 0) / 4);
                          setFormData({ ...formData, weeklyPattern: [even, even, even, Math.max(0, (formData.monthlyTargetVideos || 0) - even * 3)] });
                        } else {
                          setFormData({ ...formData, weeklyPattern: null });
                        }
                      }}
                      className="w-5 h-5 rounded border-amber-300 text-amber-600 focus:ring-amber-500"
                    />
                    <div>
                      <span className="block text-sm font-bold text-amber-800">自訂每週發片節奏</span>
                      <span className="block text-xs text-amber-600/70">月支數不是平均分佈時才需要設定（例如每週2支、最後一週1支）。不勾選就用月目標平均攤提，庫存警示照樣會依此換算「還能撐幾天」。</span>
                    </div>
                  </label>
                  {formData.weeklyPattern !== null && (
                    <div>
                      <div className="grid grid-cols-4 gap-2">
                        {formData.weeklyPattern.map((val, i) => (
                          <div key={i}>
                            <label className="block text-[13px] text-amber-600/70 mb-1">
                              {i < 3 ? `第${i + 1}週` : '最後一週'}
                            </label>
                            <input
                              type="number"
                              min="0"
                              value={val}
                              onChange={(e) => {
                                const next = [...formData.weeklyPattern!];
                                next[i] = parseInt(e.target.value) || 0;
                                setFormData({ ...formData, weeklyPattern: next });
                              }}
                              className="w-full p-2 bg-white rounded-lg border border-amber-100 text-sm text-center"
                            />
                          </div>
                        ))}
                      </div>
                      <p className="text-[13px] text-amber-600/70 mt-2">
                        4週加總：{formData.weeklyPattern.reduce((a, b) => a + b, 0)} 支
                        {formData.weeklyPattern.reduce((a, b) => a + b, 0) !== (formData.monthlyTargetVideos || 0)
                          ? `（跟上面月目標 ${formData.monthlyTargetVideos || 0} 支對不上，記得回頭調整月目標）`
                          : '（跟月目標一致）'}
                      </p>
                    </div>
                  )}
                </div>
                )}

                {showField && (
                <div className="bg-gray-50 p-4 rounded-2xl border border-gray-200">
                  <label className="flex items-center space-x-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formData.excludeFromStats}
                      onChange={(e) => setFormData({ ...formData, excludeFromStats: e.target.checked })}
                      className="w-5 h-5 rounded border-gray-300 text-gray-600 focus:ring-gray-500"
                    />
                    <div>
                      <span className="block text-sm font-bold text-gray-700">不列入本月發文統計</span>
                      <span className="block text-xs text-gray-500">勾選後，此廠商不會出現在貼文管理的進度計數器、拍攝進度、庫存提醒等統計畫面（適用內部帳號等不需追蹤發文量的對象）。</span>
                    </div>
                  </label>
                </div>
                )}

                {showField && (
                <div className="bg-cyan-50/40 p-4 rounded-2xl border border-cyan-100 space-y-3">
                  <div className="flex justify-between items-center">
                    <div>
                      <span className="block text-sm font-bold text-cyan-800">冷凍／暫停合作紀錄</span>
                      <span className="block text-xs text-cyan-600/70">日期打錯了嗎？直接改下面現有那一列的日期欄位就好；不要點右邊的「新增一筆」——那顆按鈕是給「這段恢復合作之後，未來又要另外暫停一次」用的，跟修正現有這段的日期是兩件事，點了會多出一段沒用到的紀錄。</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setFormData({
                        ...formData,
                        // 「還沒恢復」就整個不要放 until 這個 key。
                        // 寫 until: undefined 會讓存檔時整個 pauseHistory 陣列被 Firestore 拒收
                        // （SDK 對 undefined 是丟例外，不是忽略），連帶整筆廠商設定都存不進去。
                        pauseHistory: [...formData.pauseHistory, { from: format(new Date(), 'yyyy-MM-dd') }]
                      })}
                      className="text-xs text-cyan-700 font-bold flex items-center hover:underline whitespace-nowrap"
                    >
                      <Plus size={14} className="mr-1" /> 新增下一段冷凍期
                    </button>
                  </div>
                  {formData.pauseHistory.length === 0 && (
                    <p className="text-xs text-gray-400 italic">尚無冷凍紀錄</p>
                  )}
                  {formData.pauseHistory.map((rec, i) => (
                    <div key={i} className="flex items-center gap-2 bg-white p-2 rounded-xl border border-cyan-100/70">
                      <input
                        type="date"
                        value={rec.from}
                        onChange={(e) => {
                          const next = [...formData.pauseHistory];
                          next[i] = { ...next[i], from: e.target.value };
                          setFormData({ ...formData, pauseHistory: next });
                        }}
                        className="flex-1 p-2 bg-[#F5F5F0] rounded-lg border-none text-sm focus:ring-2 focus:ring-cyan-500"
                      />
                      <span className="text-gray-400 text-sm">～</span>
                      <input
                        type="date"
                        value={rec.until || ''}
                        onChange={(e) => {
                          const next = [...formData.pauseHistory];
                          next[i] = { ...next[i], until: e.target.value || undefined };
                          setFormData({ ...formData, pauseHistory: next });
                        }}
                        className="flex-1 p-2 bg-[#F5F5F0] rounded-lg border-none text-sm focus:ring-2 focus:ring-cyan-500"
                      />
                      <button
                        type="button"
                        onClick={() => setFormData({
                          ...formData,
                          pauseHistory: formData.pauseHistory.filter((_, idx) => idx !== i)
                        })}
                        className="p-2 text-red-400 hover:bg-red-50 rounded-lg"
                        title="刪除這筆紀錄"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
                )}

                {/* Social Accounts Section */}
                <div className="space-y-4">
                  <div className="flex justify-between items-center">
                    <label className="text-sm font-medium text-gray-700">社群帳號資料</label>
                    <button 
                      type="button"
                      onClick={handleAddAccount}
                      className="text-sm text-[#5A5A40] font-bold flex items-center hover:underline"
                    >
                      <Plus size={16} className="mr-1" /> 新增帳號
                    </button>
                  </div>

                  {formData.socialAccounts.map((acc, idx) => (
                    <div key={idx} className="grid grid-cols-1 md:grid-cols-3 gap-4 p-4 bg-[#F5F5F0] rounded-2xl relative">
                      {formData.socialAccounts.length > 1 && (
                        <button 
                          type="button"
                          onClick={() => handleRemoveAccount(idx)}
                          className="absolute -top-2 -right-2 bg-red-500 text-white p-1 rounded-full shadow-md"
                        >
                          <X size={12} />
                        </button>
                      )}
                      <div>
                        <select 
                          value={acc.platform}
                          onChange={(e) => handleAccountChange(idx, 'platform', e.target.value)}
                          className="w-full p-2 bg-white rounded-lg border-none text-sm"
                        >
                          <option value="IG">Instagram</option>
                          <option value="FB">Facebook</option>
                          <option value="TikTok">TikTok</option>
                          <option value="YouTube">YouTube</option>
                          <option value="LINE">LINE</option>
                        </select>
                      </div>
                      <div>
                        <input 
                          type="text" 
                          placeholder="帳號"
                          value={acc.username}
                          onChange={(e) => handleAccountChange(idx, 'username', e.target.value)}
                          className="w-full p-2 bg-white rounded-lg border-none text-sm"
                        />
                      </div>
                      <div className="relative">
                        <input 
                          type={visibleFormPasswords[idx] ? "text" : "password"} 
                          placeholder="密碼"
                          value={acc.password}
                          onChange={(e) => handleAccountChange(idx, 'password', e.target.value)}
                          className="w-full p-2 pr-8 bg-white rounded-lg border-none text-sm"
                        />
                        <button
                          type="button"
                          onClick={() => setVisibleFormPasswords(prev => ({ ...prev, [idx]: !prev[idx] }))}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-[#5A5A40]"
                        >
                          {visibleFormPasswords[idx] ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Posting Habits Section */}
                <div className="space-y-4">
                  <div className="flex justify-between items-center">
                    <label className="text-sm font-medium text-gray-700">發布習慣設定 (預設排程提示)</label>
                    <button 
                      type="button"
                      onClick={handleAddHabit}
                      className="text-sm text-orange-600 font-bold flex items-center hover:underline"
                    >
                      <Plus size={16} className="mr-1" /> 新增發布習慣
                    </button>
                  </div>

                  {formData.postingHabits?.map((habit, idx) => (
                    <div key={idx} className="p-6 bg-orange-50 rounded-2xl relative border border-orange-100 space-y-4">
                      <button 
                        type="button"
                        onClick={() => handleRemoveHabit(idx)}
                        className="absolute -top-2 -right-2 bg-red-500 text-white p-1 rounded-full shadow-md"
                      >
                        <X size={12} />
                      </button>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                        <div>
                          <label className="block text-xs font-bold text-orange-800 mb-2 uppercase tracking-wider">發布星期</label>
                          <div className="flex flex-wrap gap-2">
                            {weekDays.map((day, dIdx) => (
                              <button
                                key={day}
                                type="button"
                                onClick={() => toggleDay(idx, dIdx)}
                                className={cn(
                                  "w-8 h-8 rounded-lg text-xs font-bold transition-all",
                                  habit.daysOfWeek.includes(dIdx) ? "bg-orange-600 text-white" : "bg-white text-orange-300 border border-orange-100"
                                )}
                              >
                                {day}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div>
                          <label className="block text-xs font-bold text-orange-800 mb-2 uppercase tracking-wider">發布時間</label>
                          <input 
                            type="time" 
                            value={habit.time}
                            onChange={(e) => handleHabitChange(idx, 'time', e.target.value)}
                            className="w-full p-2 bg-white rounded-lg border-none text-sm"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                        <div>
                          <label className="block text-xs font-bold text-orange-800 mb-2 uppercase tracking-wider">合作內容</label>
                          <div className="flex gap-2">
                            {['video', 'post'].map(type => (
                              <button
                                key={type}
                                type="button"
                                onClick={() => toggleContentType(idx, type)}
                                className={cn(
                                  "px-3 py-1 rounded-lg text-xs font-bold transition-all",
                                  habit.contentTypes.includes(type) ? "bg-orange-600 text-white" : "bg-white text-orange-300 border border-orange-100"
                                )}
                              >
                                {type === 'post' ? '貼文' : '短影音'}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div>
                          <label className="block text-xs font-bold text-orange-800 mb-2 uppercase tracking-wider">發布平台</label>
                          <div className="flex flex-wrap gap-2">
                            {['IG', 'FB', 'TikTok', 'YT'].map(p => (
                              <button
                                key={p}
                                type="button"
                                onClick={() => togglePlatform(idx, p)}
                                className={cn(
                                  "px-3 py-1 rounded-lg text-xs font-bold transition-all",
                                  habit.platforms.includes(p) ? "bg-orange-600 text-white" : "bg-white text-orange-300 border border-orange-100"
                                )}
                              >
                                {p}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                {/* 新增時只顯示必要欄位。收起來的都是「管理與歷史」類（雲端資料夾、藏鏡人、
                    合約片數變更紀錄、每週節奏、不列入統計、冷凍期），新客戶當下不可能有。
                    ⚠️ 社群帳密／發布平台／發布習慣／第一支上片時間刻意**不收起來** ——
                    它們不強制填，但要讓建檔的人看得到自己還缺什麼、好去跟客戶要。 */}
                {!editingVendor && !showAllFields && (
                  <button
                    type="button"
                    onClick={() => setShowAllFields(true)}
                    className="w-full flex items-center justify-center gap-2 p-3 rounded-2xl border border-dashed border-gray-300 text-sm text-gray-500 hover:border-[#5A5A40]/40 hover:text-[#5A5A40]"
                  >
                    <ChevronDown size={16} />
                    其他設定（雲端資料夾、藏鏡人、冷凍期、不列入統計…）
                  </button>
                )}

                <div className="flex justify-end space-x-4 pt-4">
                  <button
                    type="button"
                    onClick={() => setIsModalOpen(false)}
                    className="px-6 py-2 text-gray-500 font-medium"
                  >
                    取消
                  </button>
                  <button 
                    type="submit"
                    className="bg-[#5A5A40] text-white px-8 py-2 rounded-xl font-bold shadow-lg"
                  >
                    儲存資料
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}
      {/* Pause (冷凍期) Modal */}
      {pauseModalVendor && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-3xl w-full max-w-sm shadow-2xl overflow-hidden">
            <div className="p-6 border-b border-gray-100 flex justify-between items-center bg-cyan-50/50">
              <h3 className="text-xl font-bold serif text-cyan-700 flex items-center">
                <Snowflake size={20} className="mr-2" /> 設為冷凍中
              </h3>
              <button onClick={() => setPauseModalVendor(null)} className="p-2 hover:bg-white rounded-full transition-colors">
                <X size={20} />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <p className="text-sm text-gray-600">
                <span className="font-bold">{pauseModalVendor.name}</span> 進入冷凍期，冷凍區間涵蓋到的月份，該月目標與欠片統計都會排除這家廠商，但排片選單仍可正常使用。
              </p>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">冷凍起始日期</label>
                <input
                  type="date"
                  value={pauseFromInput}
                  onChange={(e) => setPauseFromInput(e.target.value)}
                  className="w-full p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-cyan-500"
                />
                <p className="text-xs text-gray-400 mt-1">可以填之前的日期回溯（例如本來就從 6/1 開始沒合作），系統會用這個日期判斷哪些月份要排除統計。</p>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">預計恢復日期（選填）</label>
                <input
                  type="date"
                  value={pauseUntilInput}
                  onChange={(e) => setPauseUntilInput(e.target.value)}
                  className="w-full p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-cyan-500"
                />
                <p className="text-xs text-gray-400 mt-1">留空的話就是無限期冷凍，之後要手動按「恢復合作」。日期一到系統會自動視為恢復，不用再手動處理。</p>
              </div>
              {pauseModalVendor.pauseHistory && pauseModalVendor.pauseHistory.length > 0 && (
                <div className="bg-gray-50 rounded-xl p-3 space-y-1">
                  <p className="text-xs font-bold text-gray-500">歷次冷凍紀錄</p>
                  {pauseModalVendor.pauseHistory.map((rec, i) => (
                    <p key={i} className="text-xs text-gray-600">
                      {rec.from} ～ {rec.until || '（尚未恢復）'}
                    </p>
                  ))}
                </div>
              )}
              <div className="flex justify-end space-x-3 pt-2">
                <button
                  onClick={() => setPauseModalVendor(null)}
                  className="px-6 py-2 text-gray-500 font-medium"
                >
                  取消
                </button>
                <button
                  onClick={handleConfirmPause}
                  className="bg-cyan-600 text-white px-6 py-2 rounded-xl font-bold shadow-lg hover:bg-cyan-700"
                >
                  確定冷凍
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {endModalVendor && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-3xl w-full max-w-sm shadow-2xl overflow-hidden">
            <div className="p-6 border-b border-gray-100 flex justify-between items-center bg-red-50/50">
              <h3 className="text-xl font-bold serif text-red-600 flex items-center">
                <PowerOff size={20} className="mr-2" /> 終止合作
              </h3>
              <button onClick={() => setEndModalVendor(null)} className="p-2 hover:bg-white rounded-full transition-colors">
                <X size={20} />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <p className="text-sm text-gray-600">
                終止與 <span className="font-bold">{endModalVendor.name}</span> 的合作。資料會保留，排片選單不再出現這家廠商。
              </p>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">終止合作日期</label>
                <input
                  type="date"
                  value={endedAtInput}
                  onChange={(e) => setEndedAtInput(e.target.value)}
                  className="w-full p-3 bg-[#F5F5F0] rounded-xl border-none focus:ring-2 focus:ring-red-400"
                />
                <p className="text-xs text-gray-400 mt-1">
                  這個日期所屬的月份（含）起不再累計新目標與欠片。可以填之前的日期回溯。
                </p>
              </div>
              <div className="bg-amber-50 border border-amber-100 rounded-xl p-3">
                <p className="text-xs text-amber-800">
                  既有欠片不會消失：拍攝進度頁會繼續顯示這家廠商，之後補拍補發的影音一樣會沖銷欠片，等欠片清到 0 才會自動從清單消失。
                </p>
              </div>
              <div className="flex justify-end space-x-3 pt-2">
                <button
                  onClick={() => setEndModalVendor(null)}
                  className="px-6 py-2 text-gray-500 font-medium"
                >
                  取消
                </button>
                <button
                  onClick={handleConfirmEnd}
                  className="bg-red-500 text-white px-6 py-2 rounded-xl font-bold shadow-lg hover:bg-red-600"
                >
                  確定終止
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* 剪輯師管理：外包／內部、離職改派（2026-10-21） */}
      {isEditorModalOpen && <EditorRosterModal editors={editors} canManage={isManagerRole} onClose={() => setIsEditorModalOpen(false)} />}
    </div>
  );
}
