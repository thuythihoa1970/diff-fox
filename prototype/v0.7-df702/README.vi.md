# DiffFox v0.7 · Hướng dẫn mở thử Prototype UX (DF-702 · Chặng A)

Prototype này là bản **mô phỏng ngoại tuyến 100%** phục vụ Cổng duyệt UX **Chặng A (AC8)** theo **PLAN v2 (`v2-bbee6638de`)**. Chưa sửa bất kỳ tệp mã sản phẩm nào (`src/`, `web/`, `bin/`, `dist/`).

- **Không gọi mạng, không token, không AI/GitHub thật, không tự sửa mã, không tự approve.**
- **English mặc định**, chuyển **EN / VI** tức thì giữ nguyên 100% thứ tự mục.
- **Khóa phạm vi:** Chỉ DF-702, giữ nguyên `#risk-overview` DF-701 bên dưới `#business-summary`; không chứa gom cụm AST (DF-705).

## Cách mở nhanh

Mở trực tiếp tệp `prototype/v0.7-df702/index.html` bằng trình duyệt (Chrome / Edge / Firefox / Safari). Toàn bộ tệp dùng classic script + CSS thuần nên an toàn khi mở qua `file://`.

## 3 trạng thái UX (7 kịch bản con)

1. **Luồng chính & PR lớn (`PR #712` · `main-large-blocker`):**
   - Cả 3 nhóm (`Behavior`, `Affected flows`, `Questions & Conflicts`) đều có dữ liệu, mặc định mở `Behavior` (Top 2 + `Show all`).
   - Dải chỉ báo lỗi chặn ghim **`#bsum-blocker-bar`** hiện ngay khung đầu trên cả `1366×900` và `375×812`.
   - `View top blocker` mở thẳng dòng `.code-line.cited` trong `1` chạm; `Jump to blockers (7)` → `View code` trong `2` chạm (`≤ 2`). `Esc` quay lại đúng tab và vị trí cuộn.
2. **Thiếu / mâu thuẫn dữ liệu:**
   - `PR #724` (`missing-ci-green-no-before`): CI job xanh trên HEAD chỉ xác nhận job; vế Trước chưa đo giữ `▲ [MISSING DATA]`, yêu cầu Issue #430 giữ riêng `● [STATED REQ]`, vế Sau đo trực tiếp HEAD giữ `■ [EVIDENCED CHANGE]`.
   - `PR #718` (`missing-conflict-incomplete`): mâu thuẫn `Issue #410 ↔ PR #718`, `cappedRefs`, CI thiếu/đang chờ.
   - `PR #721` (`missing-zero-signals-not-safe`): `0` tín hiệu nhưng dữ liệu thiếu → hiện **`▲ [MISSING DATA]`** nêu rõ **chưa xác minh an toàn**, giữ khóa **`Approve`**.
3. **Lỗi, `HEAD` đổi & thu hồi quyền:**
   - `PR #730` (`edge-head-changed`): `[STALE · OLD HEAD]`, tách sang `Stale: N`, `View old snapshot`, `Reload latest`, toggle `revokeOldPath`.
   - `PR #740` (`edge-partial-revoke`):
     - Thu hồi riêng **vế Trước** hoặc **vế Sau** của mục hành vi (`src/canary-vault.ts`): dựng lại tiêu đề hoàn toàn từ nguồn còn quyền, thay vế mất quyền bằng thông điệp trung lập `▲ [MISSING DATA]` (`Restricted scope`), giữ nguyên `■ [EVIDENCED CHANGE]` và đích mã đúng snapshot (`src/pricing.ts:18` / `:12`), 0 rò canary ở EN/VI.
     - Thu hồi `Issue #410` → mâu thuẫn 2 nguồn bị hạ cấp `◆ [INFERENCE]`, dựng lại nhãn/nguồn, 0 rò canary.
     - Thu hồi Node `B` (`src/canary-vault.ts`) trong chuỗi `A → B → C` → **không tạo cạnh `A → C`**, báo `[interrupted · restricted scope]`, 0 rò canary.
     - Bật toggle đối chứng **`Control: add permitted direct edge (A → C)`** → chỉ khi có cạnh trực tiếp còn quyền trong `model.edges` mới giữ `A → C`.
   - `PR #745` (`edge-full-revoke`): chỉ còn 1 thẻ trung lập `▲ [MISSING DATA]`, 0 rò canary trên toàn DOM.

## Query parameters hỗ trợ mở nhanh

`?scenario=<id>&lang=en|vi&sumTab=behavior|flows|questions&sumExpanded=0|1&sumCollapsed=0|1&riskTab=priority|blockers|risks|missing|remaining|all&grayscale=0|1&code=<itemId>&revokeIssue=0|1&revokeVault=0|1&directEdgeAC=0|1&revokeOldPath=0|1`

## Kiểm thử tự động

```sh
node --test test/prototype-v07-df702.test.mjs
```
