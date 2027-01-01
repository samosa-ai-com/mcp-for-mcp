import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

export interface SettingsDraftStore {
  values: Map<string, unknown>;
  dirtyKeys: ReadonlySet<string>;
  setKeyDirty: (key: string, dirty: boolean) => void;
  clearDraftKey: (key: string) => void;
}

export const SettingsDraftContext = createContext<SettingsDraftStore | null>(
  null
);

/**
 * Keeps a form field's value while the user switches between Settings
 * sections, without keeping the closed section mounted.
 */
export function useSettingsDraftState<T>(
  key: string,
  initial: T
): [T, Dispatch<SetStateAction<T>>] {
  const store = useContext(SettingsDraftContext);
  const initialRef = useRef(initial);
  const [value, setValue] = useState<T>(() =>
    store?.values.has(key) ? (store.values.get(key) as T) : initialRef.current
  );
  const valueRef = useRef(value);
  valueRef.current = value;

  const setDraftValue = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      const resolved =
        typeof next === "function"
          ? (next as (previous: T) => T)(valueRef.current)
          : next;
      valueRef.current = resolved;
      store?.values.set(key, resolved);
      setValue(resolved);
    },
    [store, key]
  );

  return [value, setDraftValue];
}

const NOOP = () => {};

export function useSettingsDraftMeta() {
  const store = useContext(SettingsDraftContext);
  return {
    dirtyKeys: store?.dirtyKeys ?? null,
    hasDirtyDraft: Boolean(store && store.dirtyKeys.size > 0),
    setKeyDirty: store?.setKeyDirty ?? NOOP,
    clearDraftKey: store?.clearDraftKey ?? NOOP,
  };
}
