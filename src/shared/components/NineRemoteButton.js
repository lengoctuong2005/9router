"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import NineRemotePromoModal from "./NineRemotePromoModal";

export default function NineRemoteButton() {
  const [isOpen, setIsOpen] = useState(false);
  const [alertCount, setAlertCount] = useState(0);
  const stoppedRef = useRef(false);
  const timerRef = useRef(null);
  const mountedRef = useRef(true);

  const poll = useCallback(async () => {
    if (stoppedRef.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    try {
      const res = await fetch("/api/native-agents/remote", { cache: "no-store" });
      if (res.status === 401 || res.status === 403) {
        stoppedRef.current = true;
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
        return;
      }
      if (!res.ok || !mountedRef.current) return;
      const data = await res.json();
      if (!mountedRef.current) return;
      const openAlerts = Array.isArray(data?.alerts) ? data.alerts.length : 0;
      setAlertCount(openAlerts);
    } catch {}
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    Promise.resolve().then(poll);
    timerRef.current = setInterval(poll, 15000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mountedRef.current = false;
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [poll]);

  return (
    <>
      <button
        onClick={() => setIsOpen(true)}
        className="relative flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-all text-text-muted hover:text-text-main hover:bg-black/5 dark:hover:bg-white/5"
        title="9Remote Command & Alert Center"
      >
        <span className="material-symbols-outlined text-[18px]">computer</span>
        <span className="text-xs font-medium">Remote</span>
        {alertCount > 0 && (
          <span
            aria-label={`${alertCount} pending remote alerts`}
            className="min-w-[18px] h-[18px] px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center leading-none"
          >
            {alertCount > 9 ? "9+" : alertCount}
          </span>
        )}
      </button>

      <NineRemotePromoModal
        isOpen={isOpen}
        onClose={() => {
          setIsOpen(false);
          poll();
        }}
      />
    </>
  );
}
