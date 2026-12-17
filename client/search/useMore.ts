import { useEffect, useEffectEvent, useRef } from "react";

// Observe one list at a time. Auto-expanding a group in All would keep
// pushing the following groups out of reach. Keep the button for keyboard
// users, retries and short batches that never leave the viewport.
export function useMore(enabled: boolean, load: () => void, nested = false) {
  const trigger = useRef<HTMLButtonElement>(null);
  const onVisible = useEffectEvent(load);
  useEffect(() => {
    const target = trigger.current;
    if (!enabled || !target || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) onVisible();
    }, { root: nested ? target.closest('[role="listbox"]') : null, rootMargin: "0px 0px 180px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [enabled, nested]);
  return trigger;
}
