import { useEffect } from "react";

// One visible open, independent of subsequent renders or live updates.
export function useViewCount(target?: string) {
  useEffect(() => {
    if (!target) return;
    let timer: number;
    function schedule() {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      timer = window.setTimeout(() => {
        document.removeEventListener("visibilitychange", schedule);
        void fetch("/analytics/view", {
          method: "POST",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          keepalive: true,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target }),
        }).catch(() => {});
      }, 350);
    }
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [target]);
}
