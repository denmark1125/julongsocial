import type { Editor } from '../types';
import { assignableEditors, editorLabel } from '../lib/editorRoster';

/**
 * 剪輯師下拉的選項：分「外包」「內部」兩組，離職的不列（目前選中的例外）。2026-10-21。
 * `includeLeft`：查歷史用（例如匯出某人的紀錄），離職的也列。
 */
export default function EditorOptions({ editors, currentId, exclude, includeLeft, prefer }: {
  editors: Editor[];
  currentId?: string;
  exclude?: string;
  includeLeft?: boolean;
  /** 這家 IP 負責的剪輯師（2026-11-30 一個 IP 多位剪輯師）：排在最前面一組「負責這個 IP」，其他人照舊分外包／內部 */
  prefer?: string[];
}) {
  const list = includeLeft ? editors.map(e => ({ ...e, leftAt: undefined, _left: !!e.leftAt })) : editors;
  const { external, internal } = assignableEditors(list as Editor[], currentId);
  const label = (e: Editor & { _left?: boolean }) => e._left ? `${e.name}（已離職）` : editorLabel(e);
  const preferSet = new Set(prefer || []);
  const opts = (xs: Editor[]) => xs.filter(e => e.id !== exclude).map(e => <option key={e.id} value={e.id}>{label(e)}</option>);
  const top = [...external, ...internal].filter(e => preferSet.has(e.id!) && e.id !== exclude);
  const rest = (xs: Editor[]) => xs.filter(e => !preferSet.has(e.id!));
  return (
    <>
      {top.length > 0 && <optgroup label="負責這個 IP">{opts(top)}</optgroup>}
      {rest(external).length > 0 && <optgroup label={top.length ? '其他外包' : '外包'}>{opts(rest(external))}</optgroup>}
      {rest(internal).length > 0 && <optgroup label={top.length ? '其他內部' : '內部'}>{opts(rest(internal))}</optgroup>}
    </>
  );
}
