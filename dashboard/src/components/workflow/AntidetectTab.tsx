import React, { useState } from "react";
import { AlertCircle, Camera, CheckCircle2, ExternalLink, KeyRound, Layers, Monitor, Plus, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "sonner";
import {
  AgentStatusResponse,
  controlFoxProfile,
  createFoxProfileFromDashboard,
  exportAgentFacebookCookie,
  importAgentFacebookCookie,
  testAgentScreenshotCapture,
} from "@/lib/api/agent";

interface AntidetectTabProps {
  isAdmin: boolean;
  agentStatus: AgentStatusResponse | null;
  onRefreshInfrastructure: () => Promise<void>;
}

const AntidetectTab: React.FC<AntidetectTabProps> = ({
  isAdmin,
  agentStatus,
  onRefreshInfrastructure,
}) => {
  const [newProfileName, setNewProfileName] = useState("");
  const [newProfileProxy, setNewProfileProxy] = useState("");
  const [isCreatingProfile, setIsCreatingProfile] = useState(false);
  const [busyProfileName, setBusyProfileName] = useState<string | null>(null);
  const [shotType, setShotType] = useState<"news" | "fb" | "fbpđ" | "tiktok">("news");
  const [shotProfile, setShotProfile] = useState<string>("auto");
  const [shotUrl, setShotUrl] = useState<string>("https://vnexpress.net");
  const [isCapturing, setIsCapturing] = useState(false);
  const [shotOutput, setShotOutput] = useState<{ path: string; previewUrl?: string } | null>(null);
  const [cookieResult, setCookieResult] = useState("");
  const [importProfile, setImportProfile] = useState<string>("fb-hungyen-main");
  const [importCookieText, setImportCookieText] = useState("");
  const [isImportingCookie, setIsImportingCookie] = useState(false);

  const handleImportCookie = async () => {
    if (!importCookieText.trim()) {
      toast.error("Vui lòng dán chuỗi Cookie (c_user=...; xs=...) hoặc JSON từ Cookie-Editor.");
      return;
    }
    setIsImportingCookie(true);
    try {
      const res = await importAgentFacebookCookie(importProfile, importCookieText.trim());
      if (res.ok) {
        const msg = `Đã nạp ${res.imported || 0} cookie vào profile "${res.profile_id}" (an toàn, không cần gõ mật khẩu).`;
        setCookieResult(msg);
        setImportCookieText("");
        toast.success(msg);
        await onRefreshInfrastructure();
      } else {
        toast.error(res.error || "Không thể nạp cookie");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Lỗi nạp cookie");
    } finally {
      setIsImportingCookie(false);
    }
  };

  const hookOnline = Boolean(agentStatus?.services.webhook.online);

  const handleCreateProfile = async () => {
    if (!newProfileName.trim()) {
      toast.error("Vui lòng nhập tên Profile mới (ví dụ: fb-antt-02).");
      return;
    }
    setIsCreatingProfile(true);
    try {
      await createFoxProfileFromDashboard({
        name: newProfileName.trim(),
        proxy: newProfileProxy.trim(),
      });
      toast.success(`Đã tạo Profile Antidetect "${newProfileName.trim()}"`);
      setNewProfileName("");
      setNewProfileProxy("");
      await onRefreshInfrastructure();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Không thể tạo Profile");
    } finally {
      setIsCreatingProfile(false);
    }
  };

  const handleProfileBrowserAction = async (name: string, action: "launch" | "stop") => {
    setBusyProfileName(name);
    try {
      await controlFoxProfile(name, action);
      if (action === "launch") {
        toast.success(`Đã mở "${name}" trong Docker — bấm "Xem màn hình" để thao tác.`);
      } else {
        toast.success(`Đã đóng Profile "${name}"`);
      }
      await onRefreshInfrastructure();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Lỗi ${action} profile`);
    } finally {
      setBusyProfileName(null);
    }
  };

  const handleCheckProfileCookie = async (name?: string) => {
    const target = name || (shotProfile === "auto" ? "" : shotProfile);
    setBusyProfileName(target || "cookie");
    try {
      const res = await exportAgentFacebookCookie(target);
      if (res.ok) {
        const msg = `Profile "${res.profile_id}" hợp lệ - UID Facebook (c_user): ${res.c_user} (${res.total_cookies || 0} cookies)`;
        setCookieResult(msg);
        toast.success(msg);
      } else {
        const msg = `Profile "${res.profile_id || "N/A"}" chưa có phiên đăng nhập FB hợp lệ: ${res.error}`;
        setCookieResult(msg);
        toast.warning(msg);
      }
      await onRefreshInfrastructure();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Lỗi kiểm tra cookie");
    } finally {
      setBusyProfileName(null);
    }
  };

  const handleRunTestScreenshot = async () => {
    if (!/^https?:\/\//i.test(shotUrl.trim())) {
      toast.error("Đường dẫn chụp bằng chứng phải bắt đầu bằng http:// hoặc https://");
      return;
    }
    setIsCapturing(true);
    setShotOutput(null);
    try {
      const res = await testAgentScreenshotCapture({
        type: shotType,
        url: shotUrl.trim(),
        profileId: shotProfile === "auto" ? "" : shotProfile,
      });
      setShotOutput({
        path: res.outputFilePath,
        previewUrl: res.previewUrl ? `${res.previewUrl}?t=${Date.now()}` : undefined,
      });
      toast.success("Đã chụp bằng chứng số thành công.");
      await onRefreshInfrastructure();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Lỗi chụp màn hình");
    } finally {
      setIsCapturing(false);
    }
  };

  if (!hookOnline) {
    return (
      <div className="surface-panel p-6 flex items-center gap-4 border-amber-500/30 bg-amber-500/5">
        <AlertCircle className="w-6 h-6 text-amber-500 shrink-0" strokeWidth={1.75} />
        <div className="text-xs space-y-1">
          <p className="font-bold text-foreground">
            Chưa kết nối được tới dịch vụ CAHY Agent (/api/agent/status)
          </p>
          <p className="text-muted-foreground">
            Kiểm tra container <code className="font-mono text-foreground">cahy_agent</code> đang chạy và tài khoản đã đăng nhập quyền Quản trị viên (Admin).
          </p>
        </div>
      </div>
    );
  }

  const runningProfilesCount = agentStatus?.services.foxprofile.runningCount || 0;
  const configuredVncUrl = String(import.meta.env.VITE_VNC_URL || "").trim();
  const configuredFoxUrl = String(import.meta.env.VITE_FOXPROFILE_URL || "").trim();
  const isLocalHost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
  const vncUrl =
    configuredVncUrl ||
    `http://${window.location.hostname || "127.0.0.1"}:6080/vnc.html?autoconnect=true&resize=scale`;
  const foxPanelUrl = configuredFoxUrl || (isLocalHost ? `http://${window.location.hostname}:8010/` : "");

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* FoxProfile Manager Card */}
      <div className="surface-panel p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
          <div>
            <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
              <Layers className="w-4 h-4 text-primary" strokeWidth={1.75} />
              <span>Tài khoản Trình duyệt Antidetect (FoxProfile)</span>
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Trình duyệt chạy bên trong Docker, bấm <strong className="text-foreground">Xem màn hình</strong> để thấy cửa sổ và đăng nhập Facebook.
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant={runningProfilesCount > 0 ? "default" : "outline"}
              className="h-8 text-xs gap-1.5 tactile-press"
              onClick={() => window.open(vncUrl, "_blank", "noopener,noreferrer")}
              title="Mở màn hình trình duyệt đang chạy trong Docker (noVNC)"
            >
              <Monitor className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Xem màn hình</span>
            </Button>
            {foxPanelUrl && (
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs gap-1.5 tactile-press"
                onClick={() => window.open(foxPanelUrl, "_blank", "noopener,noreferrer")}
                title="Mở trang quản trị FoxProfile"
              >
                <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>FoxProfile</span>
              </Button>
            )}
          </div>
        </div>

        {isAdmin && (
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <Input
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              placeholder="Tên profile (vd: fb-cahy-01)"
              className="sm:col-span-5 h-9 text-xs bg-background/70"
            />
            <Input
              value={newProfileProxy}
              onChange={(e) => setNewProfileProxy(e.target.value)}
              placeholder="Proxy (tùy chọn)"
              className="sm:col-span-4 h-9 text-xs bg-background/70"
            />
            <Button
              size="sm"
              onClick={() => void handleCreateProfile()}
              disabled={isCreatingProfile}
              className="sm:col-span-3 h-9 text-xs gap-1 tactile-press"
            >
              <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Tạo Profile</span>
            </Button>
          </div>
        )}

        <div className="rounded-xl border border-border/70 overflow-x-auto">
          <Table>
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead className="text-xs whitespace-nowrap">Profile</TableHead>
                <TableHead className="text-xs whitespace-nowrap">Trạng thái</TableHead>
                <TableHead className="text-right text-xs whitespace-nowrap">Thao tác</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(agentStatus?.profiles || []).map((p) => {
                const running = Boolean(p.is_running || p.running || p.status === "running");
                return (
                  <TableRow key={p.name} className="text-xs">
                    <TableCell className="py-2.5 px-3 font-mono font-semibold text-foreground whitespace-nowrap">
                      {p.name}
                    </TableCell>
                    <TableCell className="py-2.5 px-2 whitespace-nowrap">
                      {running ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                          Đang mở
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap bg-muted text-muted-foreground border border-border">
                          Đã dừng
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="py-2.5 px-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {running && (
                          <Button
                            size="sm"
                            variant="secondary"
                            className="h-7 px-2 text-xs gap-1 tactile-press"
                            onClick={() => window.open(vncUrl, "_blank", "noopener,noreferrer")}
                            title="Mở màn hình trình duyệt đang chạy (noVNC)"
                          >
                            <Monitor className="w-3 h-3" strokeWidth={1.75} />
                            <span>Xem</span>
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2.5 text-xs tactile-press"
                          disabled={!isAdmin || busyProfileName === p.name}
                          onClick={() => void handleProfileBrowserAction(p.name, running ? "stop" : "launch")}
                        >
                          {running ? "Đóng" : "Mở"}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs gap-1 tactile-press"
                          disabled={!isAdmin || running || busyProfileName === p.name}
                          title={
                            running
                              ? "Đóng trình duyệt trước khi trích xuất cookie"
                              : "Kiểm tra & trích xuất Cookie Facebook"
                          }
                          onClick={() => void handleCheckProfileCookie(p.name)}
                        >
                          <KeyRound className="w-3 h-3" strokeWidth={1.75} />
                          <span>Cookie</span>
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>

        {cookieResult && (
          <div className="p-3 rounded-lg bg-muted/45 border border-border text-xs font-mono text-foreground">
            {cookieResult}
          </div>
        )}

        {isAdmin && (
          <div className="pt-3 border-t border-border/60 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                <Upload className="w-3.5 h-3.5 text-primary" strokeWidth={1.75} />
                <span>Nạp Cookie FB từ trình duyệt thật (Khuyên dùng)</span>
              </div>
              <Select value={importProfile} onValueChange={setImportProfile}>
                <SelectTrigger className="h-7 w-40 text-[11px] bg-background/70 font-mono">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(agentStatus?.profiles || []).map((p) => (
                    <SelectItem key={p.name} value={p.name}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Textarea
              rows={2}
              value={importCookieText}
              onChange={(e) => setImportCookieText(e.target.value)}
              placeholder='Dán JSON từ tiện ích Cookie-Editor hoặc chuỗi "c_user=...; xs=...; datr=...; sb=..."'
              className="text-xs font-mono bg-background/70"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-muted-foreground">
                Không gõ mật khẩu trực tiếp trên Docker để tránh checkpoint/khóa nick.
              </span>
              <Button
                size="sm"
                onClick={() => void handleImportCookie()}
                disabled={isImportingCookie || !importCookieText.trim()}
                className="h-8 text-xs gap-1.5 shrink-0 tactile-press"
              >
                <Upload className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>{isImportingCookie ? "Đang nạp…" : "Nạp Cookie"}</span>
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Screenshot Evidence Tester & Recent Queue */}
      <div className="surface-panel p-5 space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
              <Camera className="w-4 h-4 text-primary" strokeWidth={1.75} />
              <span>Chụp Bằng chứng số & Hàng đợi</span>
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Kiểm thử trực tiếp các endpoint{" "}
              <code className="font-mono text-foreground">/api/agent/screenshot_*</code>.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <Select value={shotType} onValueChange={(v: "news" | "fb" | "fbpđ" | "tiktok") => setShotType(v)}>
            <SelectTrigger className="h-9 text-xs bg-background">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="news">Báo điện tử (screenshot_news)</SelectItem>
              <SelectItem value="fb">Facebook ANTT (screenshot_fb)</SelectItem>
              <SelectItem value="fbpđ">FB Phản động (screenshot_fbpđ)</SelectItem>
              <SelectItem value="tiktok">TikTok (screenshot_tiktok)</SelectItem>
            </SelectContent>
          </Select>

          <Select value={shotProfile} onValueChange={setShotProfile}>
            <SelectTrigger className="h-9 text-xs bg-background font-mono">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">Tự động chọn Profile</SelectItem>
              {(agentStatus?.profiles || []).map((p) => (
                <SelectItem key={p.name} value={p.name}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex gap-2">
          <Input
            value={shotUrl}
            onChange={(e) => setShotUrl(e.target.value)}
            placeholder="https://..."
            className="h-9 text-xs font-mono bg-background"
          />
          <Button
            size="sm"
            onClick={() => void handleRunTestScreenshot()}
            disabled={isCapturing || !isAdmin}
            className="shrink-0 h-9 text-xs tactile-press"
          >
            {isCapturing ? "Đang chụp…" : "Chụp bằng chứng"}
          </Button>
        </div>

        {shotOutput && (
          <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/25 space-y-2">
            <div className="text-xs text-emerald-800 dark:text-emerald-300 font-mono break-all flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.75} />
              <span>{shotOutput.path}</span>
            </div>
            {shotOutput.previewUrl && (
              <img
                src={shotOutput.previewUrl}
                alt="Bằng chứng số vừa chụp"
                className="max-h-52 rounded-md border border-border"
              />
            )}
          </div>
        )}

        <div className="pt-1 space-y-1.5">
          <div className="text-xs font-semibold text-foreground font-mono tabular-nums">
            Hàng đợi gần đây ({agentStatus?.captureStats.recentJobs.length || 0}):
          </div>
          <div className="max-h-40 overflow-y-auto rounded-lg border border-border">
            <Table>
              <TableBody>
                {(agentStatus?.captureStats.recentJobs || []).slice(0, 6).map((j) => (
                  <TableRow key={j.id} className="text-[11px]">
                    <TableCell className="font-mono text-muted-foreground tabular-nums">
                      {new Date(j.startedAt).toLocaleTimeString("vi-VN")}
                    </TableCell>
                    <TableCell className="font-semibold text-foreground">{j.type}</TableCell>
                    <TableCell className="font-mono text-muted-foreground">{j.profile_id}</TableCell>
                    <TableCell className="text-right">
                      <span
                        className={`px-2 py-0.5 rounded-md font-mono tabular-nums border ${
                          j.status === "success"
                            ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25"
                            : j.status === "error"
                              ? "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25"
                              : "bg-primary/10 text-primary border-primary/25"
                        }`}
                      >
                        {j.status} ({j.durationMs}ms)
                      </span>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AntidetectTab;
