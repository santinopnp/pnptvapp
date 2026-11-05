import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { CategoryMenu } from "@/components/DiamondFab/CategoryMenu";

interface CategoryLauncherContextValue {
  open: () => void;
  close: () => void;
  isOpen: boolean;
}

const CategoryLauncherContext = createContext<CategoryLauncherContextValue | null>(null);

/**
 * App-wide provider for the 💎 FAB's category launcher. One singleton menu;
 * any component (FAB, deep link, keyboard shortcut) can trigger via useCategoryLauncher().
 */
export function CategoryLauncherProvider({ children }: { children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const open = useCallback(() => setIsOpen(true), []);
  const close = useCallback(() => setIsOpen(false), []);

  return (
    <CategoryLauncherContext.Provider value={{ open, close, isOpen }}>
      {children}
      <CategoryMenu open={isOpen} onClose={close} />
    </CategoryLauncherContext.Provider>
  );
}

export function useCategoryLauncher(): CategoryLauncherContextValue {
  const ctx = useContext(CategoryLauncherContext);
  if (!ctx) {
    // No-op fallback so components outside the provider don't crash.
    return { open: () => {}, close: () => {}, isOpen: false };
  }
  return ctx;
}
