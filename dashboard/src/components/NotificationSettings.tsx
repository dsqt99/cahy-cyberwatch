import React, { useEffect, useState } from "react";
import {
  Bell,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  Loader2,
  Mail,
  Save,
  Send,
  ShieldAlert,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  fetchNotificationSettings,
  saveNotificationSettings,
  testTelegramNotification,
  type NotificationEventsConfig,
  type NotificationSettingsData,
} from "@/lib/api/notifications";

const DEFAULT_EVENTS: NotificationEventsConfig = {
  fb_checkpoint: true,
  hot_negative: true,
  warmup_status: false,
  system_error: true,
};

const EVENT_OPTIONS: { key: keyof NotificationEventsConfig; label: string; desc: string }[] = [
  {
    key: "fb_checkpoint",
    label: "Mất phiên / Checkpoint Facebook",
    desc: "Cảnh báo ngay khi cookie fb-hungyen-main hết hạn hoặc yêu cầu xác minh",
  },
  {
    key: "hot_negative",
    label: "Bài viết Tiêu cực / Phản động nổi bật",
    desc: "Thông báo nhanh khi phát hiện tin xấu độc mới cần theo dõi",
  },
  {
    key: "warmup_status",
    label: "Kết quả nuôi phiên Facebook hàng ngày",
    desc: "Gửi tóm tắt sau mỗi phiên chạy tự động của luồng 08",
  },
  {
    key: "system_error",
    label: "Lỗi hệ thống & Workflow n8n",
    desc: "Thông báo khi FoxProfile, Agent hoặc workflow gặp sự cố",
  },
];

const NotificationSettings: React.FC = () => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [showToken, setShowToken] = useState(false);

  const [telegramEnabled, setTelegramEnabled] = useState(false);
  const [chatId, setChatId] = useState("");
  const [botToken, setBotToken] = useState("");
  const [savedTokenMeta, setSavedTokenMeta] = useState<{ has: boolean; masked: string }>({
    has: false,
    masked: "",
  });
  const [events, setEvents] = useState<NotificationEventsConfig>(DEFAULT_EVENTS);

  const applyData = (data: NotificationSettingsData) => {
    setTelegramEnabled(Boolean(data.telegram?.enabled));
    setChatId(data.telegram?.chat_id || "");
    setSavedTokenMeta({
      has: Boolean(data.telegram?.has_bot_token),
      masked: data.telegram?.bot_token_masked || "",
    });
    setBotToken("");
    setEvents({ ...DEFAULT_EVENTS, ...(data.events || {}) });
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchNotificationSettings()
      .then((data) => {
        if (active) applyData(data);
      })
      .catch((err: unknown) => {
        if (active) {
          toast.error(err instanceof Error ? err.message : "Không thể tải cấu hình thông báo.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSave = async () => {
    setSaving(true);
    try {
      const updated = await saveNotificationSettings({
        telegram: {
          enabled: telegramEnabled,
          chat_id: chatId.trim(),
          ...(botToken.trim() ? { bot_token: botToken.trim() } : {}),
        },
        events,
      });
      applyData(updated);
      toast.success("Đã lưu cấu hình thông báo.");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Lưu cấu hình thất bại.");
    } finally {
      setSaving(false);
    }
  };

  const handleTestTelegram = async () => {
    if (!chatId.trim()) {
      toast.error("Vui lòng nhập Telegram Chat ID trước khi gửi thử.");
      return;
    }
    if (!botToken.trim() && !savedTokenMeta.has) {
      toast.error("Vui lòng nhập Telegram Bot Token trước khi gửi thử.");
      return;
    }
    setTesting(true);
    try {
      const res = await testTelegramNotification({
        bot_token: botToken.trim() || undefined,
        chat_id: chatId.trim(),
      });
      toast.success(res.message || "Đã gửi tin nhắn kiểm tra tới Telegram.");
      window.dispatchEvent(new CustomEvent("cahy-notifications-updated"));
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Gửi thử Telegram thất bại.");
    } finally {
      setTesting(false);
    }
  };

  if (loading) {
    return (
      <div className="surface-panel rounded-2xl p-10 flex items-center justify-center gap-2.5 text-sm text-muted-foreground">
        <Loader2 className="w-4 h-4 animate-spin text-primary" />
        Đang tải cấu hình thông báo...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Telegram Channel Card (Active / Configurable) */}
        <section className="xl:col-span-7 surface-panel rounded-2xl p-5 sm:p-6 space-y-5">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-sky-500/15 border border-sky-500/25 flex items-center justify-center shrink-0">
                <Send className="w-5 h-5 text-sky-600 dark:text-sky-400" strokeWidth={1.75} />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-base font-semibold text-foreground">Kết nối Telegram Bot</h2>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                      telegramEnabled
                        ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25"
                        : "bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/20"
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${telegramEnabled ? "bg-emerald-500" : "bg-slate-400"}`}
                    />
                    {telegramEnabled ? "Đang bật" : "Đang tắt"}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Nhận cảnh báo tức thời về nhóm hoặc tài khoản Telegram của quản trị viên.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <Switch
                checked={telegramEnabled}
                onCheckedChange={setTelegramEnabled}
                aria-label="Bật tắt thông báo Telegram"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground" htmlFor="tg-bot-token">
                Bot Token
              </label>
              <div className="relative">
                <Input
                  id="tg-bot-token"
                  type={showToken ? "text" : "password"}
                  value={botToken}
                  onChange={(e) => setBotToken(e.target.value)}
                  placeholder={
                    savedTokenMeta.has ? `Đã lưu (${savedTokenMeta.masked}) — nhập mới để thay` : "123456789:AAH..."
                  }
                  className="pr-9 rounded-xl bg-background/60"
                  autoComplete="off"
                />
                <button
                  type="button"
                  onClick={() => setShowToken((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  aria-label={showToken ? "Ẩn token" : "Hiện token"}
                >
                  {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Tạo bot và lấy token từ <code className="text-foreground">@BotFather</code>.
              </p>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground" htmlFor="tg-chat-id">
                Chat ID / Group ID
              </label>
              <Input
                id="tg-chat-id"
                type="text"
                value={chatId}
                onChange={(e) => setChatId(e.target.value)}
                placeholder="Ví dụ: -5335154740"
                className="rounded-xl bg-background/60"
              />
              <p className="text-[11px] text-muted-foreground">
                Thêm bot vào nhóm nhận tin, sau đó nhập ID nhóm (có dấu <code className="text-foreground">-</code>).
              </p>
            </div>
          </div>

          <div className="pt-2 border-t border-border/50 space-y-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <Bell className="w-3.5 h-3.5 text-primary" />
              Sự kiện kích hoạt thông báo
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {EVENT_OPTIONS.map((item) => (
                <label
                  key={item.key}
                  className="flex items-start justify-between gap-3 p-3 rounded-xl border border-border/60 bg-background/40 hover:bg-background/70 transition-colors cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-foreground">{item.label}</div>
                    <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">{item.desc}</p>
                  </div>
                  <Switch
                    checked={events[item.key]}
                    onCheckedChange={(checked) => setEvents((prev) => ({ ...prev, [item.key]: checked }))}
                  />
                </label>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-border/50">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              {savedTokenMeta.has && chatId.trim() ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                  <span>Đã cấu hình thông tin Telegram trong cơ sở dữ liệu</span>
                </>
              ) : (
                <>
                  <ShieldAlert className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                  <span>Chưa đầy đủ Bot Token hoặc Chat ID</span>
                </>
              )}
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleTestTelegram}
                disabled={testing || saving}
                className="rounded-xl"
              >
                {testing ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Send className="w-3.5 h-3.5 mr-1.5" />}
                Gửi thử Telegram
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handleSave}
                disabled={saving || testing}
                className="rounded-xl"
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Save className="w-3.5 h-3.5 mr-1.5" />}
                Lưu cấu hình
              </Button>
            </div>
          </div>
        </section>

        {/* Email Channel Card (In Development) */}
        <section className="xl:col-span-5 surface-panel rounded-2xl p-5 sm:p-6 flex flex-col justify-between gap-5">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/25 flex items-center justify-center shrink-0">
                  <Mail className="w-5 h-5 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-base font-semibold text-foreground">Thông báo qua Email</h2>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                      <Clock className="w-3 h-3" />
                      Đang phát triển
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Gửi báo cáo định kỳ và cảnh báo khẩn qua SMTP / Gmail cơ quan.
                  </p>
                </div>
              </div>
              <Switch checked={false} disabled aria-label="Thông báo Email đang phát triển" />
            </div>

            <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3.5 text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
              Kênh gửi cảnh báo qua <strong>Email (SMTP / OAuth)</strong> hiện đang được phát triển và sẽ sớm mở khóa
              trong phiên bản tiếp theo. Hiện tại vui lòng sử dụng kênh <strong>Telegram Bot</strong> để nhận cảnh báo
              thời gian thực.
            </div>

            <div className="space-y-3 opacity-55 pointer-events-none select-none" aria-disabled="true">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">Máy chủ SMTP</label>
                <Input disabled placeholder="smtp.gmail.com:587" className="rounded-xl" />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">Email người nhận</label>
                <Input disabled placeholder="admin@cahy.gov.vn" className="rounded-xl" />
              </div>
            </div>
          </div>

          <div className="pt-3 border-t border-border/50 flex items-center justify-between text-[11px] text-muted-foreground">
            <span>Trạng thái lộ trình</span>
            <span className="font-medium text-amber-600 dark:text-amber-400">Dự kiến cập nhật tiếp theo</span>
          </div>
        </section>
      </div>
    </div>
  );
};

export default NotificationSettings;
