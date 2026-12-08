"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

export function PreparingDownloads() {
  const router = useRouter();
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [router]);
  return (
    <p role="status" className="mt-4">
      Preparing your signed PDFs…
    </p>
  );
}
