import { useEffect, useState } from 'react';
import { collection, doc, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import type { EditorFeeRule } from '../types';

/**
 * 讀剪輯師自己的剪輯費（editorFeeRules/{editorId}，12-02）。
 * 'all'＝主管／董事看全部；某個 editorId＝剪輯師只讀自己那一份（規則擋別人的）；null＝不讀。
 */
export function useEditorFeeRules(scope: 'all' | string | null | undefined): Record<string, EditorFeeRule> {
  const [rules, setRules] = useState<Record<string, EditorFeeRule>>({});
  useEffect(() => {
    setRules({});
    if (!scope) return;
    if (scope === 'all') {
      return onSnapshot(collection(db, 'editorFeeRules'),
        s => setRules(Object.fromEntries(s.docs.map(d => [d.id, d.data() as EditorFeeRule]))),
        () => setRules({}));
    }
    return onSnapshot(doc(db, 'editorFeeRules', scope),
      d => setRules(d.exists() ? { [d.id]: d.data() as EditorFeeRule } : {}),
      () => setRules({}));
  }, [scope]);
  return rules;
}
