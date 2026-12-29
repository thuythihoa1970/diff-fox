# DiffFox v0.7 · Hướng dẫn mở thử Prototype UX (DF-701 · Chặng A)

Prototype này là bản **mô phỏng ngoại tuyến 100%** phục vụ Cổng duyệt UX **Chặng A (AC8)** theo **PLAN v2 (`v2-062159339b`)**. Chưa sửa bất kỳ tệp mã sản phẩm nào (`src/`, `web/`, `bin/`, `dist/`).

- **Không gọi mạng, không token, không AI/GitHub thật, không tự sửa mã, không tự approve.**
- **English mặc định**, chuyển **EN / VI** tức thì không đổi thứ tự mục.
- **Khóa phạm vi:** không chứa gom cụm AST hay phát hiện ngoại lệ nhóm lặp (thuộc DF-705).

## Cách mở nhanh

Mở trực tiếp tệp `prototype/v0.7/index.html` bằng trình duyệt (Chrome / Edge / Firefox / Safari). Toàn bộ tệp là classic script + CSS thuần nên an toàn khi mở qua `file://`.

## 3 trạng thái UX (6 kịch bản con)

1. **Luồng chính (`> 5` blocker):**
   - `PR #512 · 7 blocker + 22 ít rủi ro`: Top 5 hiện 5 lỗi chặn + dải **`■ +2 more blockers outside Top 5`** kèm nút 1 chạm **`Show all blockers (7)`**.
   - Bấm **`View code`** (`1` chạm) mở đúng dòng `.line.cited`; bấm **`Esc`** hoặc **`Back to overview (Esc)`** quay lại giữ nguyên tab.
   - Chuyển **`EN` ↔ `VI`** để kiểm tra thứ tự mục giữ nguyên 100%.
   - Bật **`Grayscale: ON`** để kiểm tra 3 lớp (`■ [EVIDENCE]`, `▲ [MISSING DATA]`, `◆ [INFERENCE]`).
2. **Thiếu / mâu thuẫn dữ liệu:**
   - `PR #518`: thiếu CI, mâu thuẫn `Issue #410 ↔ PR #518`, `cappedRefs`, phạm vi diff chưa đủ.
   - `PR #521`: `0` rủi ro nhưng còn dữ liệu thiếu → hiện biểu ngữ **`▲ [MISSING DATA]`** cảnh báo **chưa thể coi PR an toàn**, giữ khóa **`Approve`**.
3. **Lỗi, `HEAD` đổi & thu hồi quyền:**
   - `HEAD changed (9a4c1d2 -> e7b3f80)`: thẻ đầu danh sách + **`Reload latest`**, mục cũ mang nhãn **`[STALE · OLD HEAD]`** (tách khỏi số đếm hợp lệ), nút mã đổi thành **`View old snapshot`**. Thử tick **`Revoke old snapshot path (src/secret-billing.ts)`** để kiểm tra lọc quyền áp dụng cả cho liên kết bản cũ.
   - `Partial revoke (multi-source)`: bật/tắt **`Revoke Issue #410`** và **`Revoke src/canary-vault.ts`**. Khi thu hồi 1 nguồn trong mục đa nguồn, toàn bộ **tiêu đề, phân loại, nhãn nguồn, lý do, số đếm và liên kết** đều được tính lại từ nguồn còn quyền (0 rò canary).
   - `Full revoke / lease expired`: chỉ còn **1 thẻ trung lập** `▲ [MISSING DATA]` + bộ đếm blocker trung lập bị ẩn.

## Query parameters hỗ trợ mở nhanh

`?scenario=<id>&lang=en|vi&tab=priority|blockers|risks|missing|remaining|all&grayscale=0|1&code=<itemId>&revokeIssue=0|1&revokeVault=0|1&revokeOldPath=0|1`

## Kiểm thử tự động

```sh
node --test test/prototype-v07-df701.test.mjs
```
