# DiffFox v0.7 · Hướng dẫn mở thử Prototype UX (DF-703 · Chặng A)

Prototype này là bản **mô phỏng ngoại tuyến 100%** phục vụ Cổng duyệt UX **Chặng A (AC8)** theo **PLAN v2 (`v2-3f007788c0`)**. Chưa sửa bất kỳ tệp mã sản phẩm nào (`src/`, `web/`, `bin/`, `dist/`, `scripts/`).

- **Không gọi mạng, không token, không AI/GitHub thật, không tự sửa mã, không tự approve.**
- **English mặc định**, chuyển **EN / VI** tức thì giữ nguyên 100% thứ tự nhóm và mục.
- **Khóa phạm vi:** Chỉ DF-703 (`#flow-groups` đặt dưới `#risk-overview` DF-701 và trên `.manual-strip`, bảo toàn `#business-summary` DF-702 + `#bsum-blocker-bar`). Không chứa gom cụm AST (DF-705).

## Cách mở nhanh

Mở trực tiếp tệp `prototype/v0.7-df703/index.html` bằng trình duyệt (Chrome / Edge / Firefox / Safari). Toàn bộ tệp dùng classic script + CSS thuần nên an toàn khi mở qua `file://`.

## 3 trạng thái UX (6 kịch bản con)

1. **Nhóm 1 · Luồng chính & PR lớn (`PR #812` · `main-large-flows`):**
   - Bảo toàn `#verdict` → `#business-summary` (`#bsum-blocker-bar` trên khung đầu `1366×900` & `375×812`) → `#risk-overview` (7 lỗi chặn, Top 5 + `+2`) → `#flow-groups`.
   - 4 luồng (`Priority flows` mặc định Top 3 + `Show all (4)`), dải tín hiệu CI cấp PR tách riêng (`#fg-pr-level-strip`), tab `Shared changes`, tab `Unassigned` chứa hunk ngoài AST `src/pricing/discount.ts:L1–L4`, config hunk `config/billing-rates.json:L8–L11`, tệp nhị phân `assets/invoice-stamp.png` và tệp diff bị cắt `src/generated/currency-table.ts`.
   - Bấm `Open diff` / `View code` mở `.code-line.cited` (kể cả dải dòng `L1–L4`) trong `1` chạm; `Esc` trả đúng tab và vị trí cuộn.
2. **Nhóm 2 · Hai ca review PLAN v1 & Thiếu dữ liệu:**
   - `PR #818` (`mixed-and-shared-proof`): tập trung trực quan 2 quy tắc chốt mới:
     - **(a) Tệp hỗn hợp AST + ngoài AST + hunk 2 vế + dòng xóa riêng + tệp nhị phân:** `src/pricing/discount.ts` có `applyDiscount()` phủ hunk `L28–L31` (bị trừ sạch, `0` đếm chồng); hunk dư cả 2 vế `Current L1–L4 / Old L1–L3` tính `1` đơn vị & xem cả 2 vế; hunk xóa riêng `Old L52–L54` tính `1` đơn vị (`side: 'old'`); cộng `assets/receipt-logo.bin` tính `1` đơn vị cấp tệp (`Unique: 6`).
     - **(b) Thay đổi chung 2 luồng + test fail 1 luồng + CI cấp PR:** `Flow A` (`blocker=1`, `P0`, tín hiệu `■`, đầu thẻ `◆ [INFERENCE · Mixed: entry proved, static edge]`, thành viên `checkoutSubmit` giữ `■` và `applyDiscount` giữ `◆`), `Flow B` (`blocker=0`, không gắn `■`, căn cứ xếp nhóm `◆`), `ci-pr-smoke` nằm riêng ở `#fg-pr-level-strip` (`0` cộng vào nhóm).
   - `PR #821` (`missing-unassigned-incomplete`): `0` luồng gán được, CI pending/thiếu, biểu ngữ `PR is NOT verified safe`, `Approve (locked)` disabled.
3. **Nhóm 3 · `HEAD` đổi & Thu hồi quyền:**
   - `PR #830` (`edge-head-changed`): `[STALE · OLD HEAD]`, tách sang `Stale: N`, `View old snapshot`, `Reload latest`, toggle `revokeOldPath`.
   - `PR #840` (`edge-partial-revoke`):
     - `revokeVault`: loại mắt xích `B` (`src/canary-vault.ts`) trong `A → B → C` (báo `[interrupted · restricted scope]`, không tạo cạnh `A → C`), loại hunk span `L45–L49` bị thu hồi trước khi dựng nhãn/hash/đếm (giữ lại hunk `L1–L4` còn quyền), loại tệp nhị phân canary (giữ tệp nhị phân còn quyền).
     - `revokeFlowA`: loại toàn bộ `Flow A` dùng chung `applyDiscount` với `Flow B` → hạ nhãn chia sẻ, `0` rò tên `Flow A` hay canary sang `Flow B`.
     - `directEdgeAC`: toggle đối chứng thêm cạnh trực tiếp thật `(A → C)` còn quyền.
   - `PR #845` (`edge-full-revoke`): chỉ còn 1 thẻ trung lập `▲ [MISSING DATA]` ở mỗi khối, `0` luồng/đơn vị/liên kết, `0` rò canary.

## Query parameters hỗ trợ mở nhanh

`?scenario=<id>&lang=en|vi&flowTab=priority|risk|shared|unassigned&flowExpanded=0|1&flowCollapsed=0|1&sumTab=behavior|flows|questions&riskTab=priority|blockers|risks|missing|remaining|all&grayscale=0|1&code=<itemId>&revokeVault=0|1&revokeFlowA=0|1&directEdgeAC=0|1&revokeOldPath=0|1`

## Kiểm thử tự động

```sh
node --test test/prototype-v07-df703.test.mjs
```
