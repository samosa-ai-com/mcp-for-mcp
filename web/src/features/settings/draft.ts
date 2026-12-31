import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

export const SettingsDraftContext = createContext<Map<string, unknown> | null>(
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
    store?.has(key) ? (store.get(key) as T) : initialRef.current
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
      store?.set(key, resolved);
      setValue(resolved);
    },
    [store, key]
  );

  return [value, setDraftValue];
}
