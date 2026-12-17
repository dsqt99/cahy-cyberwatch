import React from "react";
import { Camera, Database, ExternalLink, Layers, RefreshCw, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ChannelType, POSTGRES_DB_INFO } from "@/lib/supabase";
import type { AgentStatusResponse } from "@/lib/api/agent";

interface InfrastructureHeaderProps {
  channel: ChannelType;
  isAdmin: boolean;
  agentStatus: AgentStatusResponse | null;
  isRefreshingStatus: boolean;
  onRefresh: () => void;
}

const InfrastructureHeader: React.FC<InfrastructureHeaderProps> = ({
  channel,
  agentStatus,
  isRefreshingStatus,
  onRefresh,
}) => {
  const foxOnline = Boolean(agentStatus?.services.foxprofile.online);
  const hookOnline = Boolean(agentStatus?.services.webhook.online);
  const hasApiKey = Boolean(agentStatus?.services.n8n.hasApiKey);
  const n8nPublicUrl = String(import.meta.env.VITE_N8N_URL || "").trim();
  const foxPanelUrl = String(import.meta.env.VITE_FOXPROFILE_URL || "").trim();

  const items: {
    label: string;
    icon: typeof Server;
    online: boolean;
    badge: string;
    badgeWarn: boolean;
    value: string;
    href?: string;
  }[] = [
    {
      label: "Máy chủ n8n",
      icon: Server,
      online: true,
      badge: hasApiKey ? "Đã kết nối API" : "Chưa có API Key",
      badgeWarn: !hasApiKey,
      value: (n8nPublicUrl || agentStatus?.services.n8n.url || "n8n:5678").replace(/^https?:\/\//, ""),
      href: n8nPublicUrl || undefined,
    },
    {
      label: "FoxProfile",
      icon: Layers,
      online: foxOnline,
      badge: foxOnline ? "Trực tuyến" : "Ngoại tuyến",
      badgeWarn: !foxOnline,
      value: foxOnline
        ? `${agentStatus?.services.foxprofile.profilesCount || 0} profile · ${agentStatus?.services.foxprofile.runningCount || 0} đang mở`
        : "foxprofile:8010",
      href: foxPanelUrl || undefined,
    },
    {
      label: "Bằng chứng số",
      icon: Camera,
      online: hookOnline,
      badge: hookOnline ? "Sẵn sàng" : "Ngoại tuyến",
      badgeWarn: !hookOnline,
      value: hookOnline
        ? `${(agentStatus?.captureStats.totalSuccess || 0).toLocaleString("vi-VN")} ảnh · ${agentStatus?.captureStats.activeJobs || 0} đang chạy`
        : "cahy_agent:5680",
    },
    {
      label: "Cơ sở dữ liệu",
      icon: Database,
      online: true,
      badge: `Kênh ${channel === "ANTT" ? "ANTT" : "Phản động"}`,
      badgeWarn: false,
      value: POSTGRES_DB_INFO.replace(/^postgresql:\/\//i, ""),
    },
  ];

  return (
    <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
      {items.map(({ label, icon: Icon, badge, badgeWarn, value, href }, idx) => (
        <div
          key={label}
          className="surface-panel px-4 py-3 flex flex-col justify-between gap-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Icon className="w-3.5 h-3.5 text-primary/80 shrink-0" strokeWidth={1.75} />
              <span className="truncate">{label}</span>
            </span>
            <span
              className={`inline-flex items-center gap-1 text-[11px] font-medium shrink-0 ${
                badgeWarn
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-emerald-600 dark:text-emerald-400"
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  badgeWarn ? "bg-amber-500" : "bg-emerald-500"
                }`}
              />
              {badge}
            </span>
          </div>

          <div className="flex items-center justify-between gap-2">
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline tabular-nums truncate"
                title={href}
              >
                <span className="truncate">{value}</span>
                <ExternalLink className="w-3 h-3 shrink-0" strokeWidth={1.75} />
              </a>
            ) : (
              <span className="text-xs font-semibold text-foreground tabular-nums truncate">
                {value}
              </span>
            )}
            {idx === items.length - 1 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={onRefresh}
                disabled={isRefreshingStatus}
                title="Làm mới trạng thái hạ tầng"
                className="h-6 w-6 p-0 shrink-0 text-muted-foreground hover:text-foreground"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isRefreshingStatus ? "animate-spin" : ""}`}
                  strokeWidth={1.75}
                />
              </Button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
};

export default InfrastructureHeader;
