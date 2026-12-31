import { useRef, type ReactNode } from "react";
import { SettingsDraftContext } from "./draft";

export function SettingsDraftProvider({ children }: { children: ReactNode }) {
  const storeRef = useRef<Map<string, unknown>>(new Map());
  return (
    <SettingsDraftContext.Provider value={storeRef.current}>
      {children}
    </SettingsDraftContext.Provider>
  );
}
