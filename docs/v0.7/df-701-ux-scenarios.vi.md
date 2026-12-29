# Kịch bản & Prototype UX · DF-701 · Tổng quan PR ưu tiên rủi ro (Chặng A)

- **Issue kế hoạch:** [thuythihoa1970/diff-fox#50](https://github.com/thuythihoa1970/diff-fox/issues/50)
- **Kế hoạch đã duyệt:** `PLAN v2` ([`v2-062159339b`](https://github.com/thuythihoa1970/diff-fox/issues/50#issuecomment-8179407555))
- **Nền đối chiếu:** [`main` `35ed6f3c`](https://github.com/thuythihoa1970/diff-fox/commit/35ed6f3c5536e3c23bc13996d9df78efe5fea709)
- **Prototype tương tác ngoại tuyến:** `prototype/v0.7/index.html` (hướng dẫn mở tại `prototype/v0.7/README.vi.md`)
- **Kiểm thử tự động prototype:** `test/prototype-v07-df701.test.mjs`
- **Phạm vi lượt này (AC8 — Chặng A):** **Chỉ bàn giao kịch bản, prototype, ảnh chụp Chrome CDP và test prototype.** Tuyệt đối **chưa sửa** bất kỳ tệp mã sản phẩm nào (`src/`, `web/`, `bin/`, `dist/`, `package.json`, `package-lock.json`).

> **Tuyên bố trung thực dữ liệu & đo lường:** Toàn bộ PR mẫu (`#512`, `#518`, `#521`, `#604`), cảnh báo, đoạn mã và chuỗi canary trong tài liệu/prototype là **dữ liệu mô phỏng ngoại tuyến 100%** (0 mạng ngoài, 0 token, 0 AI/GitHub thật, không tự sửa mã, không tự approve). Các chỉ số trải nghiệm reviewer người thật (**1–3 phút hiểu tổng quan**, **giảm 50–70% thời gian mà không tăng bỏ sót nghiêm trọng**) hiện vẫn là **`n = 0` (chưa đo)**.

---

## 1. Phạm vi khóa cứng & Quy ước thị giác (Grayscale-safe)

- **Đúng phạm vi DF-701:** Chỉ thiết kế khối tổng quan PR ưu tiên rủi ro `#risk-overview` đặt ngay dưới `#verdict` (không gom cụm AST hay phát hiện ngoại lệ nhóm lặp — phần đó thuộc **DF-705**).
- **Ngôn ngữ:** **English mặc định**, chuyển **`EN ↔ VI`** tức thì không reload và giữ nguyên **100% thứ tự mục** bằng khóa chuẩn độc lập ngôn ngữ `(priorityRank, epistemicRank, categoryRank, canonicalKey)`.
- **3 lớp tri thức + trạng thái cũ (phân biệt bằng ký hiệu + chữ + kiểu viền, đọc rõ khi bỏ màu):**
  - `■ [EVIDENCE]` / `■ [BẰNG CHỨNG]` — viền trái liền đậm (`5px solid`).
  - `▲ [MISSING DATA]` / `▲ [DỮ LIỆU THIẾU]` — viền trái chấm (`5px dotted`).
  - `◆ [INFERENCE]` / `◆ [SUY LUẬN]` — viền trái đứt (`5px dashed`).
  - `[STALE · OLD HEAD]` / `[CŨ · HEAD ĐÃ ĐỔI]` — viền trái kép (`5px double`), tách hẳn khỏi bộ đếm hợp lệ (`Stale: N`).

---

## 2. Trạng thái 1 · Luồng chính & PR lớn có `> 5` blocker (`main-large-overflow`)

Mô phỏng `PR #512` (42 tệp đổi) gồm **7 lỗi chặn (`P0`)**, **3 rủi ro cao (`P1`)**, **2 mục thiếu dữ liệu (`P2`)** và **22 mục ít rủi ro (`P3` / `Remaining`)**. Không sử dụng gom cụm AST (DF-705).

```text
+----------------------------------------------------------------------------+
| [VERDICT] Needs further review                          [Approve (locked)] |
+----------------------------------------------------------------------------+
| Risk-first PR overview        [■ Evidence: 6] [▲ Missing: 2] [◆ Infer: 26] |
| [Priority (Top 5)] [Blockers (7)] [Risks (10)] [Missing (2)] [Remaining 22]|
+----------------------------------------------------------------------------+
| ■ [EVIDENCE] P0  HEAD CI failed · billing-unit (21.5892 != 21.59) [View]   |
| ■ [EVIDENCE] P0  New syntax error · unexpected token in switch    [View]   |
| ■ [EVIDENCE] P0  Reviewer marked FAIL · expired lease accepted    [View]   |
| ■ [EVIDENCE] P0  Behavior check failed · coupon cap (25% vs 10%)  [View]   |
| ■ [EVIDENCE] P0  TS contract mismatch · idempotencyKey removed    [View]   |
+----------------------------------------------------------------------------+
| ■ +2 more blockers outside Top 5                [Show all blockers (7)]    |
+----------------------------------------------------------------------------+
| 22 additional low-risk items are available outside Top 5. [View remaining] |
+----------------------------------------------------------------------------+
```

**Hành vi chính đã kiểm chứng trên Chrome CDP:**
- Mặc định hiện Top 5 ưu tiên cao nhất; **dải cảnh báo nổi `■ +2 more blockers outside Top 5`** xuất hiện ngay dưới Top 5.
- Nhấn **`Show all blockers (7)`** (`1` thao tác) mở đủ cả 7 blocker (gồm cả 2 lỗi `◆ [INFERENCE]` về bỏ `await` và bỏ null guard).
- Nhấn **`View code`** (`1` thao tác, đạt `≤ 2`) mở Code Inspector cạnh bên, tô sáng đúng dòng `.code-line.cited`; nhấn **`Esc`** hoặc **`Back to overview (Esc)`** đóng inspector và giữ nguyên tab trước đó.
- Chuyển **`EN → VI`** giữ nguyên thứ tự chính xác của toàn bộ ID mục.
- Nút **`Approve (locked)`** luôn ở trạng thái `disabled`.

![Luồng chính Top 5 và dải cảnh báo +2 blocker ngoài Top 5 (EN)](screenshots/01-main-en-overflow-top5.png)

![Sau 1 chạm Show all blockers (7) — mở đủ toàn bộ 7 lỗi chặn](screenshots/02-main-en-all-blockers-expanded.png)

![Sau 1 chạm View code — tô sáng .line.cited và nút Quay lại (Esc)](screenshots/03-main-en-jump-to-code.png)

![Chuyển sang Tiếng Việt — thứ tự mục giữ nguyên 100% so với EN](screenshots/04-main-vi-locale-stable.png)

---

## 3. Trạng thái 2 · Thiếu / mâu thuẫn dữ liệu & Rỗng rủi ro nhưng thiếu dữ liệu

### 3a. Thiếu CI, mâu thuẫn Issue ↔ PR, `cappedRefs` & diff chưa đủ (`PR #518`)
Hiển thị rõ cả 3 lớp tri thức cạnh nhau:
- `▲ [MISSING DATA]` HEAD CI thiếu/chờ chạy trên `a1b2c3d4`.
- `■ [EVIDENCE]` Mâu thuẫn `Issue #410 ↔ PR #518` về quy tắc làm tròn VAT (kèm nút `View code` tới `src/tax.ts:18`).
- `▲ [MISSING DATA]` `cappedRefs`: giới hạn API bỏ qua 2 issue liên kết.
- `▲ [MISSING DATA]` Phạm vi diff chưa đủ (12 tệp chưa xác minh, 3 tệp bỏ qua).
- `◆ [INFERENCE]` Nhánh điều kiện chưa gắn yêu cầu (`src/tax.ts:42`).

![Trạng thái 2a — Thiếu CI/Issue, mâu thuẫn và diff chưa đủ](screenshots/05-missing-data-and-conflict.png)

### 3b. Hết tín hiệu rủi ro nhưng dữ liệu chưa đủ (`PR #521`)
```text
+----------------------------------------------------------------------------+
| Risk-first PR overview         [■ Evidence: 0] [▲ Missing: 2] [◆ Infer: 0] |
+----------------------------------------------------------------------------+
| ▲ [MISSING DATA] No risk signals detected yet — data/evidence is incomplete|
|   PR is NOT verified safe. Complete missing CI/scope verification...       |
+----------------------------------------------------------------------------+
| ▲ [MISSING DATA] HEAD CI pending · no test proof on c0ffee12  [View scope] |
| ▲ [MISSING DATA] 4 non-JS/TS files skipped · scope incomplete [View scope] |
+----------------------------------------------------------------------------+
```
- **Chống hàm ý an toàn sai:** Khi `blockers === 0` và `risks === 0` nhưng còn `missingData > 0`, **không bao giờ** hiển thị "All clear / Safe / Ready". Biểu ngữ `▲ [MISSING DATA]` nêu rõ **PR chưa được xác minh an toàn** và giữ khóa **`Approve (locked)`**.

![Trạng thái 2b — 0 rủi ro nhưng thiếu dữ liệu (không hàm ý PR an toàn)](screenshots/06-missing-zero-risks-not-safe.png)

---

## 4. Trạng thái 3 · Lỗi, `HEAD` đổi & Thu hồi quyền

### 4a. `HEAD` đổi (`9a4c1d2 -> e7b3f80`) & lọc quyền cả liên kết bản cũ (`edge-head-changed`)
- Thẻ đầu danh sách (`P0`): `▲ [MISSING DATA]` báo `HEAD` đổi kèm nút **`Reload latest`**.
- Bằng chứng cũ từ `9a4c1d2` bị đánh dấu **`[STALE · OLD HEAD]`**, tách sang bộ đếm riêng (`Stale: 1`, `Evidence: 0`, `Inference: 0`).
- Mọi nút mở mã cũ ghi rõ **`View old snapshot`** (và khi mở inspector sẽ có dải cảnh báo `OLD SNAPSHOT`).
- **Lọc quyền cho snapshot cũ:** Khi tick **`Revoke old snapshot path (src/secret-billing.ts)`**, mục `hc-old-secret-snap` và canary `CANARY_OLD_SNAP_883` biến mất hoàn toàn khỏi `#risk-overview` (cùng pipeline `filterPermittedSources()`).

![Trạng thái 3a — HEAD đổi, nhãn [STALE · OLD HEAD], View old snapshot và lọc đường dẫn bản cũ](screenshots/07-edge-head-changed-stale.png)

### 4b. Thu hồi một phần trên mục đa nguồn (`edge-partial-revoke`)
Khi bật cả **`Revoke Issue #410`** và **`Revoke src/canary-vault.ts`**:
1. **Mục mâu thuẫn 2 nguồn (`Issue #410 ↔ PR #604`):** Sau khi lọc bỏ `issue:410`, chỉ còn 1 nguồn được phép (`src/pricing.ts:18`) → **dựng lại toàn bộ** tiêu đề, lý do, nhãn nguồn và **hạ cấp từ `■ [EVIDENCE]` (mâu thuẫn) xuống `◆ [INFERENCE]` (thay đổi đơn nguồn chưa kiểm chứng yêu cầu)**.
2. **Mục kiểm thử/code đa nguồn (`src/canary-vault.ts:44` + `src/pricing.ts:12`):** Sau khi lọc bỏ `src/canary-vault.ts`, **dựng lại** tiêu đề, lý do, nhãn nguồn, số đếm và **chuyển đích nút `View code` sang `src/pricing.ts:12`**.
3. **Mục blocker đơn nguồn trên tệp bị thu hồi (`src/canary-vault.ts:80`):** Gỡ hẳn khỏi danh sách, chỉ giữ thông báo trung lập **`1 human-confirmed blocker(s) hidden due to revoked scope`**.
4. **0 rò canary** (`CANARY_ISSUE_SECRET_991`, `CANARY_VAULT_TOKEN_772`, `src/canary-vault.ts`, `calculateVaultFee`, `Issue #410`) trong cả dữ liệu đầu ra lẫn DOM của `#risk-overview`.

![Trạng thái 3b — Thu hồi một phần đa nguồn, dựng lại tiêu đề/phân loại/liên kết, 0 rò canary](screenshots/08-edge-partial-revoke-multisource.png)

### 4c. Thu hồi toàn phần / hết lease (`edge-full-revoke`)
- Chỉ hiển thị duy nhất **1 thẻ trung lập** `▲ [MISSING DATA]` kèm số blocker trung lập bị ẩn (`2 human-confirmed blocker(s) hidden due to revoked access`), **0 rò canary** trên toàn bộ DOM.

![Trạng thái 3c — Thu hồi toàn phần chỉ còn 1 thẻ trung lập, 0 rò canary](screenshots/09-edge-full-revoke-neutral.png)

---

## 5. Kiểm chứng Grayscale & Mobile `375×812`

- Chế độ **Grayscale (`filter: grayscale(100%)`)** giữ rõ khác biệt giữa viền liền (`■ [EVIDENCE]`), viền chấm (`▲ [MISSING DATA]`), viền đứt (`◆ [INFERENCE]`) và dải `+2 more blockers outside Top 5`.
- Viewport di động **`375×812`**: `scrollWidth <= clientWidth` (**0 tràn ngang**), nút thao tác xếp dọc dễ chạm.

![Chế độ Grayscale (EN) — đọc rõ 3 lớp tri thức và dải overflow không cần màu](screenshots/10-grayscale-en.png)

![Giao diện Mobile 375x812 — 0 tràn ngang](screenshots/11-mobile-375x812.png)

---

## 6. Đối chiếu xử lý nhận xét review PLAN v2 & Bảng đo

| Yêu cầu từ review PLAN v2 | Cách thể hiện trong Chặng A | Trạng thái |
| --- | --- | --- |
| Bỏ gom cụm AST / phát hiện ngoại lệ lặp (DF-705) | Không có trong `data.js`, `app.js` hay UI; test riêng xác nhận | Đạt |
| Dải báo `>5` blocker + mở toàn bộ 1 thao tác trên UI | `■ +2 more blockers outside Top 5` + nút `Show all blockers (7)` (ảnh `01`, `02`, `10`, `11`) | Đạt |
| Hết rủi ro nhưng thiếu dữ liệu không hàm ý an toàn | Biểu ngữ `▲ [MISSING DATA]` trên `PR #521`, giữ khóa `Approve` (ảnh `06`) | Đạt |
| `HEAD` đổi tách bằng chứng cũ & lọc quyền cả `View old snapshot` | `[STALE · OLD HEAD]`, tách `Stale: 1`, `View old snapshot`, toggle `revokeOldPath` (ảnh `07`) | Đạt |
| Thu hồi một phần dựng lại tiêu đề/phân loại/lý do/đếm/link; hạ mâu thuẫn 2 nguồn | `filterPermittedSources()` → `rebuildItemFromPermittedSources()`, hạ `■` → `◆`, 0 rò canary (ảnh `08`) | Đạt |
| Thu hồi toàn phần chỉ còn 1 thẻ trung lập | `items.length === 1`, 0 rò canary trên toàn DOM (ảnh `09`) | Đạt |
| Cổng UX trước khi sửa mã sản phẩm (AC8) | Chưa chạm `src/`, `web/`, `bin/`, `dist/` | Đạt |

**Số đo prototype (tách bạch rõ khỏi reviewer người thật):**

| Chỉ số | Nguồn đo | Kết quả |
| --- | --- | --- |
| Mở toàn bộ blocker ngoài Top 5 | Chrome CDP trên prototype | **`1` thao tác** (`Show all blockers (7)`) |
| Từ mục cảnh báo → dòng mã `.code-line.cited` | Chrome CDP trên prototype | **`1` thao tác** (`View code`, đạt `≤ 2`) |
| Quay lại tab trước sau khi xem mã | Chrome CDP (`Escape`) | **Khôi phục đúng tab & đóng inspector** |
| Kết nối mạng ngoài / Lỗi JS | Chrome CDP (`1366×900` & `375×812`) | **`0` request ngoài / `0` `pageErrors`** |
| Thời gian hiểu tổng quan (`1–3` phút) | Reviewer người thật | **`n = 0` — chưa đo** |
| Giảm thời gian `50–70%` không tăng bỏ sót | Reviewer người thật | **`n = 0` — chưa đo** |

---

## 7. Checklist duyệt Cổng 2 (AC8) trước khi sang Chặng B

Anh Tuấn vui lòng xác nhận để chuyển sang **Chặng B (triển khai mã sản phẩm)**:
- [ ] Bố cục Top 5 + dải `■ +M more blockers outside Top 5` + nút `Show all blockers (K)` (ảnh `01`, `02`).
- [ ] Nhãn 3 lớp grayscale-safe (`■ [EVIDENCE]`, `▲ [MISSING DATA]`, `◆ [INFERENCE]`) và cảnh báo khi 0 rủi ro nhưng thiếu dữ liệu (ảnh `05`, `06`, `10`).
- [ ] Hiển thị `[STALE · OLD HEAD]`, `View old snapshot` khi `HEAD` đổi (ảnh `07`).
- [ ] Hành vi thu hồi một phần (dựng lại + hạ mâu thuẫn 2 nguồn) và thu hồi toàn phần (1 thẻ trung lập) (ảnh `08`, `09`).
- [ ] Chế độ `EN` mặc định, chuyển `VI` giữ nguyên thứ tự và layout mobile `375×812` (ảnh `04`, `11`).
