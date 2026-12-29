# Kịch bản & Prototype UX · DF-702 · Tóm tắt nghiệp vụ của PR (Chặng A)

- **Issue kế hoạch:** [thuythihoa1970/diff-fox#52](https://github.com/thuythihoa1970/diff-fox/issues/52)
- **Kế hoạch đã duyệt:** `PLAN v2` ([`v2-bbee6638de`](https://github.com/thuythihoa1970/diff-fox/issues/52#issuecomment-8181192044))
- **Nền đối chiếu:** [`main` `a0d8c255`](https://github.com/thuythihoa1970/diff-fox/commit/a0d8c2555b240d0a9ccc208fc97610b78c0f1f55) (tiếp nối [DF-701 / PR #51](https://github.com/thuythihoa1970/diff-fox/pull/51))
- **Prototype tương tác ngoại tuyến:** `prototype/v0.7-df702/index.html` (hướng dẫn mở tại `prototype/v0.7-df702/README.vi.md`)
- **Kiểm thử tự động prototype:** `test/prototype-v07-df702.test.mjs`
- **Phạm vi lượt này (AC8 — Chặng A):** **Chỉ bàn giao kịch bản, prototype, ảnh chụp Chrome CDP và test prototype.** Tuyệt đối **chưa sửa** bất kỳ tệp mã sản phẩm nào (`src/`, `web/`, `bin/`, `dist/`, `scripts/`, `package.json`, `package-lock.json`) và giữ nguyên toàn bộ bàn giao DF-701.

> **Tuyên bố trung thực dữ liệu & đo lường:** Toàn bộ PR mẫu (`#712`, `#718`, `#721`, `#724`, `#730`, `#740`, `#745`), cảnh báo, chuỗi luồng, đoạn mã và canary trong tài liệu/prototype là **dữ liệu mô phỏng ngoại tuyến 100%** (`0` mạng ngoài, `0` token, `0` AI/GitHub thật, không tự sửa mã, không tự approve). Hai mục tiêu dài hạn với reviewer người thật (**hiểu tổng quan 1–3 phút**, **giảm 50–70% thời gian mà không tăng bỏ sót nghiêm trọng**) hiện vẫn là **`n = 0` (chưa đo)**.

---

## 1. Phạm vi khóa cứng & Quy ước thị giác (Grayscale-safe)

- **Đúng phạm vi DF-702:** Đặt khối `<section class="card" id="business-summary">` ngay dưới `#verdict` và ngay trên `#risk-overview` của DF-701. Không gom cụm AST hay phát hiện ngoại lệ nhóm lặp (thuộc **DF-705**).
- **Ngôn ngữ:** **English mặc định**, chuyển **`EN ↔ VI`** tức thì và giữ nguyên **100% thứ tự mục** bằng khóa chuẩn độc lập ngôn ngữ `(priorityRank, epistemicRank, kindRank, canonicalKey)`.
- **4 lớp tri thức + trạng thái cũ (phân biệt bằng ký hiệu + nhãn + kiểu viền, đọc rõ khi bỏ màu):**
  - `● [STATED REQ]` / `● [YÊU CẦU ĐÃ NÊU]` — viền trái liền `4px solid` (yêu cầu từ Issue/PR/task; luôn tách riêng khỏi bằng chứng thực thi).
  - `■ [EVIDENCED CHANGE]` / `■ [THAY ĐỔI CÓ BẰNG CHỨNG]` — viền trái liền `5px solid` (chỉ gắn cho vế có phép đo trực tiếp đúng snapshot `base`/`head`; **job CI xanh chỉ xác nhận job, không tự nâng khống**).
  - `◆ [INFERENCE]` / `◆ [SUY LUẬN]` — viền trái đứt `5px dashed` (suy luận tĩnh AST/diff, call graph tĩnh hoặc mâu thuẫn 2 nguồn bị hạ cấp khi mất 1 nguồn).
  - `▲ [MISSING DATA]` / `▲ [DỮ LIỆU THIẾU]` — viền trái chấm `5px dotted` (vế Trước/Sau thiếu phép đo, CI thiếu/pending, `cappedRefs`, diff chưa đủ, chuỗi luồng gián đoạn, thu hồi quyền).
  - `[STALE · OLD HEAD]` / `[CŨ · HEAD ĐÃ ĐỔI]` — viền trái kép `5px double`, tách khỏi bộ đếm hợp lệ sang `Stale: N`.
- **Quy tắc ghép từng vế Trước / Sau (điểm review 1):** Mỗi hành vi đánh giá riêng `before` (snapshot `base`) và `after` (snapshot `head`). Nhãn tổng thể chỉ đạt `■ [EVIDENCED CHANGE]` khi **cả hai vế** đều có nguồn được phép chứng minh trực tiếp ở đúng snapshot tương ứng.

---

## 2. Trạng thái 1 · Luồng chính & PR lớn có blocker (`main-large-blocker`)

Mô phỏng `PR #712` (42 tệp đổi) với **cả 3 nhóm tóm tắt đều có dữ liệu**: `4` hành vi, `3` luồng ảnh hưởng, `3` câu hỏi/mâu thuẫn (`1` mâu thuẫn), kèm `#risk-overview` DF-701 bên dưới gồm **7 lỗi chặn (`P0`)**, **3 rủi ro cao (`P1`)**, **2 thiếu dữ liệu (`P2`)** và **22 mục còn lại (`P3`)**.

```text
+----------------------------------------------------------------------------+
| [VERDICT] Needs further review                          [Approve (locked)] |
+----------------------------------------------------------------------------+
| Business summary        [● Req: 1][■ Evid: 4][◆ Infer: 5][▲ Miss: 1][Col] |
| +------------------------------------------------------------------------+ |
| | ■ 7 blocking alert(s) detected   [View top blocker] [Jump to blockers] | |
| +------------------------------------------------------------------------+ |
| Summary: 4 behaviors · 3 affected flows · 3 questions/conflicts (1 confl.) |
| [Behavior (4)] [Affected flows (3)] [Questions & Conflicts (3)]            |
|  - Top 2 items + [Show all (4)]                                            |
+----------------------------------------------------------------------------+
| Risk-first PR overview (DF-701)   (Top 5 + ■ +2 more blockers outside...)  |
+----------------------------------------------------------------------------+
```

**Hành vi đã xác minh trên Chrome CDP (`1366×900` và `375×812`):**
- Thứ tự DOM đúng: `#verdict` → `#business-summary` → `#risk-overview`.
- Dải **`#bsum-blocker-bar`** hiện ngay khung nhìn đầu tiên trên cả desktop và mobile khi cả 3 nhóm đều có dữ liệu.
- **`View top blocker`** mở thẳng `.code-line.cited` tại `src/billing/unit.ts:41` trong **`1` thao tác**; **`Esc`** đóng inspector và khôi phục đúng tab `behavior`.
- **`Jump to blockers (7)`** → **`View code`** mở `.code-line.cited` trong **`2` thao tác** (`≤ 2`).
- Chuyển **`EN → VI`** giữ nguyên 100% thứ tự mục; nút **`Approve (locked)`** luôn `disabled`.

![Luồng chính EN desktop — Behavior Top 2 và dải blocker ghim](screenshots-df702/01-main-large-en-desktop.png)

![Tab Affected flows — chuỗi ảnh hưởng từ model.impacts](screenshots-df702/02-main-large-flows-tab.png)

![Tab Questions & Conflicts — nêu rõ điểm cần xác minh và cả 2 nguồn](screenshots-df702/03-main-large-questions-tab.png)

![Sau 1 chạm View top blocker — tô sáng .code-line.cited và Back (Esc)](screenshots-df702/04-main-large-jump-to-code.png)

![Chuyển sang Tiếng Việt — giữ nguyên 100% thứ tự mục so với EN](screenshots-df702/05-main-large-vi-locale-stable.png)

---

## 3. Trạng thái 2 · Thiếu / mâu thuẫn dữ liệu & CI xanh thiếu bằng chứng Trước

### 3a. CI job xanh @ HEAD nhưng thiếu bằng chứng hành vi Trước (`PR #724`)
- `statedReq` (`Issue #430`) giữ riêng lớp **`● [STATED REQ]`**.
- Ghi chú CI ghi rõ: *`CI job "billing-ci" passed @ 9f8e7d6c — confirms job status only, NOT unmeasured Before behavior.`*
- Vế **`Before (base snapshot)`** chỉ có `ci_job_green` nên bắt buộc gắn **`▲ [MISSING DATA]`**.
- Vế **`After (HEAD snapshot)`** có phép đo trực tiếp trên HEAD nên gắn **`■ [EVIDENCED CHANGE]`**.
- Nhãn tổng thể **không được nâng khống lên `■`**, giữ **`▲ [MISSING DATA]`**.

![CI xanh đúng HEAD nhưng thiếu bằng chứng hành vi Trước](screenshots-df702/06-missing-ci-green-no-before.png)

### 3b. Mâu thuẫn Issue ↔ PR, `cappedRefs` & CI thiếu (`PR #718`)
- Nêu rõ mâu thuẫn `Issue #410 (half-up) ↔ PR #718 (Math.floor)`, dẫn tới cả 2 nguồn và nút `View code` tới `src/tax.ts:18`.
- Hiển thị riêng `cappedRefs` (2 issue liên kết bị giới hạn API) và CI HEAD đang chờ.

![Mâu thuẫn Issue ↔ PR, cappedRefs và CI HEAD thiếu](screenshots-df702/07-missing-conflict-and-incomplete.png)

### 3c. `0` tín hiệu thay đổi/rủi ro nhưng dữ liệu thiếu (`PR #721`)
- Không bao giờ hiển thị "All clear / Safe / Ready".
- Hiện biểu ngữ **`▲ [MISSING DATA]`** nêu rõ **`PR is NOT verified safe`**, giữ khóa **`Approve (locked)`**.

![0 tín hiệu nhưng thiếu dữ liệu — không hàm ý PR an toàn](screenshots-df702/08-missing-zero-signals-not-safe.png)

---

## 4. Trạng thái 3 · `HEAD` đổi & Thu hồi quyền (`A → B → C`)

### 4a. `HEAD` đổi (`9a4c1d20 → e7b3f801`) & lọc quyền đường dẫn bản cũ (`PR #730`)
- Đánh dấu **`[STALE · OLD HEAD]`**, tách sang **`Stale: N`**, nút mở mã đổi thành **`View old snapshot`**, thẻ đầu có **`Reload latest`**.
- Khi bật **`Revoke old snapshot path (src/secret-billing.ts)`**, mục bản cũ và canary `CANARY_OLD_SNAP_883` biến mất khỏi cả `#business-summary` lẫn `#risk-overview`.

![HEAD đổi — nhãn [STALE · OLD HEAD], View old snapshot và lọc đường dẫn bản cũ](screenshots-df702/09-edge-head-changed-stale.png)

### 4b. Thu hồi một phần đa nguồn, chuỗi `A → B → C` mất `B` & thu hồi riêng một vế Trước/Sau (`PR #740`)
- Khi bật **`Revoke Issue #410`** và **`Revoke Node B (src/canary-vault.ts)`** (tắt đối chứng `directEdgeAC`):
  - **Hành vi bị thu hồi riêng một vế (`evaluateSideEpistemic` + `buildRebuiltBehaviorTitle`):**
    - **`prv-beh-revoke-before-keep-after` (mất vế Trước, còn vế Sau):** Dựng lại tiêu đề thành *`Tier discount behavior (HEAD evidence · src/pricing.ts:18)`*; vế Trước dùng thông điệp trung lập `▲ [MISSING DATA]` (`Restricted scope`), vế Sau giữ `■ [EVIDENCED CHANGE]` và đích `src/pricing.ts:18`; nhãn tổng thể `▲ [MISSING DATA]`; **`0` rò** `CANARY_BEFORE_TITLE_611`, `CANARY_BEFORE_BODY_612`, `calculateVaultFee`, `src/canary-vault.ts` ở EN/VI.
    - **`prv-beh-keep-before-revoke-after` (còn vế Trước, mất vế Sau):** Dựng lại tiêu đề thành *`Total price floor behavior (base evidence · src/pricing.ts:12)`*; vế Trước giữ `■ [EVIDENCED CHANGE]` và đích `src/pricing.ts:12`, vế Sau dùng thông điệp trung lập `▲ [MISSING DATA]` (`Restricted scope`); nhãn tổng thể `▲ [MISSING DATA]`; **`0` rò** `CANARY_AFTER_TITLE_613`, `CANARY_AFTER_BODY_614`, `vaultTaxAdapter`, `src/canary-vault.ts` ở EN/VI.
  - **Chuỗi `A → B → C`:** Node `B` (`vaultTaxAdapter`, `CANARY_FLOW_NODE_B_554`, `src/canary-vault.ts`) bị loại hoàn toàn; **không tạo cạnh giả `A → C`** (`edgesOut = []`); gắn cờ `chainInterrupted: true` và nhãn trung lập **`[interrupted · restricted scope]`**; hạ mức sang **`▲ [MISSING DATA]`**.
  - **Mâu thuẫn 2 nguồn mất `Issue #410`:** dựng lại text/nguồn, **hạ cấp xuống `◆ [INFERENCE]`**, 0 rò `CANARY_ISSUE_SECRET_991` hay `Issue #410`.
  - **Ca đối chứng (`directEdgeAC = true`):** kiểm thử tự động xác nhận chỉ khi tồn tại cạnh trực tiếp `(A, C)` còn quyền trong `model.edges` mới giữ `A → C` (`chainInterrupted = false`), vẫn 0 rò Node `B`.

![Thu hồi một phần — thu hồi riêng vế Trước hoặc vế Sau, dựng lại tiêu đề/nội dung, 0 rò canary](screenshots-df702/14-edge-partial-revoke-one-side-behavior.png)

![Thu hồi một phần — chuỗi A→B→C mất B báo gián đoạn, không tạo cạnh giả A→C](screenshots-df702/10-edge-partial-revoke-flow-interrupted.png)

### 4c. Thu hồi toàn phần / hết lease (`PR #745`)
- Chỉ còn duy nhất **1 thẻ trung lập** `▲ [MISSING DATA]` trong mỗi khối, 0 hành vi/luồng/liên kết, 0 rò canary trên toàn DOM.

![Thu hồi toàn phần — chỉ còn 1 thẻ trung lập, 0 rò canary](screenshots-df702/11-edge-full-revoke-neutral.png)

---

## 5. Kiểm chứng Grayscale & Mobile `375×812`

- **Grayscale (`filter: grayscale(100%)`):** 4 lớp (`●` liền `4px`, `■` liền `5px`, `◆` đứt `5px`, `▲` chấm `5px`) và dải `#bsum-blocker-bar` phân biệt rõ mà không cần màu.
- **Mobile `375×812` (`main-large-blocker`, cả 3 nhóm đều có dữ liệu):**
  - `scrollWidth = 375`, `clientWidth = 375` (**`0` tràn ngang**).
  - `#bsum-blocker-bar` `getBoundingClientRect()`: **`top: 340, bottom: 416, height: 77`** (`416 <= 812`, **hiện trọn trong khung đầu tiên**).

![Chế độ Grayscale EN — phân biệt rõ 4 lớp tri thức không cần màu](screenshots-df702/12-grayscale-en.png)

![Mobile 375x812 — dải blocker ở y=340..416, thấy ngay trong khung đầu](screenshots-df702/13-mobile-375x812-blocker-above-fold.png)

---

## 6. Đối chiếu xử lý review PLAN v1 & Bảng đo

| Điểm review PLAN v1 (`[review:v1-3d11303e5a]`) | Cách xử lý trong Chặng A | Trạng thái |
| --- | --- | --- |
| Bằng chứng riêng từng vế Trước/Sau; CI xanh không tự nâng khống | `evaluateSideEpistemic()` tách `before`/`after`, giữ riêng `● [STATED REQ]`, ca `PR #724` (ảnh `06`) | Đạt |
| Luồng `A → B → C` mất `B` không nối tắt `A → C` thiếu bằng chứng | `evaluateFlowChain()` chỉ duyệt cạnh thực còn quyền, báo `[interrupted · restricted scope]` (ảnh `10`) + đối chứng `directEdgeAC` | Đạt |
| Giữ blocker thấy ngay trên `375×812` khi cả 3 nhóm có dữ liệu | `#bsum-blocker-bar` + 3 tab gọn; CDP `bottom: 416 <= 812` (ảnh `13`) | Đạt |
| AC6 — Thu hồi riêng 1 vế Trước/Sau khi vế kia còn quyền (review Chặng A) | `evaluateSideEpistemic()` + `buildRebuiltBehaviorTitle()` trung lập hóa vế mất quyền, dựng lại tiêu đề từ nguồn còn quyền, giữ nhãn/đích hợp lệ (`src/pricing.ts:18` & `:12`), test EN/VI 0 rò canary (ảnh `14`) | Đạt |
| Cổng UX trước khi sửa mã sản phẩm (AC8) | Chưa chạm `src/`, `web/`, `bin/`, `dist/` | Đạt |

**Số đo prototype (Chrome CDP, `file://`, tách bạch khỏi reviewer thật):**

| Chỉ số | Nguồn đo / Mốc đối chiếu | Kết quả |
| --- | --- | --- |
| `#bsum-blocker-bar` rect (`1366×900`) | Chrome CDP (`main-large-blocker`) | `top: 335, bottom: 387, height: 51` (`≤ 900`) |
| `#bsum-blocker-bar` rect (`375×812`) | Chrome CDP (`main-large-blocker`) | `top: 340, bottom: 416, height: 77` (`≤ 812`, `0` tràn ngang) |
| Mở top blocker → `.code-line.cited` | Chrome CDP (`View top blocker`) vs DF-701 (`a0d8c255`) | **`1` thao tác** (`+0` so với DF-701) |
| Via tab blockers → `.code-line.cited` | Chrome CDP (`Jump to blockers` → `View code`) vs DF-701 | **`2` thao tác** (`+1` so với DF-701, vẫn `≤ 2`) |
| Từ mục `#business-summary` → `.code-line.cited` | Chrome CDP (`View code`) | **`1` thao tác** (`≤ 2`) |
| `Esc` quay lại đúng tab | Chrome CDP | **Đóng inspector, khôi phục tab `behavior`** |
| Request ngoài / Lỗi JS | Chrome CDP | **`0` request ngoài / `0` `pageErrors`** |
| Hiểu tổng quan `1–3` phút | Reviewer người thật | **`n = 0` — chưa đo** |
| Giảm `50–70%` thời gian không tăng bỏ sót | Reviewer người thật | **`n = 0` — chưa đo** |

---

## 7. Checklist duyệt Cổng 2 (AC8) trước khi sang Chặng B

Anh Tuấn vui lòng xác nhận để chuyển sang **Chặng B (triển khai mã sản phẩm DF-702)**:
- [ ] Vị trí `#business-summary` (dưới `#verdict`, trên `#risk-overview`), bố cục 3 tab gọn & dải ghim `#bsum-blocker-bar` (ảnh `01`, `02`, `03`, `13`).
- [ ] 4 lớp grayscale-safe (`●`, `■`, `◆`, `▲`), quy tắc chứng minh từng vế Trước/Sau và ca CI xanh thiếu Trước (ảnh `06`, `12`).
- [ ] Xử lý `0` tín hiệu thiếu dữ liệu, `[STALE · OLD HEAD]` và `View old snapshot` (ảnh `08`, `09`).
- [ ] Thu hồi một phần (hạ mâu thuẫn 2 nguồn, thu hồi riêng vế Trước/Sau 0 rò canary, `A → B → C` mất `B` không tạo cạnh `A → C`) và thu hồi toàn phần (ảnh `10`, `11`, `14`).
- [ ] `EN` mặc định, chuyển `VI` giữ nguyên thứ tự mục và không tràn ngang trên `375×812` (ảnh `05`, `13`).
