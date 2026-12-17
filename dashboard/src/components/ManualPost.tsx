import { useState } from "react";
import {
  Sparkles,
  Wand2,
  CheckCircle2,
  Send,
  Loader2,
  PencilLine,
  Copy,
  ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import { rebuttalsService, createRebuttal, aiRequest } from "@/lib/supabase";

interface Scenario {
  title: string;
  content: string;
  imageBase64?: string;
  imageLoading?: boolean;
  posting?: boolean;
  postUrl?: string;
  approved?: boolean;
}

export const ManualPost = () => {
  const [linkUrl, setLinkUrl] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [isFetchingContent, setIsFetchingContent] = useState(false);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);

  const handleFetchContent = async () => {
    if (!linkUrl.trim()) {
      toast.error("Vui lòng nhập đường dẫn bài viết trước.");
      return;
    }

    setIsFetchingContent(true);
    try {
      const res = await aiRequest<{ content?: string }>("/extract", {
        method: "POST",
        body: JSON.stringify({ url: linkUrl.trim() }),
        signal: AbortSignal.timeout(60_000),
      });
      const content = (res.content || "").trim();
      if (!content) throw new Error("Nội dung rỗng");
      setSourceText(content);
      toast.success("Đã trích xuất nội dung bài viết từ URL.");
    } catch (err) {
      console.error("Lỗi lấy nội dung:", err);
      toast.error(
        `Không lấy được nội dung tự động (${err instanceof Error ? err.message : "lỗi"}). Vui lòng dán văn bản thủ công.`
      );
    } finally {
      setIsFetchingContent(false);
    }
  };

  const updateScenario = (idx: number, patch: Partial<Scenario>) => {
    setScenarios((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const handleGenerate = async () => {
    if (!sourceText.trim()) {
      toast.error("Vui lòng nhập nội dung bài viết cần đấu tranh phản bác.");
      return;
    }

    setIsGenerating(true);
    setScenarios([]);

    try {
      // LangGraph: phân tích luận điệu -> soạn 3 phương án -> kiểm tra & soạn lại nếu lỗi
      const res = await aiRequest<{ rebuttals?: { title?: string; content?: string }[]; engine?: string }>(
        "/rebuttals/generate",
        { method: "POST", body: JSON.stringify({ summaries: [sourceText.trim()] }) }
      );
      const parsed: Scenario[] = (res.rebuttals || [])
        .map((item, index) => ({
          title: item.title?.trim() || `Phương án ${index + 1}`,
          content: item.content || "",
        }))
        .filter((s) => s.content.trim());

      if (parsed.length === 0) {
        toast.error("AI không trả về kịch bản nào. Vui lòng thử lại.");
        return;
      }

      setScenarios(parsed.slice(0, 3));
      setSelectedIdx(0);
      if (res.engine === "template") {
        toast.warning("Mô hình AI không phản hồi, đang hiển thị kịch bản mẫu.");
      } else {
        toast.success(`Đã biên soạn ${Math.min(parsed.length, 3)} phương án phản bác.`);
      }
    } catch (err) {
      console.error("Lỗi tạo kịch bản:", err);
      toast.error(`Không thể tạo kịch bản: ${err instanceof Error ? err.message : "lỗi"}`);
    } finally {
      setIsGenerating(false);
    }
  };

  const handleGenerateImage = async (idx: number) => {
    const scenario = scenarios[idx];
    if (!scenario?.content.trim()) {
      toast.error("Phương án chưa có nội dung, chưa thể tạo ảnh.");
      return;
    }

    updateScenario(idx, { imageLoading: true });
    try {
      const res = await aiRequest<{ image_base64?: string }>("/rebuttals/image", {
        method: "POST",
        body: JSON.stringify({ content: scenario.content }),
      });
      if (!res.image_base64) throw new Error("Thiếu dữ liệu ảnh trong phản hồi");
      updateScenario(idx, { imageBase64: res.image_base64 });
      toast.success("Đã tạo ảnh minh họa cho phương án.");
    } catch (err) {
      console.error("Lỗi tạo ảnh:", err);
      toast.error(`Không thể tạo ảnh minh họa: ${err instanceof Error ? err.message : "lỗi"}`);
    } finally {
      updateScenario(idx, { imageLoading: false });
    }
  };

  // Lưu phương án đã duyệt vào kho bài phản bác (trạng thái "published").
  // Hệ thống chưa có kết nối tự đăng lên Fanpage: cán bộ sao chép nội dung/ảnh để đăng thủ công.
  const handlePublish = async (idx: number) => {
    const scenario = scenarios[idx];
    if (!scenario?.title.trim() || !scenario.content.trim()) {
      toast.error("Phương án cần có đủ tiêu đề và nội dung trước khi duyệt.");
      return;
    }

    updateScenario(idx, { posting: true });
    try {
      const { id, error } = await createRebuttal({
        title: scenario.title,
        content: scenario.content,
        status: "draft",
      });
      if (error || !id) throw new Error("Không tạo được bản ghi bài phản bác");

      await rebuttalsService.updateRebuttal(id, {
        ...(scenario.imageBase64 ? { image_base64: scenario.imageBase64 } : {}),
        status: "published",
      });
      updateScenario(idx, { approved: true });
      toast.success("Đã duyệt và lưu bài phản bác. Sao chép nội dung để đăng lên Fanpage.");
    } catch (err) {
      console.error("Lỗi duyệt bài:", err);
      toast.error(`Không lưu được bài phản bác: ${err instanceof Error ? err.message : "lỗi"}`);
    } finally {
      updateScenario(idx, { posting: false });
    }
  };

  const handleCopy = async (idx: number) => {
    try {
      await navigator.clipboard.writeText(scenarios[idx].content);
      toast.success("Đã sao chép nội dung kịch bản.");
    } catch {
      toast.error("Không thể sao chép nội dung.");
    }
  };

  return (
    <div className="space-y-5">
      <div className="p-4 rounded-xl bg-muted/35 border border-border space-y-4">
        <div>
          <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
            <PencilLine className="h-4 w-4 text-primary" strokeWidth={1.75} />
            <span>Biên soạn Kịch bản Phản bác Chủ động</span>
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Trích xuất nội dung từ đường dẫn mục tiêu hoặc nhập trực tiếp luận điệu sai trái để AI đề xuất 3 phương án đấu tranh.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row gap-2">
          <Input
            placeholder="Dán đường dẫn bài viết mục tiêu (Facebook, Báo điện tử...)"
            value={linkUrl}
            onChange={(e) => setLinkUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isFetchingContent) void handleFetchContent();
            }}
            className="h-9 bg-background text-xs font-mono"
          />
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleFetchContent()}
            disabled={isFetchingContent}
            className="shrink-0 h-9 gap-1.5 text-xs tactile-press"
          >
            {isFetchingContent ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
            <span>{isFetchingContent ? "Đang trích xuất..." : "Trích xuất từ URL"}</span>
          </Button>
        </div>

        <Textarea
          placeholder="Nội dung bài viết cần phản bác..."
          value={sourceText}
          onChange={(e) => setSourceText(e.target.value)}
          className="min-h-[160px] bg-background text-sm leading-relaxed"
        />

        <div className="flex justify-end">
          <Button
            size="sm"
            onClick={() => void handleGenerate()}
            disabled={isGenerating}
            className="h-9 gap-1.5 text-xs tactile-press"
          >
            {isGenerating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
            <span>{isGenerating ? "Đang sinh kịch bản..." : "Sinh 3 phương án phản bác"}</span>
          </Button>
        </div>
      </div>

      {!isGenerating && scenarios.length > 0 && (
        <Tabs value={String(selectedIdx)} onValueChange={(v) => setSelectedIdx(Number(v))}>
          <TabsList className="grid w-full max-w-md grid-cols-3 bg-muted p-1 rounded-lg h-9">
            {scenarios.map((s, i) => (
              <TabsTrigger key={i} value={String(i)} className="text-xs rounded-md">
                Phương án {i + 1}
                {s.imageBase64 && (
                  <CheckCircle2
                    className="ml-1.5 h-3.5 w-3.5 text-emerald-500"
                    strokeWidth={1.75}
                  />
                )}
              </TabsTrigger>
            ))}
          </TabsList>

          {scenarios.map((scenario, i) => (
            <TabsContent key={i} value={String(i)} className="mt-4">
              <div className="p-4 rounded-xl bg-muted/25 border border-border space-y-4">
                <div className="grid gap-1.5">
                  <Label className="text-xs font-semibold">Tiêu đề bài phản biện</Label>
                  <Input
                    value={scenario.title}
                    onChange={(e) => updateScenario(i, { title: e.target.value })}
                    className="bg-background h-9 text-sm"
                  />
                </div>

                <div className="grid gap-1.5">
                  <Label className="text-xs font-semibold">Nội dung chi tiết</Label>
                  <Textarea
                    value={scenario.content}
                    onChange={(e) => updateScenario(i, { content: e.target.value })}
                    className="min-h-[220px] bg-background text-sm leading-relaxed"
                  />
                </div>

                {scenario.imageBase64 ? (
                  <div className="space-y-2">
                    <Label className="text-xs font-semibold">Ảnh minh họa đính kèm</Label>
                    <img
                      src={`data:image/png;base64,${scenario.imageBase64}`}
                      alt="Minh họa kịch bản phản bác"
                      className="max-w-sm rounded-lg border border-border"
                    />
                  </div>
                ) : (
                  <div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void handleGenerateImage(i)}
                      disabled={scenario.imageLoading || !scenario.content.trim()}
                      className="h-9 gap-1.5 text-xs tactile-press"
                    >
                      {scenario.imageLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Wand2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                      )}
                      <span>
                        {scenario.imageLoading ? "Đang dựng ảnh..." : "Tạo ảnh minh họa AI"}
                      </span>
                    </Button>
                  </div>
                )}

                <div className="flex flex-wrap gap-2 pt-2 border-t border-border">
                  <Button
                    size="sm"
                    onClick={() => void handlePublish(i)}
                    disabled={scenario.posting || scenario.approved}
                    className="h-9 gap-1.5 text-xs tactile-press"
                    title="Lưu phương án vào kho bài phản bác (chưa tự đăng lên Fanpage)"
                  >
                    {scenario.posting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : scenario.approved ? (
                      <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                    ) : (
                      <Send className="h-3.5 w-3.5" strokeWidth={1.75} />
                    )}
                    <span>
                      {scenario.posting ? "Đang lưu..." : scenario.approved ? "Đã duyệt & lưu" : "Phê duyệt & Lưu bài"}
                    </span>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCopy(i)}
                    className="h-9 gap-1.5 text-xs tactile-press"
                  >
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                    <span>Sao chép</span>
                  </Button>
                  {scenario.postUrl && (
                    <Button
                      variant="outline"
                      size="sm"
                      asChild
                      className="h-9 gap-1.5 text-xs text-primary"
                    >
                      <a href={scenario.postUrl} target="_blank" rel="noopener noreferrer">
                        <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                        <span>Mở bài trên Fanpage</span>
                      </a>
                    </Button>
                  )}
                </div>
              </div>
            </TabsContent>
          ))}
        </Tabs>
      )}
    </div>
  );
};

export default ManualPost;
