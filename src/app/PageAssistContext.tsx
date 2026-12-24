import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { AssistLauncherItem } from "@/features/assist/AssistLauncher";

export interface PageAssistRegistration {
  key: string;
  label: string;
  items: AssistLauncherItem[];
}

interface PageAssistContextValue {
  register: (registration: PageAssistRegistration) => void;
  unregister: (key: string) => void;
}

const PageAssistContext = createContext<PageAssistContextValue | null>(null);

/** AppFrame のヘッダーが描く、ページごとの AI の入口を 1 つだけ持つ。 */
export function PageAssistProvider({
  children,
  onChange,
}: {
  children: ReactNode;
  onChange: (registrations: PageAssistRegistration[]) => void;
}) {
  const [registrations, setRegistrations] = useState<Map<string, PageAssistRegistration>>(() => new Map());

  const register = useCallback((registration: PageAssistRegistration) => {
    setRegistrations((current) => {
      const next = new Map(current);
      next.set(registration.key, registration);
      return next;
    });
  }, []);
  const unregister = useCallback((key: string) => {
    setRegistrations((current) => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }, []);

  const ordered = useMemo(() => [...registrations.values()], [registrations]);
  useLayoutEffect(() => onChange(ordered), [onChange, ordered]);
  const value = useMemo(() => ({ register, unregister }), [register, unregister]);
  return <PageAssistContext.Provider value={value}>{children}</PageAssistContext.Provider>;
}

/**
 * 各画面が AppFrame を知らなくても、ページ全体の操作を登録できるようにする。
 * callback は ref を通して常に最新のものを呼ぶ。ヘッダーが描き直すのはメニューに
 * 見える状態が変わったときだけで、ページが closure を作り直すたびではない。
 */
export function usePageAssist(
  key: string,
  label: string,
  items: AssistLauncherItem[],
  active = true,
) {
  const context = useContext(PageAssistContext);
  const latestItems = useRef(items);
  latestItems.current = items;

  const visibleState = JSON.stringify(items.map((item) => ({
    id: item.id,
    label: item.label,
    description: item.description,
    enabled: item.enabled,
    unavailableReason: item.unavailableReason,
    badge: item.badge,
  })));
  const stableItems = useMemo<AssistLauncherItem[]>(() => {
    const visibleItems = JSON.parse(visibleState) as Array<Omit<AssistLauncherItem, "onSelect">>;
    return visibleItems.map((item, index) => ({
      ...item,
      onSelect: () => latestItems.current[index]?.onSelect(),
    }));
  }, [visibleState]);

  useLayoutEffect(() => {
    if (!context || !active) return;
    context.register({ key, label, items: stableItems });
    return () => context.unregister(key);
  }, [active, context, key, label, stableItems]);

  return context !== null;
}
