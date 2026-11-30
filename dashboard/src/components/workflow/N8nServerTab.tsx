import React, { useCallback, useEffect, useState } from "react";
import { AlertCircle, Clock, Info, RefreshCw, Server, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "sonner";
import { settingsService } from "@/lib/supabase";
import {
  AgentStatusResponse,
  N8nExecutionSummary,
  N8nWorkflowSummary,
  callN8nPublicApiViaAgent,
  getN8nWebhookBaseSync,
} from "@/lib/api/agent";

interface N8nServerTabProps {
  mode: "monitor" | "setup";
  isAdmin: boolean;
  hasApiKey: boolean;
  agentStatus: AgentStatusResponse | null;
  scheduleSettings: Record<string, string>;
  onScheduleSettingsChange: React.Dispatch<React.SetStateAction<Record<string, string>>>;
}

const N8nServerTab: React.FC<N8nServerTabProps> = ({
  mode,
  isAdmin,
  hasApiKey,
  agentStatus,
  scheduleSettings,
  onScheduleSettingsChange,
}) => {
  const [webhookBaseInput, setWebhookBaseInput] = useState<string>(() => getN8nWebhookBaseSync());
  const [isSavingSchedule, setIsSavingSchedule] = useState(false);

  const [n8nApiKeyInput, setN8nApiKeyInput] = useState("");
  const [n8nWorkflows, setN8nWorkflows] = useState<N8nWorkflowSummary[]>([]);
  const [n8nExecutions, setN8nExecutions] = useState<N8nExecutionSummary[]>([]);
  const [n8nApiError, setN8nApiError] = useState("");
  const [isLoadingN8nApi, setIsLoadingN8nApi] = useState(false);
  const [togglingWfId, setTogglingWfId] = useState<string | null>(null);

  const loadN8nServerWorkflows = useCallback(
    async (explicitKey?: string) => {
      setIsLoadingN8nApi(true);
      setN8nApiError("");
      try {
        const keyToUse = explicitKey !== undefined ? explicitKey : n8nApiKeyInput;
        const [wfRes, exRes] = await Promise.all([
          callN8nPublicApiViaAgent<{ data?: N8nWorkflowSummary[] }>({
            endpoint: "/workflows?limit=50",
            method: "GET",
            apiKey: keyToUse || undefined,
          }),
          callN8nPublicApiViaAgent<{ data?: N8nExecutionSummary[] }>({
            endpoint: "/executions?limit=12",
            method: "GET",
            apiKey: keyToUse || undefined,
          }),
        ]);

        if (!wfRes.ok) {
          setN8nApiError(wfRes.error || "Không thể truy vấn n8n Public API.");
          return;
        }
        setN8nWorkflows(Array.isArray(wfRes.data?.data) ? wfRes.data.data : []);
        setN8nExecutions(Array.isArray(exRes.data?.data) ? exRes.data.data : []);
      } finally {
        setIsLoadingN8nApi(false);
      }
    },
    [n8nApiKeyInput]
  );

  useEffect(() => {
    if (mode === "monitor" && hasApiKey && n8nWorkflows.length === 0 && !n8nApiError) {
      void loadN8nServerWorkflows();
    }
  }, [mode, hasApiKey, n8nWorkflows.length, n8nApiError, loadN8nServerWorkflows]);

  const handleSaveSchedule = async () => {
    setIsSavingSchedule(true);
    try {
      const trimmed = webhookBaseInput.trim();
      if (trimmed.startsWith("http") || trimmed.startsWith("/")) {
        const normalized = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
        localStorage.setItem("cahy_n8n_webhook_base", normalized);
        setWebhookBaseInput(normalized);
      }

      await Promise.all([
        settingsService.updateSetting("comment_run_time", scheduleSettings.comment_run_time),
        settingsService.updateSetting("post_run_time", scheduleSettings.post_run_time),
        settingsService.updateSetting("news_scan_interval", scheduleSettings.news_scan_interval),
        settingsService.updateSetting("trend_report_time", scheduleSettings.trend_report_time),
      ]);
      toast.success("Đã lưu cấu hình lịch chạy và endpoint n8n.");
    } catch {
      toast.error("Không thể lưu thiết lập lịch chạy.");
    } finally {
      setIsSavingSchedule(false);
    }
  };

  const handleToggleWorkflow = async (wf: N8nWorkflowSummary) => {
    setTogglingWfId(wf.id);
    const action = wf.active ? "deactivate" : "activate";
    try {
      const res = await callN8nPublicApiViaAgent({
        endpoint: `/workflows/${encodeURIComponent(wf.id)}/${action}`,
        method: "POST",
        apiKey: n8nApiKeyInput || undefined,
      });
      if (!res.ok) {
        toast.error(res.error || "Không thể thay đổi trạng thái workflow.");
        return;
      }
      setN8nWorkflows((prev) =>
        prev.map((item) => (item.id === wf.id ? { ...item, active: !wf.active } : item))
      );
      toast.success(`Đã ${wf.active ? "tạm dừng" : "kích hoạt"} workflow "${wf.name}"`);
    } finally {
      setTogglingWfId(null);
    }
  };

  if (mode === "setup") {
    return (
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="surface-panel p-5 space-y-4 lg:col-span-6">
          <div>
            <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
              <Clock className="w-4 h-4 text-primary" strokeWidth={1.75} />
              <span>Lịch chạy Tự động</span>
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Lưu trực tiếp vào bảng <code className="font-mono text-foreground">settings</code> trên PostgreSQL.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Giờ chạy Auto Comment</label>
              <Input
                type="time"
                value={scheduleSettings.comment_run_time}
                disabled={!isAdmin}
                onChange={(e) =>
                  onScheduleSettingsChange((s) => ({ ...s, comment_run_time: e.target.value }))
                }
                className="h-9 text-xs bg-background/70 tabular-nums"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Giờ đăng bài Phản bác</label>
              <Input
                type="time"
                value={scheduleSettings.post_run_time}
                disabled={!isAdmin}
                onChange={(e) => onScheduleSettingsChange((s) => ({ ...s, post_run_time: e.target.value }))}
                className="h-9 text-xs bg-background/70 tabular-nums"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Chu kỳ quét báo (phút)</label>
              <Input
                type="number"
                min={5}
                value={scheduleSettings.news_scan_interval}
                disabled={!isAdmin}
                onChange={(e) =>
                  onScheduleSettingsChange((s) => ({ ...s, news_scan_interval: e.target.value }))
                }
                className="h-9 text-xs bg-background/70 tabular-nums"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Giờ tổng hợp Báo cáo ngày</label>
              <Input
                type="time"
                value={scheduleSettings.trend_report_time}
                disabled={!isAdmin}
                onChange={(e) =>
                  onScheduleSettingsChange((s) => ({ ...s, trend_report_time: e.target.value }))
                }
                className="h-9 text-xs bg-background/70 tabular-nums"
              />
            </div>
          </div>

          <div className="space-y-1.5 pt-1">
            <label className="text-xs font-medium text-foreground">Đường dẫn Webhook n8n</label>
            <Input
              value={webhookBaseInput}
              onChange={(e) => setWebhookBaseInput(e.target.value)}
              disabled={!isAdmin}
              placeholder="/webhook/"
              className="h-9 font-mono text-xs bg-background/70"
            />
            <p className="text-[11px] text-muted-foreground">
              Mặc định <code className="font-mono text-foreground">/webhook/</code> (đi qua Nginx cùng domain).
            </p>
          </div>

          <Button
            size="sm"
            onClick={() => void handleSaveSchedule()}
            disabled={isSavingSchedule || !isAdmin}
            className="h-9 text-xs px-5 tactile-press"
          >
            {isSavingSchedule ? "Đang lưu..." : "Lưu cấu hình"}
          </Button>
        </div>

        <div className="surface-panel p-5 space-y-4 lg:col-span-6">
          <div>
            <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
              <Settings2 className="w-4 h-4 text-primary" strokeWidth={1.75} />
              <span>Thông số Hạ tầng Docker hiện hành</span>
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Các tham số đọc từ file <code className="font-mono text-foreground">.env</code> của máy chủ.
            </p>
          </div>

          <dl className="divide-y divide-border/60 text-xs">
            {[
              { label: "Profile mặc định", value: agentStatus?.configSummary.defaultProfile || "fb-hungyen-main" },
              { label: "Thư mục lưu bằng chứng", value: agentStatus?.configSummary.screenshotDir || "/screenshots" },
              { label: "Địa chỉ nội bộ n8n", value: agentStatus?.services.n8n.url || "http://n8n:5678" },
              { label: "n8n Public API Key", value: hasApiKey ? "Đã cấu hình trong .env" : "Chưa cấu hình (N8N_API_KEY)" },
              { label: "Đăng nhập FB từ xa (noVNC)", value: "http://127.0.0.1:6080/vnc.html" },
            ].map((row) => (
              <div key={row.label} className="py-2.5 flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">{row.label}</dt>
                <dd className="font-mono text-foreground text-right truncate max-w-[260px]">{row.value}</dd>
              </div>
            ))}
          </dl>

          <div className="p-3 rounded-xl bg-primary/5 border border-primary/15 text-xs text-muted-foreground flex items-start gap-2.5">
            <Info className="w-4 h-4 text-primary shrink-0 mt-0.5" strokeWidth={1.75} />
            <span>
              Để bật quản lý danh sách workflow tự động không cần nhập tay, tạo API Key trong{" "}
              <strong className="text-foreground">n8n → Settings → n8n API</strong> và gắn vào biến{" "}
              <code className="font-mono text-foreground">N8N_API_KEY</code> trong <code className="font-mono text-foreground">.env</code>.
            </span>
          </div>
        </div>
      </div>
    );
  }

  const activeCount = n8nWorkflows.filter((w) => w.active).length;

  return (
    <div className="surface-panel p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
            <Server className="w-4 h-4 text-primary" strokeWidth={1.75} />
            <span>Trạng thái Workflows n8n</span>
            {n8nWorkflows.length > 0 && (
              <span className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 tabular-nums">
                {activeCount}/{n8nWorkflows.length} đang chạy
              </span>
            )}
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Theo dõi và bật/tắt trực tiếp các luồng tự động hóa đang hoạt động trên máy chủ n8n.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void loadN8nServerWorkflows()}
          disabled={isLoadingN8nApi}
          className="h-8 text-xs gap-1.5 tactile-press shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoadingN8nApi ? "animate-spin" : ""}`} strokeWidth={1.75} />
          <span>Tải danh sách</span>
        </Button>
      </div>

      {!hasApiKey && (
        <div className="flex flex-col sm:flex-row gap-2">
          <Input
            type="password"
            value={n8nApiKeyInput}
            onChange={(e) => setN8nApiKeyInput(e.target.value)}
            placeholder="Nhập X-N8N-API-KEY để kết nối danh sách workflow..."
            className="h-9 text-xs bg-background/70"
          />
          <Button
            size="sm"
            onClick={() => void loadN8nServerWorkflows(n8nApiKeyInput)}
            disabled={isLoadingN8nApi || !n8nApiKeyInput.trim()}
            className="h-9 text-xs shrink-0 tactile-press"
          >
            Kết nối n8n API
          </Button>
        </div>
      )}

      {n8nApiError && (
        <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" strokeWidth={1.75} />
          <span>{n8nApiError}</span>
        </div>
      )}

      {n8nWorkflows.length > 0 ? (
        <div className="rounded-xl border border-border/70 overflow-x-auto">
          <Table>
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead className="text-xs">Tên Workflow</TableHead>
                <TableHead className="w-28 text-xs">Trạng thái</TableHead>
                <TableHead className="w-24 text-right text-xs">Bật / Tắt</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {n8nWorkflows.map((wf) => (
                <TableRow key={wf.id} className="text-xs">
                  <TableCell className="font-medium text-foreground">
                    <span>{wf.name}</span>
                    <span className="ml-2 text-[11px] font-mono text-muted-foreground">#{wf.id}</span>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    {wf.active ? (
                      <span className="inline-flex px-2 py-0.5 rounded-md text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                        Đang chạy
                      </span>
                    ) : (
                      <span className="inline-flex px-2 py-0.5 rounded-md text-[11px] font-medium bg-muted text-muted-foreground border border-border">
                        Tạm dừng
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <Switch
                      checked={wf.active}
                      disabled={!isAdmin || togglingWfId === wf.id}
                      onCheckedChange={() => void handleToggleWorkflow(wf)}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        !n8nApiError && (
          <div className="text-xs text-muted-foreground py-6 text-center bg-muted/25 rounded-xl border border-dashed border-border">
            Chưa tải danh sách workflow. Nhập <code className="font-mono text-foreground">N8N_API_KEY</code> hoặc bấm &ldquo;Tải danh sách&rdquo;.
          </div>
        )
      )}

      {n8nExecutions.length > 0 && (
        <div className="pt-1 flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground mr-1">Chạy gần nhất:</span>
          {n8nExecutions.slice(0, 8).map((ex) => (
            <span
              key={ex.id}
              className={`px-2 py-0.5 rounded-md font-mono text-[11px] tabular-nums border ${
                ex.status === "success" || ex.finished
                  ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300"
              }`}
            >
              #{ex.id} · {ex.status || (ex.finished ? "ok" : "err")}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

export default N8nServerTab;
