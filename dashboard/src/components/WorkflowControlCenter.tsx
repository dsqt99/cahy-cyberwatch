import React, { useCallback, useEffect, useState } from "react";
import { Activity, Camera, Settings2 } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ChannelType, Setting, settingsService } from "@/lib/supabase";
import {
  AgentStatusResponse,
  fetchAgentStatus,
  getN8nWebhookBaseSync,
} from "@/lib/api/agent";
import InfrastructureHeader from "@/components/workflow/InfrastructureHeader";
import DispatchTab from "@/components/workflow/DispatchTab";
import N8nServerTab from "@/components/workflow/N8nServerTab";
import AntidetectTab from "@/components/workflow/AntidetectTab";

interface WorkflowControlCenterProps {
  channel: ChannelType;
  userRole: string | null;
}

const WorkflowControlCenter: React.FC<WorkflowControlCenterProps> = ({ channel, userRole }) => {
  const isAdmin = userRole === "admin";

  const [agentStatus, setAgentStatus] = useState<AgentStatusResponse | null>(null);
  const [isRefreshingStatus, setIsRefreshingStatus] = useState(false);
  const [scheduleSettings, setScheduleSettings] = useState<Record<string, string>>({
    comment_run_time: "22:00",
    post_run_time: "07:00",
    news_scan_interval: "60",
    trend_report_time: "23:30",
  });

  const refreshInfrastructure = useCallback(async () => {
    setIsRefreshingStatus(true);
    try {
      const [desk, dbSettings] = await Promise.all([
        fetchAgentStatus(),
        settingsService.getAllSettings(),
      ]);
      setAgentStatus(desk);

      const mapped: Record<string, string> = {};
      dbSettings.forEach((s: Setting) => {
        mapped[s.key_name] = s.setting_value;
      });
      if (Object.keys(mapped).length > 0) {
        setScheduleSettings((prev) => ({ ...prev, ...mapped }));
      }
    } catch (error) {
      console.error("Lỗi tải trạng thái hạ tầng:", error);
    } finally {
      setIsRefreshingStatus(false);
    }
  }, []);

  useEffect(() => {
    void refreshInfrastructure();
    const timer = setInterval(() => {
      void fetchAgentStatus().then((st) => {
        if (st) setAgentStatus(st);
      });
    }, 8000);
    return () => clearInterval(timer);
  }, [refreshInfrastructure]);

  const n8nOrigin = (() => {
    const base = getN8nWebhookBaseSync();
    if (base.startsWith("/")) {
      return typeof window !== "undefined" ? window.location.origin : "http://localhost:5690";
    }
    try {
      return new URL(base).origin;
    } catch {
      return typeof window !== "undefined" ? window.location.origin : "http://localhost:5690";
    }
  })();

  return (
    <div className="space-y-4">
      <InfrastructureHeader
        channel={channel}
        isAdmin={isAdmin}
        n8nOrigin={n8nOrigin}
        agentStatus={agentStatus}
        isRefreshingStatus={isRefreshingStatus}
        onRefresh={() => void refreshInfrastructure()}
      />

      <Tabs defaultValue="monitor" className="w-full">
        <TabsList className="grid w-full grid-cols-1 sm:grid-cols-3 h-auto liquid-pill p-1 rounded-xl">
          <TabsTrigger value="monitor" className="py-2 rounded-lg text-xs font-semibold gap-1.5">
            <Activity className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>Giám sát & Chạy luồng</span>
          </TabsTrigger>
          <TabsTrigger value="antidetect" className="py-2 rounded-lg text-xs font-semibold gap-1.5">
            <Camera className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>Tài khoản FB & Bằng chứng</span>
          </TabsTrigger>
          <TabsTrigger value="setup" className="py-2 rounded-lg text-xs font-semibold gap-1.5">
            <Settings2 className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>Cấu hình & Lịch tự động</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="monitor" className="mt-4 space-y-4">
          <N8nServerTab
            mode="monitor"
            isAdmin={isAdmin}
            hasApiKey={Boolean(agentStatus?.services.n8n.hasApiKey)}
            agentStatus={agentStatus}
            scheduleSettings={scheduleSettings}
            onScheduleSettingsChange={setScheduleSettings}
          />
          <DispatchTab channel={channel} isAdmin={isAdmin} />
        </TabsContent>

        <TabsContent value="antidetect" className="mt-4">
          <AntidetectTab
            isAdmin={isAdmin}
            agentStatus={agentStatus}
            onRefreshInfrastructure={refreshInfrastructure}
          />
        </TabsContent>

        <TabsContent value="setup" className="mt-4">
          <N8nServerTab
            mode="setup"
            isAdmin={isAdmin}
            hasApiKey={Boolean(agentStatus?.services.n8n.hasApiKey)}
            agentStatus={agentStatus}
            scheduleSettings={scheduleSettings}
            onScheduleSettingsChange={setScheduleSettings}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
};

export default WorkflowControlCenter;
