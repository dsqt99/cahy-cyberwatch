// Loại nhóm Facebook (công khai / kín) của một nguồn, đọc từ sources.metadata do agent quét FB ghi lại:
//   metadata.group_access = public | private_member | private_not_joined | private_pending
//   metadata.fb_join.status = trạng thái workflow "xin vào nhóm" (pending | questions_required | joined | ...)
import type { Source } from "@/lib/supabase";

export type GroupAccessKey =
  | "public"
  | "private_member"
  | "private_not_joined"
  | "private_pending"
  | "unknown";

export interface GroupAccessInfo {
  key: GroupAccessKey;
  label: string;
  hint: string;
  className: string;
}

export const GROUP_ACCESS_OPTIONS: { key: GroupAccessKey; label: string }[] = [
  { key: "public", label: "Công khai" },
  { key: "private_member", label: "Kín – đã vào" },
  { key: "private_not_joined", label: "Kín – chưa vào" },
  { key: "private_pending", label: "Kín – chờ duyệt" },
  { key: "unknown", label: "Chưa rõ" },
];

const STYLES: Record<GroupAccessKey, string> = {
  public: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25",
  private_member: "bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/25",
  private_not_joined: "bg-red-500/10 text-red-700 dark:text-red-400 border-red-500/25",
  private_pending: "bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25",
  unknown: "bg-muted text-muted-foreground border-border",
};

export function isFacebookGroupLink(link?: string | null): boolean {
  return /^https?:\/\/([a-z0-9-]+\.)?facebook\.com\/groups\/[^/?#]+/i.test(String(link || ""));
}

const KNOWN: GroupAccessKey[] = ["public", "private_member", "private_not_joined", "private_pending"];

// null khi nguồn không phải nhóm Facebook.
export function getGroupAccess(source: Pick<Source, "link" | "metadata">): GroupAccessInfo | null {
  if (!isFacebookGroupLink(source.link)) return null;
  const meta = (source.metadata || {}) as Record<string, unknown>;
  const rawAccess = String(meta.group_access || "");
  let key: GroupAccessKey = (KNOWN as string[]).includes(rawAccess) ? (rawAccess as GroupAccessKey) : "unknown";
  const join = (meta.fb_join || {}) as Record<string, unknown>;
  const joinStatus = String(join.status || "");

  // Kết quả xin vào nhóm mới hơn lần quét gần nhất thì ưu tiên (agent chưa quét lại nhóm sau khi xin vào).
  if (key === "unknown" || key === "private_not_joined") {
    if (joinStatus === "pending" || joinStatus === "questions_required") key = "private_pending";
    else if (joinStatus === "joined") key = "private_member";
  }

  const labels: Record<GroupAccessKey, [string, string]> = {
    public: ["Công khai", "Nhóm công khai, đọc được bài không cần là thành viên."],
    private_member: ["Kín – đã vào", "Nhóm kín, tài khoản quét đã là thành viên."],
    private_not_joined: ["Kín – chưa vào", "Nhóm kín, tài khoản quét chưa tham gia nên không đọc được bài."],
    private_pending: ["Kín – chờ duyệt", "Đã gửi yêu cầu tham gia, đang chờ quản trị viên duyệt."],
    unknown: ["Chưa rõ", "Chưa quét được loại nhóm; sẽ tự cập nhật sau lượt quét tới."],
  };
  let [label, hint] = labels[key];
  if (key === "private_pending" && joinStatus === "questions_required") {
    label = "Kín – cần trả lời";
    hint = "Nhóm yêu cầu trả lời câu hỏi/nội quy; cần người vào nhóm bằng tài khoản quét để hoàn tất.";
  }
  const at = typeof meta.group_access_at === "string" ? meta.group_access_at : "";
  if (at && key !== "unknown") hint += ` (cập nhật ${new Date(at).toLocaleString("vi-VN")})`;
  return { key, label, hint, className: STYLES[key] };
}
