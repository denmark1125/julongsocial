import type { Editor, Vendor } from '../types';
import { vendorEditorIds } from '../lib/editorRoster';

/**
 * 認領雲端毛片／上傳毛片／新增素材時的提醒（2026-11-30 使用者：不強制，但要提醒安排剪輯師，可以先預設帶入）。
 * 只在這家 IP 有兩位以上負責剪輯師、而且目前是跟著預設那位時出現 —— 只有一位的 IP 沒什麼好選的，不吵。
 */
export default function EditorPickHint({ vendor, editors, chosenId, internal }: {
  vendor: Pick<Vendor, 'editorId' | 'editorIds'> | undefined;
  editors: Editor[];
  /** 目前選的剪輯師；空字串＝跟著 IP 預設 */
  chosenId: string;
  internal?: boolean;
}) {
  const ids = vendorEditorIds(vendor);
  if (internal || ids.length < 2) return null;
  if (chosenId && chosenId !== vendor?.editorId) return null;
  const name = (id: string) => editors.find(e => e.id === id)?.name || '?';
  return (
    <p className="text-xs text-amber-700 mt-1">
      這個 IP 有 {ids.map(name).join('、')} 負責，目前給預設的{name(vendor!.editorId!)}；要給別人請在這裡選
    </p>
  );
}
