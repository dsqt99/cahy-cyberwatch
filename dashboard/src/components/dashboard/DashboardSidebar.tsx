import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  Bell,
  ChevronsUpDown,
  Database,
  FileSpreadsheet,
  FileText,
  LayoutDashboard,
  LogIn,
  LogOut,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  ShieldAlert,
  ShieldCheck,
  Sun,
  User,
  Workflow,
  X,
} from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { ChannelType } from "@/lib/supabase";
import type { ActiveViewId } from "./types";

interface NavItem {
  id: ActiveViewId;
  label: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: string | number }>;
  badge?: number;
}

interface DashboardSidebarProps {
  collapsed: boolean;
  isMobileDrawer?: boolean;
  inDesktop: boolean;
  activeTab: ActiveViewId;
  channel: ChannelType;
  userRole: string | null;
  userEmail: string | null;
  theme: "light" | "dark";
  onSelectView: (id: ActiveViewId) => void;
  onChannelChange: (channel: ChannelType) => void;
  onToggleCollapse: () => void;
  onCloseMobile: () => void;
  onToggleTheme: () => void;
  onLogin: () => void;
  onLogout: () => void;
}

const DashboardSidebar: React.FC<DashboardSidebarProps> = ({
  collapsed,
  isMobileDrawer = false,
  inDesktop,
  activeTab,
  channel,
  userRole,
  userEmail,
  theme,
  onSelectView,
  onChannelChange,
  onToggleCollapse,
  onCloseMobile,
  onToggleTheme,
  onLogin,
  onLogout,
}) => {
  const isAdmin = userRole === "admin";
  const isSignedIn = Boolean(userEmail);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const profileMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!profileMenuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(e.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProfileMenuOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onEsc);
    };
  }, [profileMenuOpen]);

  const navGroups: { heading: string; items: NavItem[] }[] = [
    {
      heading: "Giám sát",
      items: [
        { id: "overview", label: "Tổng quan", icon: LayoutDashboard },
        { id: "articles", label: "Bài viết", icon: FileText },
        { id: "analytics", label: "Phân tích", icon: Activity },
        { id: "alerts", label: "Báo cáo", icon: FileSpreadsheet },
      ],
    },
    ...(isAdmin
      ? [
          {
            heading: "Quản trị & Điều hành",
            items: [
              { id: "rebuttals" as ActiveViewId, label: "Phản bác", icon: ShieldAlert },
              { id: "workflows" as ActiveViewId, label: "Tự động hóa", icon: Workflow },
              { id: "sources" as ActiveViewId, label: "Nguồn tin", icon: Database },
              { id: "notifications" as ActiveViewId, label: "Thông báo", icon: Bell },
            ],
          },
        ]
      : []),
  ];

  return (
    <div className="flex flex-col h-full bg-sidebar border-r border-sidebar-border text-sidebar-foreground select-none">
      {(!inDesktop || isMobileDrawer) && (
        <div
          className={`shrink-0 border-b border-border/60 ${
            collapsed && !isMobileDrawer
              ? "py-2.5 px-2 flex flex-col items-center gap-2"
              : "h-14 px-3.5 flex items-center justify-between gap-2"
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-card border border-border flex items-center justify-center shrink-0">
              <img
                src="/Logo-Bo-Cong-An.webp"
                alt="Logo Bộ Công an"
                className="w-6 h-6 object-contain"
              />
            </div>
            {!collapsed && (
              <div className="min-w-0">
                <span className="block text-[13.5px] font-bold tracking-tight text-foreground truncate leading-tight">
                  CAHY CyberWatch
                </span>
                <p className="text-[10.5px] text-muted-foreground/85 truncate mt-0.5 leading-tight">
                  Công an tỉnh Hưng Yên
                </p>
              </div>
            )}
          </div>

          {isMobileDrawer ? (
            <button
              type="button"
              onClick={onCloseMobile}
              className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors cursor-pointer"
              aria-label="Đóng bảng điều hướng"
            >
              <X className="w-4 h-4" strokeWidth={1.75} />
            </button>
          ) : (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="p-1.5 rounded-lg border border-transparent hover:border-border/60 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors shrink-0 cursor-pointer"
              aria-label={collapsed ? "Mở rộng thanh điều hướng" : "Thu gọn thanh điều hướng"}
              title={collapsed ? "Mở rộng thanh điều hướng" : "Thu gọn thanh điều hướng"}
            >
              {collapsed ? (
                <PanelLeftOpen className="w-4 h-4" strokeWidth={1.75} />
              ) : (
                <PanelLeftClose className="w-4 h-4" strokeWidth={1.75} />
              )}
            </button>
          )}
        </div>
      )}

      {/* Channel segmented switch */}
      <div
        className={
          inDesktop && !isMobileDrawer
            ? "h-[57px] px-3 flex flex-col justify-center shrink-0 border-b border-border/70"
            : "px-3 pt-3 pb-2 shrink-0"
        }
      >
        <div
          role="radiogroup"
          aria-label="Kênh giám sát"
          className={
            collapsed
              ? "flex flex-col gap-1.5"
              : "grid grid-cols-2 gap-1 p-1 rounded-lg bg-muted border border-border"
          }
        >
          {(
            [
              {
                id: "ANTT",
                short: "AN",
                label: "ANTT",
                title: "Kênh An ninh trật tự",
                activeClass:
                  "bg-card text-foreground shadow-xs border border-border dark:bg-primary/20 dark:text-foreground dark:border-primary/40",
              },
              {
                id: "Phản Động",
                short: "PĐ",
                label: "Phản động",
                title: "Kênh theo dõi đối tượng phản động",
                activeClass:
                  "bg-card text-destructive shadow-xs border border-destructive/25 dark:bg-destructive/20 dark:text-destructive-foreground dark:border-destructive/40",
              },
            ] as const
          ).map((c) => {
            const selected = channel === c.id;
            return (
              <button
                key={c.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => onChannelChange(c.id)}
                title={c.title}
                className={`h-7 rounded-md text-xs font-semibold inline-flex items-center justify-center transition-colors duration-150 cursor-pointer ${
                  selected
                    ? c.activeClass
                    : "text-muted-foreground hover:text-foreground hover:bg-accent/60"
                }`}
              >
                <span>{collapsed ? c.short : c.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Grouped Navigation Items */}
      <nav className="flex-1 overflow-y-auto py-2 px-3 space-y-4">
        {navGroups.map((group, groupIndex) => (
          <div
            key={group.heading}
            className={`space-y-1 ${groupIndex > 0 ? "pt-3 border-t border-border/40" : ""}`}
          >
            {!collapsed && (
              <div className="px-2.5 pb-1 text-xs font-medium text-muted-foreground">
                {group.heading}
              </div>
            )}
            {group.items.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectView(item.id)}
                  title={collapsed ? item.label : undefined}
                  aria-current={isActive ? "page" : undefined}
                  className={`group relative w-full flex items-center cursor-pointer ${
                    collapsed ? "justify-center px-0 h-9" : "justify-between px-3 h-9"
                  } rounded-lg text-[13px] transition-colors duration-150 ${
                    isActive
                      ? "bg-primary/10 text-primary dark:text-foreground font-semibold border border-primary/25"
                      : "text-muted-foreground hover:text-foreground hover:bg-accent/70 border border-transparent"
                  }`}
                >
                  {isActive && !collapsed && (
                    <span
                      aria-hidden="true"
                      className="absolute left-1 top-2 bottom-2 w-0.5 rounded-full bg-primary"
                    />
                  )}
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Icon
                      className={`w-4 h-4 shrink-0 transition-colors ${
                        isActive ? "text-primary" : "text-muted-foreground group-hover:text-foreground"
                      }`}
                      strokeWidth={isActive ? 2 : 1.75}
                    />
                    {!collapsed && <span className="truncate">{item.label}</span>}
                  </div>
                  {!collapsed && item.badge !== undefined && (
                    <span className="text-[11px] font-medium text-primary tabular-nums">+{item.badge}</span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      {inDesktop && !isMobileDrawer && (
        <div className="p-3 shrink-0 border-t border-border/50">
          <button
            type="button"
            onClick={onToggleCollapse}
            className={`w-full h-8 flex items-center gap-2.5 rounded-lg text-[13px] text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors duration-150 ${
              collapsed ? "justify-center px-0" : "px-2.5"
            }`}
            aria-label={collapsed ? "Mở rộng thanh điều hướng" : "Thu gọn thanh điều hướng"}
            aria-expanded={!collapsed}
            title={collapsed ? "Mở rộng thanh điều hướng" : undefined}
          >
            {collapsed ? (
              <PanelLeftOpen className="w-4 h-4 shrink-0" strokeWidth={1.75} />
            ) : (
              <>
                <PanelLeftClose className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                <span>Thu gọn</span>
              </>
            )}
          </button>
        </div>
      )}

      {!inDesktop && (
        <div className="p-2.5 border-t border-border/40 shrink-0" ref={profileMenuRef}>
          <div className="relative">
            {profileMenuOpen && (
              <div
                className={`absolute z-50 popover-surface p-1.5 space-y-0.5 ${
                  collapsed && !isMobileDrawer
                    ? "w-56 left-full bottom-0 ml-2.5 origin-bottom-left"
                    : "bottom-full left-0 right-0 w-full mb-2 origin-bottom"
                }`}
              >
                {isSignedIn && collapsed && !isMobileDrawer && (
                  <>
                    <div className="px-2.5 py-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground truncate" title={userEmail || ""}>
                        {userEmail}
                      </span>
                      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-primary/12 text-primary shrink-0">
                        {isAdmin ? "Quản trị" : "Cán bộ"}
                      </span>
                    </div>
                    <div className="h-px bg-border/50 mx-1.5 my-1" />
                  </>
                )}

                <div
                  role="button"
                  tabIndex={0}
                  onClick={onToggleTheme}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onToggleTheme();
                    }
                  }}
                  className="w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-medium text-foreground hover:bg-muted/65 transition-colors cursor-pointer select-none"
                >
                  <span className="flex items-center gap-2.5">
                    {theme === "dark" ? (
                      <Moon className="w-4 h-4 text-primary shrink-0" strokeWidth={1.75} />
                    ) : (
                      <Sun className="w-4 h-4 text-amber-500 shrink-0" strokeWidth={1.75} />
                    )}
                    <span>Chế độ tối</span>
                  </span>
                  <Switch
                    checked={theme === "dark"}
                    onCheckedChange={() => onToggleTheme()}
                    onClick={(e) => e.stopPropagation()}
                    aria-label="Bật hoặc tắt chế độ tối"
                    className="scale-90"
                  />
                </div>

                <div className="h-px bg-border/50 mx-1.5 my-1" />

                {isSignedIn ? (
                  <button
                    type="button"
                    onClick={() => {
                      setProfileMenuOpen(false);
                      onLogout();
                    }}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                  >
                    <LogOut className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                    <span>Đăng xuất</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setProfileMenuOpen(false);
                      onLogin();
                    }}
                    className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-xs font-medium text-primary hover:bg-primary/10 transition-colors cursor-pointer"
                  >
                    <LogIn className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                    <span>Đăng nhập Quản trị</span>
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => setProfileMenuOpen((v) => !v)}
              aria-expanded={profileMenuOpen}
              aria-label="Tài khoản và giao diện"
              title={collapsed && !isMobileDrawer ? userEmail || "Tài khoản & Giao diện" : undefined}
              className={`w-full rounded-lg bg-card border border-border hover:bg-accent transition-colors duration-150 tactile-press flex items-center cursor-pointer ${
                collapsed && !isMobileDrawer ? "justify-center p-1.5" : "justify-between gap-2.5 px-2.5 py-2"
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="relative w-8 h-8 rounded-full bg-primary/10 border border-primary/20 text-primary flex items-center justify-center shrink-0">
                  {isSignedIn ? (
                    <ShieldCheck className="w-4 h-4" strokeWidth={1.8} />
                  ) : (
                    <User className="w-4 h-4" strokeWidth={1.8} />
                  )}
                  {isSignedIn && (
                    <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-emerald-500 border-2 border-card" />
                  )}
                </div>
                {(!collapsed || isMobileDrawer) && (
                  <div className="min-w-0 text-left">
                    <div className="text-xs font-semibold text-foreground truncate leading-tight">
                      {isSignedIn ? userEmail : "Khách theo dõi"}
                    </div>
                    <div className="text-[11px] text-muted-foreground truncate mt-0.5 leading-tight">
                      {isSignedIn ? (isAdmin ? "Quản trị" : "Cán bộ") : "Chưa đăng nhập"}
                    </div>
                  </div>
                )}
              </div>
              {(!collapsed || isMobileDrawer) && (
                <ChevronsUpDown className="w-3.5 h-3.5 text-muted-foreground/80 shrink-0" strokeWidth={1.75} />
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default DashboardSidebar;
