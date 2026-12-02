import { useEffect, useState } from 'react';
import { collection, doc, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import type { EditorFeeRule } from '../types';

/**
 * 讀剪輯師自己的剪輯費（editorFeeRules/{editorId}，12-02）。
 * 'all'＝主管／董事看全部；某個 editorId＝剪輯師只讀自己那一份（規則擋別人的）；null＝不讀。
 * ready＝已經讀到（讀不到或還在讀＝false）。送審要等 ready，不然有自己價錢的人會被當成公司預設。
 */
export function useEditorFeeRules(scope: 'all' | string | null | undefined): { rules: Record<string, EditorFeeRule>; ready: boolean } {
  const [state, setState] = useState<{ rules: Record<string, EditorFeeRule>; ready: boolean }>({ rules: {}, ready: false });
  useEffect(() => {
    setState({ rules: {}, ready: false });
    if (!scope) return;
    const fail = () => setState({ rules: {}, ready: false });
    if (scope === 'all') {
      return onSnapshot(collection(db, 'editorFeeRules'),
        s => setState({ rules: Object.fromEntries(s.docs.map(d => [d.id, d.data() as EditorFeeRule])), ready: true }), fail);
    }
    return onSnapshot(doc(db, 'editorFeeRules', scope),
      d => setState({ rules: d.exists() ? { [d.id]: d.data() as EditorFeeRule } : {}, ready: true }), fail);
  }, [scope]);
  return state;
}
