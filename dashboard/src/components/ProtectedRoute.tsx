import { useEffect, useState } from "react";
import { Outlet } from "react-router-dom";
import { onAuthChange, syncSessionToStorage } from "@/lib/supabase";

/**
 * Public web monitoring wrapper:
 * - Everyone visiting the domain can view read-only monitoring dashboards immediately.
 * - Authenticated Admin sessions unlock management & operational controls.
 */
const ProtectedRoute = () => {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let active = true;

    const check = async () => {
      await syncSessionToStorage();
      if (active) setReady(true);
    };

    void check();

    const unsubAuth = onAuthChange(() => {
      void syncSessionToStorage();
    });

    return () => {
      active = false;
      unsubAuth();
    };
  }, []);

  if (!ready) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-background text-foreground p-6">
        <div className="w-full max-w-sm surface-panel p-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-muted animate-pulse" />
            <div className="space-y-2 flex-1">
              <div className="h-3.5 w-36 rounded bg-muted animate-pulse" />
              <div className="h-2.5 w-48 rounded bg-muted animate-pulse" />
            </div>
          </div>
          <div className="h-2 w-full rounded bg-muted animate-pulse" />
          <p className="text-xs font-mono text-muted-foreground">
            Đang khởi tạo CAHY CyberWatch...
          </p>
        </div>
      </div>
    );
  }

  return <Outlet />;
};

export default ProtectedRoute;
