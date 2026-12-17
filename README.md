# CAHY CyberWatch — Hệ thống Giám sát & Điều hành Không gian mạng (All-in-Docker)

Nền tảng giám sát mạng xã hội, thu thập báo chí, chụp ảnh bằng chứng số và điều hành phản bác của **Công an tỉnh Hưng Yên**, đóng gói hoàn toàn bằng **Docker Compose** — triển khai toàn bộ hệ thống chỉ với **1 lệnh duy nhất**.

---

## Kiến trúc All-in-Docker (8 Service)

| Service | Vai trò | Cổng mặc định |
| --- | --- | --- |
| `dashboard` | Giao diện Web React/Vite + Nginx Reverse Proxy (`/`, `/api/`, `/api/ai/`, `/api/agent/`). `/webhook/` của n8n **không** mở ra ngoài | `0.0.0.0:5690` (public/LAN) |
| `postgres_api` | REST API + JWT Auth + phân quyền RBAC (`admin` ghi / khách xem chỉ đọc) | `127.0.0.1:5434` (nội bộ) |
| `n8n_postgres` | Cơ sở dữ liệu PostgreSQL 16 (`n8n` + `cahy_cyberwatch`) | `127.0.0.1:5435` (nội bộ) |
| `n8n` | Bộ máy tự động hóa 6 workflow: thu thập Facebook/báo chí/TikTok, chụp bằng chứng, báo cáo định kỳ, nuôi phiên | `127.0.0.1:5678` (admin) |
| `cahy_ai` | Dịch vụ AI Python (FastAPI + **LangGraph**): trợ lý phân tích có gọi công cụ tra CSDL, soạn bài phản bác, sinh ảnh minh họa, báo cáo xu hướng | nội bộ (qua Dashboard `/api/ai/`) |
| `cahy_agent` | Webhook Engine (`:5680`): quét bài Facebook (`/webhook/fb_get_posts`) và video TikTok (`/webhook/tiktok_get_posts`) trực tiếp qua trình duyệt, chụp bằng chứng số, xuất cookie | `127.0.0.1:5680` (nội bộ) |
| `foxprofile` | Trình duyệt chống phát hiện Camoufox + màn hình ảo Xvfb + **noVNC** để đăng nhập Facebook từ xa | `127.0.0.1:8010` & `:6080` (admin) |
| `minio` | Kho lưu trữ S3 cho ảnh chụp bằng chứng (bucket `cahy-screenshots`); build từ mã nguồn chính thức | `127.0.0.1:9000` (S3) & `:9001` (console admin) |

Mọi ảnh chụp được lưu tại `./screenshots` **và** tải lên MinIO. Link `/webhook/screenshot-file?path=...` do agent phục vụ: đọc file local trước, không còn (đã quá `SCREENSHOT_RETENTION_DAYS`) thì đọc từ MinIO.

### Dịch vụ AI `cahy_ai` (stack/ai-agent)

Thay cho workflow n8n 01/06/07 cũ (chỉ là webhook bọc API, không xác thực). Model gọi qua endpoint tương thích OpenAI (`OPENAI_BASE_URL`, vd vLLM Qwen3); ảnh dùng `IMAGE_MODEL`.

| Endpoint | Quyền | Graph |
| --- | --- | --- |
| `POST /api/ai/chat` (NDJSON stream) | Đã đăng nhập | Agent ⇄ tools: `search_news`, `news_stats`, `get_article`, `latest_trend_report`. Lượt đầu mỗi câu hỏi bắt buộc tra CSDL (chống bịa số liệu). Lịch sử lưu bảng `ai_chat_messages` theo từng người dùng |
| `GET/DELETE /api/ai/chat/sessions[/{id}]` | Đã đăng nhập | Lịch sử phiên chat của chính người dùng |
| `POST /api/ai/rebuttals/generate` | Admin | phân tích luận điệu → soạn 3 phương án → kiểm tra, soạn lại nếu sai định dạng |
| `POST /api/ai/rebuttals/image` | Admin | Viết mô tả cảnh → sinh ảnh minh họa |
| `POST /api/ai/rebuttals/daily` | Admin | Lấy tin tiêu cực 48h → viết bài → lưu bản nháp `rebuttals` |
| `POST /api/ai/trend-reports/generate` | Admin | Thống kê SQL cả kỳ → viết báo cáo → lưu `trend_reports` |
| `POST /api/ai/extract` | Admin | Bóc tách văn bản bài báo (chặn địa chỉ nội bộ) |
| `GET /api/ai/news-queue`, `POST /api/ai/news-queue/process`, `POST /api/ai/news-queue/{id}/retry` | Admin | Hàng đợi link nạp tay (xem dưới) |

**Hàng đợi `news_queue`**: link nạp từ dashboard (`POST /api/news-queue`) được tiến trình nền của `cahy_ai` lấy mỗi `NEWS_QUEUE_POLL_SECONDS` (mặc định 30s): tải bài → bỏ qua nếu link đã có trong `news` → AI đánh giá liên quan/sắc thái/tóm tắt/từ khóa → chụp ảnh qua `cahy_agent` (cần `WEBHOOK_TOKEN`) → lưu `news` (gán nguồn theo tên miền). Link do admin chọn nên vẫn được lưu kể cả khi AI đánh giá không liên quan Hưng Yên/Thái Bình (ghi ở `news.metadata.relevance`). Trạng thái: `pending` → `processing` → `done` / `duplicate` / `failed` (lỗi có thể bấm Thử lại). Bài Facebook/TikTok cần đăng nhập nên báo lỗi, hãy thêm trang/kênh vào nguồn theo dõi.

Tài liệu OpenAPI: `/api/ai/docs`. Test: `cd stack/ai-agent && uv run pytest`.

Nút **Quét ngay** (tab Tự động hóa) gọi `POST /api/agent/trigger-collection` → agent gọi webhook nội bộ `cahy-run-*` của workflow 02/04/09 kèm `WEBHOOK_TOKEN`.

> Chưa có: tự đăng bài/bình luận lên Facebook (nút "Duyệt bài" chỉ lưu trạng thái, cán bộ sao chép nội dung để đăng).

---

## Phân quyền truy cập

- **Người xem công khai / nội bộ (Không cần đăng nhập)**: Truy cập domain web để theo dõi chỉ đọc các mục **Tổng quan**, **Bài viết**, **Phân tích**, **Báo cáo**.
- **Quản trị viên (`admin`)**: Đăng nhập bằng tài khoản `Email + Mật khẩu` tại `/login` để mở khóa các khu vực quản trị (**Phản bác**, **Tự động hóa**, **Nguồn tin**, quản lý tài khoản, kích hoạt workflow).

---

## Triển khai chỉ với 1 lệnh

### 1. Cấu hình biến môi trường

```bash
cp .env.example .env
```

Mở `.env` và điền các giá trị thực tế: `POSTGRES_PASSWORD`, `AUTH_TOKEN_SECRET`, `FOXPROFILE_API_TOKEN`, `VNC_PASSWORD`, `MINIO_ROOT_PASSWORD` (bắt buộc), `OPENAI_API_KEY`, `SERPER_API_KEY`.

### 2. Khởi chạy toàn bộ hệ thống

```bash
docker compose up -d --build
```

Sau khi container khởi động:
- **Dashboard Web**: `http://localhost:5690` (hoặc domain đã trỏ về cổng `5690` / reverse proxy HTTPS).
- **Hướng dẫn cài đặt chi tiết Production:** Xem [INSTALL.md](./INSTALL.md).
- **n8n Studio (chỉ admin qua localhost/SSH tunnel)**: `http://127.0.0.1:5678`.
- **FoxProfile Panel (admin)**: `http://127.0.0.1:8010`.
- **Màn hình đăng nhập Facebook từ xa (noVNC)**: `http://127.0.0.1:6080/vnc.html`.
- **MinIO Console (xem ảnh chụp trong S3)**: `http://127.0.0.1:9001` (đăng nhập bằng `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`).

### 3. Đăng nhập tài khoản Facebook lần đầu (1 lần duy nhất)

1. Mở `http://127.0.0.1:8010` (hoặc qua SSH tunnel: `ssh -L 8010:127.0.0.1:8010 -L 6080:127.0.0.1:6080 user@server`), tạo profile tên `fb-hungyen-main` (timezone `Asia/Ho_Chi_Minh`, locale `vi-VN`) và bấm **Launch**.
2. Mở `http://127.0.0.1:6080/vnc.html` (nhập `VNC_PASSWORD`), đăng nhập Facebook trên cửa sổ Camoufox, xác nhận 2FA/checkpoint nếu có.
3. Cookie và phiên đăng nhập được lưu bền vững tại `./data/foxprofile` trên máy chủ.

### 4. Import 6 Workflow chuẩn vào n8n

Import các file `stack/0*.json` vào n8n và bật **Active** (workflow 01/06/07 cũ đã bỏ, thay bằng `cahy_ai` và API backend):
1. `02_ThuThap_Facebook_ANTT_PhanDong.json`
2. `03_BangChung_ChupAnh_Facebook_UuTien.json`
3. `04_ThuThap_BaoChi_ANTT.json`
4. `05_BaoCao_XuHuong_DinhKy.json`
5. `08_Nuoi_Phien_Facebook_TuDong.json`
6. `09_ThuThap_TikTok_ANTT.json`

**TikTok (workflow 09):** thêm nguồn vào nhóm **Tiktok** ở mục **Nguồn tin**. Ô nhập nhận 3 dạng, form tự đổi sang link và tự chọn phân loại:

| Gõ vào | Lưu thành | Phân loại | Quét |
| --- | --- | --- | --- |
| `@ten_kenh` | `https://www.tiktok.com/@ten_kenh` | trang cá nhân | Video mới kể từ lần quét trước |
| `#hungyen` | `https://www.tiktok.com/tag/hungyen` | hashtag | Tối đa 30 video gắn hashtag, giữ video trong `TIKTOK_SEARCH_MAX_AGE_DAYS` ngày (mặc định 7) |
| `công an hưng yên` | `https://www.tiktok.com/search/video?q=...` | từ khóa | Kết quả tìm kiếm (~10 video, xếp theo độ liên quan), giữ video trong 7 ngày |

Mỗi giờ (phút :20, 06h–23h) workflow quét `TIKTOK_BATCH_LIMIT` nguồn bằng profile ẩn danh `tiktok-public-anon` qua `/webhook/tiktok_get_posts` (không cần đăng nhập), bỏ link đã có trong `news`, AI lọc video liên quan an ninh trật tự Hưng Yên/Thái Bình (dựa trên mô tả + hashtag), lưu vào `news` kèm `metadata` (tác giả, lượt xem, thích, bình luận, chia sẻ, hashtag, `source_kind`) và chụp ảnh video. Gặp captcha thì báo Telegram và dừng lượt đó.

---

## Lệnh quản trị nhanh

```bash
docker compose up -d --build     # Build và chạy toàn bộ hệ thống
docker compose ps                # Kiểm tra trạng thái các container
docker compose logs -f cahy_agent cahy_ai foxprofile n8n
docker compose down              # Dừng toàn bộ hệ thống (giữ nguyên dữ liệu)
npm test                         # Kiểm thử agent (unit & HTTP integration)
(cd stack/ai-agent && uv run pytest)  # Kiểm thử dịch vụ AI (LangGraph)
```
