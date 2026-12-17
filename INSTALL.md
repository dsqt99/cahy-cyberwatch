# Hướng dẫn Cài đặt & Triển khai Production — CAHY CyberWatch

Tài liệu hướng dẫn từng bước triển khai **CAHY CyberWatch** (All-in-Docker) trên máy chủ mới hoặc máy trạm nội bộ.

---

## 1. Yêu cầu hệ thống

- **OS:** Ubuntu 22.04/24.04 LTS, Debian 12, hoặc Windows 10/11 (Docker Desktop).
- **Phần mềm:** Docker Engine >= 24.x và Docker Compose v2 (`docker compose version`).
- **Phần cứng khuyến nghị:** CPU >= 2 vCPU, RAM >= 4 GB (khuyến nghị 8 GB nếu chạy đồng thời nhiều workflow + Camoufox), ổ cứng trống >= 15 GB.
- **Mạng / IP (quan trọng cho Facebook):**
  - Để nuôi và quét Facebook không cần proxy, máy chủ nên đặt trên **đường truyền Internet Việt Nam (cơ quan / VNPT / Viettel / FPT)**.
  - Nếu đặt trên VPS nước ngoài mà không có proxy VN, Facebook sẽ lệch múi giờ `Asia/Ho_Chi_Minh` và dễ yêu cầu checkpoint.

---

## 2. Lấy mã nguồn & Cấu hình `.env`

```bash
git clone https://github.com/dsqt99/cahy-cyberwatch.git
cd cahy-cyberwatch
cp .env.example .env
```

Mở file `.env` và điền các giá trị thực tế:

| Biến | Bắt buộc | Mô tả |
| --- | --- | --- |
| `APP_PORT` | Có | Cổng Web Dashboard public (mặc định `5690`) |
| `POSTGRES_PASSWORD` | Có | Mật khẩu PostgreSQL (nên đặt chuỗi ngẫu nhiên mạnh) |
| `AUTH_TOKEN_SECRET` | Có | Chuỗi bí mật ký JWT (tạo bằng `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) |
| `FOXPROFILE_API_TOKEN` | Có | Token nội bộ bảo vệ API FoxProfile |
| `VNC_PASSWORD` | Có | Mật khẩu truy cập màn hình trình duyệt từ xa noVNC (`:6080`) |
| `WEBHOOK_TOKEN` | Có | Token nội bộ (header `x-cahy-token`) bảo vệ webhook `cahy_agent:5680` và webhook "Chạy ngay" của workflow 02/04/09 (nút **Quét ngay**); `cahy_ai` cũng dùng để chụp ảnh link trong hàng đợi `news_queue` |
| `NEWS_QUEUE_POLL_SECONDS` | Không | Chu kỳ (giây) `cahy_ai` lấy link chờ trong hàng đợi, mặc định `30`. `NEWS_QUEUE_ENABLED=false` để tắt tiến trình nền |
| `N8N_EXECUTIONS_MAX_AGE_HOURS` / `N8N_EXECUTIONS_MAX_COUNT` | Không | n8n tự xóa lịch sử chạy cũ hơn số giờ này (mặc định `168` = 7 ngày) hoặc vượt số lần chạy (mặc định `5000`). Workflow 04 không lưu dữ liệu các lần chạy thành công (mỗi lần tải ~250MB HTML), chỉ giữ lần lỗi |
| `OPENAI_API_KEY` | Có | API Key cho model AI (workflow thu thập + dịch vụ `cahy_ai`: trợ lý chat, phản bác, báo cáo) |
| `OPENAI_BASE_URL` / `OPENAI_MODEL` | Có | Endpoint tương thích OpenAI (OpenAI hoặc vLLM) và tên model |
| `IMAGE_MODEL` / `IMAGE_SIZE` | Không | Model sinh ảnh minh họa bài phản bác (mặc định `dall-e-3`; vLLM dùng vd `z-image-turbo`) |
| `LLM_DISABLE_THINKING` | Không | Tắt chế độ suy nghĩ của Qwen3 trên vLLM (mặc định tự bật khi không dùng api.openai.com) |
| `N8N_API_KEY` | Sau khi cài n8n | Tạo trong n8n (`Settings -> n8n API`) để Dashboard đồng bộ trạng thái workflow |
| `FB_CRAWL_PROFILE` | Có | Mặc định `fb-public-anon` (tạm ẩn danh); đổi sang `fb-hungyen-main` khi nick chính sẵn sàng |
| `FB_ALLOW_ANONYMOUS` | Có | `true` khi chạy tạm ẩn danh; `false` khi dùng nick chính |
| `FB_BATCH_LIMIT` | Có | Số trang FB quét mỗi giờ, tối đa `50`, khoảng 22 giây/trang (nick mới: `5`, tăng lên `10–15` sau 1–2 tuần; quét ẩn danh: đặt ≥ số trang để quét hết mỗi lượt) |

---

## 3. Khởi chạy toàn bộ 8 Service Docker

```bash
docker compose up -d --build
```

Kiểm tra trạng thái tất cả container:

```bash
docker compose ps
```

Các cổng dịch vụ sau khi khởi động:
- **Dashboard Web:** `http://localhost:5690` (hoặc `http://<server-ip>:5690`)
- **n8n Studio (chỉ localhost / SSH tunnel):** `http://127.0.0.1:5678`
- **FoxProfile Panel (admin):** `http://127.0.0.1:8010`
- **noVNC xem màn hình trình duyệt (admin):** `http://127.0.0.1:6080/vnc.html`
- **Dịch vụ AI `cahy_ai`** (LangGraph, không mở cổng ra ngoài): đi qua Dashboard tại `/api/ai/*`, tài liệu API `http://localhost:5690/api/ai/docs`

> **Tài khoản đăng nhập Dashboard mặc định** (khởi tạo trong `stack/postgres/init-cahy-db.sql`):
> - **Quản trị (`admin`):** `admin@cahy.gov.vn` / `CAHY@2026`
> - **Cán bộ xem (`guest`):** `canbo@cahy.gov.vn` / `CAHY@2026`
> *(Khuyến nghị đổi mật khẩu sau khi đăng nhập lần đầu).*

---

## 4. Import 6 Workflow vào n8n

Mở n8n (`http://127.0.0.1:5678`), tạo tài khoản Owner lần đầu, sau đó import 6 workflow trong thư mục `stack/` (hoặc chạy trực tiếp bằng CLI trong container):

```bash
for f in /workflows/0*.json; do
  docker exec cahy_n8n_local n8n import:workflow --input="$f"
done
```

Danh sách 6 workflow:
1. `02_ThuThap_Facebook_ANTT_PhanDong.json` — Thu thập bài viết Facebook (ANTT & Phản động)
2. `03_BangChung_ChupAnh_Facebook_UuTien.json` — Chụp ảnh bằng chứng bài viết Facebook
3. `04_ThuThap_BaoChi_ANTT.json` — Thu thập báo chí điện tử
4. `05_BaoCao_XuHuong_DinhKy.json` — Tổng hợp báo cáo xu hướng định kỳ
5. `08_Nuoi_Phien_Facebook_TuDong.json` — Nuôi phiên Facebook tự động (an toàn, chỉ đọc): 4 lượt/ngày lúc 08:40, 11:40, 16:40, 20:40 (trễ ngẫu nhiên 0–6 phút), mỗi lượt 3–5 phút cuộn bảng tin rồi đọc 2 trang/nhóm ngẫu nhiên trong danh sách theo dõi. Không like, không tham gia nhóm. Lịch sử từng lượt lưu ở bảng `fb_warmup_log`
6. `09_ThuThap_TikTok_ANTT.json` — Thu thập video TikTok (ẩn danh)

Workflow 02, 04, 09 có thêm webhook nội bộ `cahy-run-facebook` / `cahy-run-news` / `cahy-run-tiktok` cho nút **Quét ngay** (agent gọi kèm `WEBHOOK_TOKEN`; sai token thì workflow dừng ngay).

> Workflow 01 (Auth & điều khiển), 06 (Phản bác AI) và 07 (Trợ lý chat) **đã bỏ**, thay bằng dịch vụ `cahy_ai` và API của `postgres_api` / `cahy_agent` (đăng nhập `/api/auth/login`, trợ lý chat `/api/ai/chat`, phản bác `/api/ai/rebuttals/*`, hàng đợi link `/api/news-queue` + `/api/ai/news-queue`, bóc tách `/api/ai/extract`, quét ngay `/api/agent/trigger-collection`). Hệ thống đang chạy bản cũ có 3 workflow này thì xóa chúng trong n8n.

Sau khi import:
- Vào **Settings -> n8n API** tạo API Key và dán vào `N8N_API_KEY` trong `.env`, rồi chạy `docker compose up -d cahy_agent` để Dashboard điều khiển được n8n.
- Cấu hình thông báo **Telegram Bot** ngay trên Dashboard tại mục **Quản trị & Điều hành -> Thông báo** (hoặc credential Telegram trong n8n).

---

## 5. Thiết lập Crawl & Nuôi nick Facebook

### Giai đoạn A: Chạy tạm ngay bằng profile ẩn danh (`fb-public-anon`)
Hệ thống đã cấu hình sẵn chế độ tạm thời cho Fanpage/nhóm công khai trong lúc chưa có nick chính:
- Tạo profile `fb-public-anon` (`os_type: linux`, `timezone: Asia/Ho_Chi_Minh`, `locale: vi-VN`) trên Dashboard (**Tự động hóa -> Tài khoản FB & Bằng chứng**) hoặc trong `data/foxprofile/profiles.json`.
- Giữ `.env` ở chế độ mặc định:
  ```env
  FB_CRAWL_PROFILE=fb-public-anon
  FB_ALLOW_ANONYMOUS=true
  FB_BATCH_LIMIT=5
  ```
- Bật **Active** cho WF `02` và WF `03` (lưu ý chỉ giữ **1 bản WF `03`** duy nhất trên n8n).

### Giai đoạn B: Chuyển sang nick Facebook chính (`fb-hungyen-main`)
1. Tạo tài khoản Facebook mới trên điện thoại/trình duyệt thật, bật 2FA, dùng tay nhẹ 2–3 ngày đầu.
2. Xuất **Cookie-Editor JSON** từ trình duyệt thật → vào Dashboard **Tự động hóa -> Tài khoản FB & Bằng chứng -> Nạp Cookie FB** cho profile `fb-hungyen-main` (`os_type: linux`).
3. Chỉ bật **WF `08` (Nuôi phiên Facebook tự động)** chạy 3–4 ngày đầu để Meta làm quen với trình duyệt Camoufox Linux.
4. Khi ổn định, cập nhật `.env` và khởi động lại `n8n`:
   ```env
   FB_CRAWL_PROFILE=fb-hungyen-main
   FB_ALLOW_ANONYMOUS=false
   FB_BATCH_LIMIT=10
   ```
   ```bash
   docker compose up -d n8n
   ```

---

## 6. Di chuyển dữ liệu từ máy cũ sang Prod (tùy chọn)

Nếu muốn mang toàn bộ nguồn tin (76 nguồn), bài viết đã thu thập và cấu hình sang máy Prod mới:

```bash
# Trên máy cũ: sao lưu DB cahy_cyberwatch
docker exec cahy_n8n_postgres pg_dump -U postgres -d cahy_cyberwatch > cahy_cyberwatch.sql

# Trên máy Prod (sau khi đã docker compose up -d): khôi phục DB
cat cahy_cyberwatch.sql | docker exec -i cahy_n8n_postgres psql -U postgres -d cahy_cyberwatch
```

---

## 7. Bảo mật Production & Lệnh vận hành

- Không mở trực tiếp các cổng `5434`, `5435`, `5678`, `5680`, `6080`, `8010` ra Internet; chỉ dùng `127.0.0.1` + SSH Tunnel khi quản trị:
  ```bash
  ssh -L 5678:127.0.0.1:5678 -L 6080:127.0.0.1:6080 -L 8010:127.0.0.1:8010 user@server-ip
  ```
- Đặt **Nginx / Caddy / Cloudflare Tunnel (HTTPS)** trỏ vào `http://127.0.0.1:5690` cho người dùng cuối.
- **Kích hoạt Langfuse v4 Tracing cho Chatbot (tùy chọn):**
  1. Nếu gắn domain cho Langfuse, cập nhật `LANGFUSE_NEXTAUTH_URL=https://langfuse.yourdomain.com` trong `.env` và trỏ reverse proxy HTTPS về `http://127.0.0.1:3100`, sau đó `docker compose up -d langfuse langfuse_worker`.
  2. Truy cập Langfuse (`http://127.0.0.1:3100` hoặc domain vừa gắn) → đăng ký tài khoản → tạo Project → **Settings -> API Keys -> Create new API keys**.
  3. Dán `LANGFUSE_PUBLIC_KEY=pk-lf-...` và `LANGFUSE_SECRET_KEY=sk-lf-...` vào `.env`, rồi chạy `docker compose up -d cahy_ai n8n` để Trợ lý AI tự động đẩy trace OTLP về Langfuse.
- **Các lệnh thường dùng:**
  ```bash
  docker compose up -d --build               # Cập nhật & build lại toàn bộ
  docker compose logs -f cahy_agent n8n      # Xem log realtime
  npm test                                   # Chạy bộ kiểm thử backend agent
  ```
