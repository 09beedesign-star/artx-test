import { ArrowUp } from "lucide-react";

// Only scroll the owning page's content, never the window or navigation rail.
export function scrollPageToTop(element: HTMLElement | null) {
  element?.scrollTo({
    top: 0,
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
  });
}

interface BackToTopButtonProps {
  isDark: boolean;
  onClick: () => void;
}

export default function BackToTopButton({ isDark, onClick }: BackToTopButtonProps) {
  return (
    <button
      type="button"
      aria-label="返回顶部"
      title="返回顶部"
      onClick={onClick}
      className="absolute z-30 inline-flex h-11 w-11 items-center justify-center rounded-full border shadow-lg transition-colors hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-4 motion-reduce:transition-none"
      style={{
        right: "max(24px, env(safe-area-inset-right, 0px))",
        bottom: "max(24px, env(safe-area-inset-bottom, 0px))",
        background: isDark ? "#292929" : "#ffffff",
        color: isDark ? "#f5f5f5" : "#262626",
        borderColor: isDark ? "#444444" : "#e5e5e5",
        cursor: "pointer",
      }}
    >
      <ArrowUp size={20} aria-hidden="true" />
    </button>
  );
}
