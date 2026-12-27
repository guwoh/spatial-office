# Spatial Office — Văn phòng 3D quản lý Terminal & AI CLI

[English (README.md)](README.md)

**Spatial Office** (`v0.1 preview`) là ứng dụng web chạy cục bộ giúp quản lý nhiều cửa sổ terminal thật và AI CLI (`Claude Code`, `Gemini CLI`, `Codex CLI`, `Bash`, `tmux`, `PowerShell`, `CMD`) dưới dạng một **tòa nhà 3D isometric nhiều tầng** trên máy tính hoặc máy tính bảng cảm ứng — không cần cloud, không tốn token điều phối.

Mỗi thư mục dự án là một tầng (`1F`, `2F`, `3F`...), mỗi phòng là một phiên terminal thật; khi agent cần bạn xác nhận (`WAITING_INPUT`), khung phòng sẽ nháy đỏ ngay trên sơ đồ tòa nhà.

---

## Yêu cầu hệ thống

- **Node.js `>= 22.5.0`** (bắt buộc vì dùng `node:sqlite` tích hợp sẵn).
- **Ubuntu / Linux (tùy chọn):** cài `sudo apt install tmux` nếu muốn dùng chế độ terminal bền vững `tmux`.
- **Windows 10/11:** hỗ trợ sẵn **PowerShell** (`pwsh.exe` / `powershell.exe`) và **CMD** (`cmd.exe`). Nếu `node-pty` cần biên dịch native trên máy, cài thêm *Visual Studio Build Tools (Desktop development with C++)*.

---

## Cài đặt & chạy nhanh

### Ubuntu / Linux

```bash
git clone https://github.com/guwoh/spatial-office.git
cd spatial-office
chmod +x start-ubuntu.sh
./start-ubuntu.sh
```

Hoặc chạy thủ công:

```bash
npm install
npm run build
npm run start:demo   # Mở kèm 3 phòng mẫu để trải nghiệm ngay
# hoặc: npm start    # Chế độ làm việc thật (tự động Auto-Resume)
```

### Windows (PowerShell / CMD)

```powershell
git clone https://github.com/guwoh/spatial-office.git
cd spatial-office
.\start-windows.bat
```

Mở trình duyệt vào **http://127.0.0.1:47831**.

---

## Các lệnh thường dùng

| Lệnh | Tác dụng |
|---|---|
| `npm start` | Khởi chạy trên `http://127.0.0.1:47831` và tự mở lại các phòng đang chạy trước khi tắt |
| `npm run start:demo` | Khởi chạy kèm 3 phòng mẫu (`Interactive Terminal`, `Build Worker`, `Approval Gate`) |
| `npm run status` | Kiểm tra PID, URL và số phòng đang hoạt động |
| `npm run stop` | Dừng sạch server (`SIGTERM` trên Linux, `taskkill /T /F` trên Windows) |
| `npm run test:vitest` | Chạy bộ test unit & integration |
| `npm run qa:e2e` | Chạy kiểm thử tự động Playwright trên cổng cô lập |

---

## Tài liệu đầy đủ, kiến trúc & giới hạn

Xem bản đầy đủ tại **[README.md](README.md)** cho:
- Ảnh demo thực tế (Desktop & Tablet) và sơ đồ kiến trúc.
- Biến môi trường (`SO_PORT`, `SO_ALLOWED_ROOTS`, `SO_ALLOWED_ORIGINS`, `SO_RUNTIME_DIR`).
- Hướng dẫn truy cập từ xa an toàn qua **Tailscale Serve** cho iPad / Android Tablet.
- Trạng thái kiểm thử thực tế (Ubuntu đã kiểm chứng E2E 100%; Windows đã triển khai & kiểm thử unit, chưa smoke-test trực tiếp trên máy Windows vật lý) và thông tin bản quyền.
