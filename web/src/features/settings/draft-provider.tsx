import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { SettingsDraftContext, type SettingsDraftStore } from "./draft";

export function SettingsDraftProvider({ children }: { children: ReactNode }) {
  const valuesRef = useRef<Map<string, unknown>>(new Map());
  const [dirtyKeys, setDirtyKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const setKeyDirty = useCallback((key: string, dirty: boolean) => {
    setDirtyKeys((prev) => {
      if (prev.has(key) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const clearDraftKey = useCallback((key: string) => {
    valuesRef.current.delete(key);
    setDirtyKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const store = useMemo<SettingsDraftStore>(
    () => ({
      values: valuesRef.current,
      dirtyKeys,
      setKeyDirty,
      clearDraftKey,
    }),
    [dirtyKeys, setKeyDirty, clearDraftKey]
  );

  return (
    <SettingsDraftContext.Provider value={store}>
      {children}
    </SettingsDraftContext.Provider>
  );
}
