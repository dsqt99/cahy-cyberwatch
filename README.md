# CAHY CyberWatch — Hệ thống Giám sát & Điều hành Không gian mạng (All-in-Docker)

Nền tảng giám sát mạng xã hội, thu thập báo chí, chụp ảnh bằng chứng số và điều hành phản bác của **Công an tỉnh Hưng Yên**, đóng gói hoàn toàn bằng **Docker Compose** — triển khai toàn bộ hệ thống chỉ với **1 lệnh duy nhất**.

---

## Kiến trúc All-in-Docker (6 Service)

| Service | Vai trò | Cổng mặc định |
| --- | --- | --- |
| `dashboard` | Giao diện Web React/Vite + Nginx Reverse Proxy (`/`, `/api/`, `/webhook/`) | `0.0.0.0:5690` (public/LAN) |
| `postgres_api` | REST API + JWT Auth + phân quyền RBAC (`admin` ghi / khách xem chỉ đọc) | `127.0.0.1:5434` (nội bộ) |
| `n8n_postgres` | Cơ sở dữ liệu PostgreSQL 16 (`n8n` + `cahy_cyberwatch`) | `127.0.0.1:5435` (nội bộ) |
| `n8n` | Bộ máy tự động hóa 8 workflow thu thập, nuôi phiên, phân tích AI, báo cáo & phản bác | `127.0.0.1:5678` (admin) |
| `cahy_agent` | Webhook Engine (`:5680`): quét bài Facebook trực tiếp qua trình duyệt (`/webhook/fb_get_posts`), chụp bằng chứng số, xuất cookie | `127.0.0.1:5680` (nội bộ) |
| `foxprofile` | Trình duyệt chống phát hiện Camoufox + màn hình ảo Xvfb + **noVNC** để đăng nhập Facebook từ xa | `127.0.0.1:8010` & `:6080` (admin) |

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

Mở `.env` và điền các giá trị thực tế: `POSTGRES_PASSWORD`, `AUTH_TOKEN_SECRET`, `FOXPROFILE_API_TOKEN`, `VNC_PASSWORD`, `OPENAI_API_KEY`, `SERPER_API_KEY`.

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

### 3. Đăng nhập tài khoản Facebook lần đầu (1 lần duy nhất)

1. Mở `http://127.0.0.1:8010` (hoặc qua SSH tunnel: `ssh -L 8010:127.0.0.1:8010 -L 6080:127.0.0.1:6080 user@server`), tạo profile tên `fb-hungyen-main` (timezone `Asia/Ho_Chi_Minh`, locale `vi-VN`) và bấm **Launch**.
2. Mở `http://127.0.0.1:6080/vnc.html` (nhập `VNC_PASSWORD`), đăng nhập Facebook trên cửa sổ Camoufox, xác nhận 2FA/checkpoint nếu có.
3. Cookie và phiên đăng nhập được lưu bền vững tại `./data/foxprofile` trên máy chủ.

### 4. Import 8 Workflow chuẩn vào n8n

Import các file trong thư mục `stack/01_*.json` đến `stack/08_*.json` vào n8n và bật **Active**:
1. `01_HeThong_Auth_Va_DieuKhien.json`
2. `02_ThuThap_Facebook_ANTT_PhanDong.json`
3. `03_BangChung_ChupAnh_Facebook_UuTien.json`
4. `04_ThuThap_BaoChi_ANTT.json`
5. `05_BaoCao_XuHuong_DinhKy.json`
6. `06_TacChien_PhanBac_Va_HangDoi.json`
7. `07_TroLy_AI_PhanTich_Chat.json`
8. `08_Nuoi_Phien_Facebook_TuDong.json`

---

## Lệnh quản trị nhanh

```bash
docker compose up -d --build     # Build và chạy toàn bộ hệ thống
docker compose ps                # Kiểm tra trạng thái các container
docker compose logs -f cahy_agent foxprofile n8n
docker compose down              # Dừng toàn bộ hệ thống (giữ nguyên dữ liệu)
npm test                         # Chạy bộ kiểm thử unit & HTTP integration
```
