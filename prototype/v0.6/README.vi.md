# DiffFox v0.6 · Hướng dẫn mở thử Prototype tương tác (DF-601)

Prototype này là bản **mô phỏng ngoại tuyến 100%** (tiếng Việt) cho thiết kế trải nghiệm review PR lớn do AI tạo. **Không cần cài đặt, không cần token, không gọi mạng, không gọi AI/GitHub thật, không đăng nhận xét hay merge.**

## Cách mở nhanh nhất

1. Mở trực tiếp tệp `prototype/v0.6/index.html` bằng trình duyệt (Chrome / Edge / Firefox / Safari).
2. Không bị lỗi CORS khi mở qua `file://` vì toàn bộ dữ liệu (`data.js`), logic (`app.js`) và giao diện (`styles.css`) đều là tài nguyên cục bộ thuần (không dùng ES module, không tải font/CDN ngoài).

## Kịch bản bấm thử 9 màn hình (PR mẫu #482 · 108 tệp · `v1 → v2`)

1. **Bắt đầu (`start`):** Chọn URL PR mẫu hoặc repo cục bộ giả lập rồi bấm **Kết nối giả lập & mở danh sách PR**. Thử thêm hai nút **Thiếu quyền** và **Tải lỗi** (kèm **Thử lại**).
2. **Danh sách PR (`queue`):** Xem PR được xếp theo rủi ro; bấm **Bắt đầu review** ở PR #482 (1 thao tác sau kết nối, tổng ≤3 thao tác).
3. **Tổng quan (`overview`):**
   - Nhóm **92 tệp lặp** mặc định thu gọn, nhưng **1 ngoại lệ rủi ro cao (`adapter-47-enterprise.ts`)** luôn được tách nổi rõ ràng.
   - Bấm **Mở rộng 92 tệp** để tìm/lọc trong nhóm lặp.
   - Xem mục **Phạm vi bỏ sót** (4 tệp ngoài JS/TS + 2 điểm gọi động).
4. **Yêu cầu (`requirements`):** Xem nguồn `Issue #410` và mâu thuẫn cờ `newDiscountEngine`; thử nút **Mô phỏng thiếu Issue/CI** hoặc mở **PR #489**.
5. **Sơ đồ (`diagram`):** Chuyển đổi `Luồng dữ liệu / Sequence / Lifecycle` và `Trước PR / Sau PR / So sánh`. Nét liền là **`[BẰNG CHỨNG]`**, nét đứt là **`[SUY LUẬN]`** (đọc rõ ngay cả khi bỏ màu). Bấm vào nút trên sơ đồ để truy vết cảnh báo.
6. **Code 3 tầng (`code3way`):** So sánh `Gốc / Hiện tại / Đề xuất`, xem bảng đánh đổi, nhập lý do và chọn **Giữ nguyên hiện tại** hoặc **Chấp nhận hướng sửa đề xuất**.
7. **Truy vết (`trace`):** Từ cảnh báo nhảy thẳng tới dòng code tô sáng + test liên quan (1 chạm, ≤2 thao tác). Bấm **Quay lại** hoặc phím **`Esc`** để về đúng màn hình trước, giữ nguyên vị trí cuộn và bộ lọc.
8. **Sau push (`rereview`):** Bấm **Mô phỏng HEAD đổi → v2 (e7b3f80)** để xem:
   - `ALERT-02` (`reconcile-handler.ts`), `ALERT-04` (`discount-engine.ts`) và CI `v1` chuyển sang **mất hiệu lực**.
   - `ALERT-01` (`adapter-47-enterprise.ts`), `ALERT-03` (`feature-flags.ts`) và tiến độ 91 tệp lặp được **giữ nguyên**.
9. **Tổng kết (`summary`):** Kiểm tra lý do chặn, soạn nhận xét, sao chép hoặc tải Markdown. Nút **Approve** luôn bị khóa (không tự approve).

## Kiểm chứng 0 gọi mạng

Mở DevTools → tab **Network**, tải lại `prototype/v0.6/index.html` và bấm qua cả 9 màn hình: không có request mạng ngoài nào phát sinh.

## Chạy kiểm thử tự động

```sh
node --test test/prototype-v06.test.mjs
```

Đặc tả UX đầy đủ, bảng đo thao tác so với `v0.5` và phương pháp pilot người dùng thật nằm tại `docs/v0.6/ux-spec.vi.md`.
