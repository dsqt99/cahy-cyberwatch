import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bell,
  CheckCheck,
  CheckCircle2,
  Info,
  Settings,
  XCircle,
} from "lucide-react";
import {
  fetchNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type NotificationItem,
  type NotificationLevel,
} from "@/lib/api/notifications";
import { formatDateTimeVi } from "./types";

interface NotificationBellProps {
  isAdmin: boolean;
  onOpenSettings: () => void;
}

function getLevelMeta(level: NotificationLevel) {
  switch (level) {
    case "error":
      return { icon: XCircle, color: "text-rose-500", bg: "bg-rose-500/10" };
    case "warning":
      return { icon: AlertTriangle, color: "text-amber-500", bg: "bg-amber-500/10" };
    case "success":
      return { icon: CheckCircle2, color: "text-emerald-500", bg: "bg-emerald-500/10" };
    default:
      return { icon: Info, color: "text-sky-500", bg: "bg-sky-500/10" };
  }
}

const NotificationBell: React.FC<NotificationBellProps> = ({ isAdmin, onOpenSettings }) => {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const loadNotifications = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetchNotifications(25);
      setItems(Array.isArray(res.data) ? res.data : []);
      setUnreadCount(Number(res.unreadCount || 0));
    } catch {
      // Keep silent if backend is temporarily unreachable
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadNotifications();
    const timer = window.setInterval(loadNotifications, 60000);
    const onRefresh = () => loadNotifications();
    window.addEventListener("cahy-notifications-updated", onRefresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("cahy-notifications-updated", onRefresh);
    };
  }, [loadNotifications]);

  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [open]);

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next) loadNotifications();
  };

  const handleMarkOne = async (item: NotificationItem) => {
    if (item.is_read) return;
    setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, is_read: true } : x)));
    setUnreadCount((c) => Math.max(0, c - 1));
    await markNotificationRead(item.id).catch(() => {});
  };

  const handleMarkAll = async () => {
    if (unreadCount === 0) return;
    setItems((prev) => prev.map((x) => ({ ...x, is_read: true })));
    setUnreadCount(0);
    await markAllNotificationsRead().catch(() => {});
  };

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={handleToggle}
        aria-label="Thông báo hệ thống"
        aria-expanded={open}
        title="Thông báo hệ thống"
        className="relative h-8 w-8 rounded-xl flex items-center justify-center liquid-pill text-muted-foreground hover:text-foreground tactile-press"
      >
        <Bell className="w-4 h-4" strokeWidth={1.75} />
        {unreadCount > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold flex items-center justify-center shadow-sm">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-[340px] sm:w-[380px] max-w-[calc(100vw-24px)] rounded-2xl border border-white/75 dark:border-white/15 bg-popover/95 backdrop-blur-2xl shadow-2xl z-50 overflow-hidden">
          <div className="px-4 py-3 border-b border-border/60 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-foreground">Thông báo</span>
              {unreadCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-primary/15 text-primary">
                  {unreadCount} mới
                </span>
              )}
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAll}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                Đọc tất cả
              </button>
            )}
          </div>

          <div className="max-h-[360px] overflow-y-auto divide-y divide-border/40">
            {loading && items.length === 0 ? (
              <div className="p-8 text-center text-xs text-muted-foreground">Đang tải thông báo...</div>
            ) : items.length === 0 ? (
              <div className="p-8 text-center space-y-1.5">
                <Bell className="w-7 h-7 mx-auto text-muted-foreground/40" strokeWidth={1.5} />
                <p className="text-xs font-medium text-foreground">Chưa có thông báo mới</p>
                <p className="text-[11px] text-muted-foreground">
                  Cảnh báo hệ thống, checkpoint Facebook và tin nổi bật sẽ hiển thị tại đây.
                </p>
              </div>
            ) : (
              items.map((item) => {
                const meta = getLevelMeta(item.level);
                const Icon = meta.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleMarkOne(item)}
                    className={`w-full text-left px-4 py-3 flex items-start gap-3 transition-colors hover:bg-muted/50 ${
                      item.is_read ? "opacity-75" : "bg-primary/[0.04]"
                    }`}
                  >
                    <div className={`w-7 h-7 rounded-lg ${meta.bg} flex items-center justify-center shrink-0 mt-0.5`}>
                      <Icon className={`w-4 h-4 ${meta.color}`} strokeWidth={1.75} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-xs font-semibold text-foreground leading-snug">{item.title}</p>
                        {!item.is_read && <span className="w-2 h-2 rounded-full bg-primary shrink-0 mt-1" />}
                      </div>
                      <p className="text-[11px] text-muted-foreground mt-0.5 line-clamp-2 leading-relaxed">
                        {item.message}
                      </p>
                      <span className="block text-[10px] text-muted-foreground/80 mt-1">
                        {formatDateTimeVi(item.created_at)}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {isAdmin && (
            <div className="px-4 py-2.5 border-t border-border/60 bg-muted/20 flex items-center justify-between">
              <span className="text-[11px] text-muted-foreground">Kênh Telegram & Email</span>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings();
                }}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <Settings className="w-3.5 h-3.5" />
                Cài đặt thông báo
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default NotificationBell;
