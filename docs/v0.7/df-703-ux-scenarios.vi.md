# Kịch bản & Prototype UX · DF-703 · Nhóm thay đổi theo luồng (Chặng A)

- **Issue kế hoạch:** [thuythihoa1970/diff-fox#54](https://github.com/thuythihoa1970/diff-fox/issues/54)
- **Kế hoạch đã duyệt:** `PLAN v2` ([`v2-3f007788c0`](https://github.com/thuythihoa1970/diff-fox/issues/54#issuecomment-8193086293))
- **Nền đối chiếu:** [`main` `c0ff030c`](https://github.com/thuythihoa1970/diff-fox/commit/c0ff030c603f5b0dde8ee204e835f53bceb4ee4a) (tiếp nối [DF-702 / PR #53](https://github.com/thuythihoa1970/diff-fox/pull/53))
- **Prototype tương tác ngoại tuyến:** `prototype/v0.7-df703/index.html` (hướng dẫn mở tại `prototype/v0.7-df703/README.vi.md`)
- **Kiểm thử tự động prototype:** `test/prototype-v07-df703.test.mjs`
- **Phạm vi lượt này (AC8 — Chặng A):** **Chỉ bàn giao kịch bản, prototype, 20 ảnh chụp Chrome CDP và test prototype.** Tuyệt đối **chưa sửa** bất kỳ tệp mã sản phẩm nào (`src/`, `web/`, `bin/`, `dist/`, `scripts/`, `package.json`, `package-lock.json`) và giữ nguyên toàn bộ bàn giao DF-701/DF-702.

> **Tuyên bố trung thực dữ liệu & đo lường:** Toàn bộ PR mẫu (`#812`, `#818`, `#821`, `#830`, `#840`, `#845`), luồng, hunk, tệp nhị phân/bị cắt, đoạn mã và canary trong tài liệu/prototype là **dữ liệu mô phỏng ngoại tuyến 100%** (`0` mạng ngoài, `0` token, `0` AI/GitHub thật, không tự sửa mã, không tự approve). Hai mục tiêu dài hạn với reviewer người thật (**hiểu tổng quan 1–3 phút**, **giảm 50–70% thời gian mà không tăng bỏ sót nghiêm trọng**) hiện vẫn là **`n = 0` (chưa đo)**.

---

## 1. Phạm vi khóa cứng, Quy ước thị giác (Grayscale-safe) & 2 quy tắc chốt từ review PLAN v1

- **Vị trí trên màn review:** Đặt `<section class="card fg-card-section" id="flow-groups">` ngay dưới `#risk-overview` (DF-701) và trên `.manual-strip` (bảo toàn `#verdict`, `#business-summary`, `#bsum-blocker-bar` trên khung đầu `1366×900` & `375×812`, và review thủ công). Không gom cụm AST (DF-705).
- **Ngôn ngữ:** **English mặc định**, chuyển **`EN ↔ VI`** tức thì và giữ nguyên **100% thứ tự nhóm, thành viên, thay đổi chung và chưa gán** bằng khóa chuẩn độc lập ngôn ngữ:
  - Nhóm: `(priorityRank, -blockerCount, -riskCount, epistemicRank, canonicalKey)`
  - Thành viên: `(priorityRank, hopOrder, epistemicRank, canonicalKey)`
  - Shared / Unassigned: `(priorityRank, kindRank, epistemicRank, canonicalKey)`
- **Phân biệt lớp tri thức (ký hiệu + nhãn + kiểu viền, đọc rõ khi grayscale):**
  - `■ [EVIDENCED]` / `■ [BẰNG CHỨNG]` — viền trái liền `5px solid`
  - `◆ [INFERENCE]` / `◆ [SUY LUẬN]` — viền trái đứt `5px dashed`
  - `▲ [MISSING DATA]` / `▲ [DỮ LIỆU THIẾU]` — viền trái chấm `5px dotted`
  - `○ [UNPROVEN]` / `○ [CHƯA CHỨNG MINH]` — viền trái liền mảnh trung tính (chưa có tín hiệu cấp luồng)
  - `[STALE · OLD HEAD]` / `[CŨ · HEAD ĐÃ ĐỔI]` — viền trái kép `5px double`, tách khỏi bộ đếm hợp lệ sang `Stale: N`
- **Quy tắc 1 — Độ phủ diff trong tệp hỗn hợp (AST + ngoài AST) & tệp nhị phân/bị cắt:**
  - Lọc quyền từng vế hunk (`oldSpan`, `currentSpan`) **trước** khi trừ khoảng dòng AST node đổi.
  - Hunk nằm trọn trong AST node đổi (ví dụ `L28–L31` trong `applyDiscount()` `L24–L39`) → **bỏ qua, `0` đếm chồng**.
  - Đoạn dòng dư ngoài AST (ví dụ `L1–L4` hằng số top-level) → sinh `kind: 'hunk'` (`id: hunk:<hash>`) vào **`Unassigned`** kèm đích diff đúng dòng (`Open diff` mở `.code-line.cited` tô sáng dải `L1–L4`).
  - Tệp nhị phân hoặc diff bị cắt → đếm đúng **`1` đơn vị cấp tệp (`kind: 'file'`)** trong **`Unique`** và đưa vào **`Unassigned`** kèm nhãn chưa thể kiểm chứng từng dòng.
  - Bất biến rời nhau: `Unique = AST + Uncovered hunks + Binary/truncated = Assigned unique + Unassigned`, `Shared <= Assigned unique`.
- **Quy tắc 2 — Tách 2 trục tri thức & 3 cấp tín hiệu (`flow` / `unit` / `pr_level`):**
  - **Trục 1 (`membershipEpistemic`):** giữ `◆ [INFERENCE · Static call graph]` khi liên kết dựa trên call graph tĩnh **dù có test fail**; khi luồng có cả entry trực tiếp và cạnh tĩnh (`Flow A`), đầu thẻ hiển thị rõ **`◆ [INFERENCE · Mixed: entry proved, static edge]`** (`VI: ◆ [SUY LUẬN · Hỗn hợp: entry có bằng chứng, cạnh tĩnh]`), **chỉ** hiển thị `■ [EVIDENCED · Direct flow proof]` ở cấp luồng khi mọi thành viên đều có bằng chứng trực tiếp.
  - **Trục 2 (`signalEpistemic` / `signalScope`):** tín hiệu cấp luồng (`flow`) chỉ cộng `blockerCount` cho đúng luồng được chứng minh (`Flow A`, **không tràn sang `Flow B`**); tín hiệu cấp đơn vị (`unit`) gắn đúng nút AST; tín hiệu cấp PR (`pr_level`) nằm ở dải riêng `#fg-pr-level-strip` đầu `#flow-groups` (**`0` cộng vào nhóm luồng nào**).

---

## 2. Nhóm 1 · Luồng chính & PR lớn (`PR #812` · `main-large-flows`)

- 48 tệp đổi; bảo toàn đầy đủ `#verdict`, `#business-summary` (`#bsum-blocker-bar` ghim đầu) và `#risk-overview` (7 lỗi chặn, Top 5 + `+2 more blockers outside Top 5`).
- Trong `#flow-groups`: `Unique: 9 = AST: 5 + Uncovered hunks: 2 + Binary/truncated: 2 = Assigned unique: 5 + Unassigned: 4 · Shared: 1 <= 5 · Flows: 4`.
- Dải **`#fg-pr-level-strip`** hiển thị riêng `CI suite "e2e-smoke" failed @ 7c21a904` (`0 added to flow blocker counts`).
- Tab `Priority flows` mặc định hiện **Top 3 + `Show all (4)`**; tab `Shared changes` liệt kê `applyDiscount`; tab `Unassigned` chứa hunk ngoài AST `src/pricing/discount.ts (L1–L4)`, config hunk `config/billing-rates.json (L8–L11)`, tệp nhị phân `assets/invoice-stamp.png` và tệp diff bị cắt `src/generated/currency-table.ts`.
- Nhấn `Open diff` tại hunk `src/pricing/discount.ts (L1–L4)` mở thẳng `#code-inspector` (sticky bên cạnh `#flow-groups`) và tô sáng đúng **4 dòng `L1–L4`**; nhấn `Esc` đóng inspector và khôi phục tab `unassigned`.

![Đầu trang PR lớn EN desktop — giữ nguyên #verdict, #business-summary (#bsum-blocker-bar) và #risk-overview](screenshots-df703/01-main-large-en-desktop.png)

![Khối #flow-groups — thanh đếm bất biến, dải CI cấp PR riêng và Top 3 luồng với 2 trục tri thức](screenshots-df703/02-main-large-flow-groups-priority.png)

![Tab Shared changes — chỉ hiển thị thay đổi dùng chung giữa các luồng còn quyền](screenshots-df703/03-main-large-shared-tab.png)

![Tab Unassigned — hunk dư ngoài AST, config hunk, tệp nhị phân và tệp diff bị cắt](screenshots-df703/04-main-large-unassigned-mixed-and-binary.png)

![Sau 1 chạm Open diff trên hunk Unassigned — #code-inspector sticky tô sáng đúng dải L1–L4](screenshots-df703/05-main-large-jump-hunk-diff.png)

![Chuyển sang Tiếng Việt — giữ nguyên 100% thứ tự luồng và mục so với EN](screenshots-df703/06-main-large-vi-locale-stable.png)

![Tab Blockers của PR #812 — cảnh báo CI cấp PR e2e-smoke chỉ có nút Inspect CI scope (không dẫn sai tới dòng 41), cạnh đối chứng View code của lỗi đã ánh xạ](screenshots-df703/20-main-large-blockers-pr-ci-no-code.png)

---

## 3. Nhóm 2 · Hai ca trọng tâm review PLAN v1, tệp nhị phân & thiếu dữ liệu

### 3a. `PR #818` (`mixed-and-shared-proof`) — trình diễn trực tiếp 2 quy tắc mới + hunk 2 vế + dòng xóa riêng + tệp nhị phân
- **Ca (a) Tệp hỗn hợp + hunk 2 vế + dòng xóa riêng + tệp nhị phân:** `src/pricing/discount.ts` có `applyDiscount()` phủ hunk `L28–L31` (bị trừ sạch, `0` đếm chồng); hunk dư cả 2 vế `Current L1–L4 / Old L1–L3` tính **đúng `1` đơn vị** và mở xem được cả 2 vế; hunk xóa riêng `Old L52–L54` tính `1` đơn vị (`side: 'old'`) và mở được vế cũ; `assets/receipt-logo.bin` tính đúng **`1` đơn vị cấp tệp** trong `Unique` và nêu rõ chưa thể kiểm chứng từng dòng.
- **Ca (b) Thay đổi chung 2 luồng + test fail chỉ chứng minh 1 luồng + CI cấp PR:**
  - `Flow A · Checkout settlement`: **`P0`, `blockers: 1`, tín hiệu `■ [EVIDENCED]`**; đầu thẻ giữ **`◆ [INFERENCE · Mixed: entry proved, static edge]`** (thành viên `checkoutSubmit` giữ `■`, `applyDiscount` giữ `◆`).
  - `Flow B · Renewal billing`: **`P3`, `blockers: 0`, tín hiệu `○ [UNPROVEN]`**; ghi chú trung thực lỗi ở `Flow A` không cộng sang `Flow B`.
  - `ci-pr-smoke` lỗi @ HEAD nằm riêng ở **`#fg-pr-level-strip`** (`0 added to flow blocker counts`).
- Bất biến: **`Unique: 6 (AST: 3 · Uncovered hunks: 2 · Binary/truncated: 1) = Assigned unique: 3 + Unassigned: 3 · Shared: 1 <= 3`**.

![Ca trọng tâm review PLAN v1 — Flow A blocker=1 (■/◆) vs Flow B blocker=0 (◆) và CI cấp PR tách riêng](screenshots-df703/07-review-mixed-and-shared-proof.png)

![Tab Unassigned của PR #818 — hunk ngoài AST L1–L4 và tệp nhị phân assets/receipt-logo.bin](screenshots-df703/08-review-mixed-unassigned-hunk-and-binary.png)

### 3b. `PR #821` (`missing-unassigned-incomplete`) — `0` luồng gán được & thiếu dữ liệu
- CI cấp PR đang chờ/chưa xác minh (`▲ [MISSING DATA]`, `cappedRefs: 2`).
- Không bao giờ hiển thị thông điệp an toàn giả; hiện biểu ngữ **`PR is NOT verified safe`** và giữ khóa **`Approve (locked)`**.

![0 luồng gán được và dữ liệu thiếu — PR CHƯA được xác minh an toàn, Approve đang khóa](screenshots-df703/09-missing-unassigned-not-safe.png)

---

## 4. Nhóm 3 · `HEAD` đổi & Thu hồi quyền (`A → B → C`, hunk span, tệp nhị phân, luồng chia sẻ)

### 4a. `PR #830` (`edge-head-changed`) — `HEAD` đổi `9a4c1d20 → e7b3f801`
- Gắn **`[STALE · OLD HEAD]`** (viền kép `5px double`), tách sang **`Stale: 2`** (`Flows: 0`), đổi nút sang **`View old snapshot`**.
- Bật **`Revoke old snapshot path (src/secret-billing.ts)`** sẽ loại sạch `src/secret-billing.ts` và `CANARY_OLD_SNAP_883` trước khi dựng đếm/nhãn/đích.

![HEAD đổi — nhãn [STALE · OLD HEAD], bộ đếm Stale tách riêng và nút View old snapshot](screenshots-df703/10-edge-head-changed-stale.png)

### 4b. `PR #840` (`edge-partial-revoke`) — mất mắt xích `A → B → C`, thu hồi hunk/nhị phân & luồng dùng chung
- `revokeVault = true`:
  - Loại mắt xích `B` (`src/canary-vault.ts`, `vaultTaxAdapter`, `CANARY_FLOW_NODE_B_554`). Đổi tên trung lập **`Settlement chain (endpoints A, C)`**, gắn **`[interrupted · restricted scope]`**, **không tạo cạnh giả `A → C`**.
  - Loại riêng span hunk `L45–L49` (`CANARY_REVOKED_HUNK_331`) và tệp nhị phân canary `assets/canary-secret.bin` (`CANARY_BINARY_FILE_779`) **trước** khi dựng nhãn/hash/đếm/đích; vẫn giữ nguyên hunk còn quyền `L1–L4` và tệp nhị phân còn quyền `assets/audit-seal.bin`.
- `revokeFlowA = true`:
  - Loại toàn bộ `Flow A` dùng chung `applyDiscount` với `Flow B` → hạ nhãn chia sẻ ở `Flow B` về `Shared: 0`, **`0` rò tên `Flow A` hay `CANARY_FLOW_A_SECRET_442`** trong cả EN và VI.
- Toggle đối chứng `directEdgeAC = true`: xác nhận chỉ khi tồn tại cạnh trực tiếp thật `(A, C)` còn quyền mới xóa cờ `chainInterrupted` (vẫn `0` rò `B`).

![Thu hồi một phần — chuỗi mất B báo gián đoạn không tạo cạnh A→C; Flow A bị thu hồi không rò vào Flow B](screenshots-df703/11-edge-partial-revoke-chain-and-shared.png)

![Tab Unassigned khi thu hồi một phần — hunk L45–L49 và tệp nhị phân canary bị loại, giữ hunk L1–L4 và tệp nhị phân còn quyền](screenshots-df703/12-edge-partial-revoke-unassigned-hunk-and-binary.png)

### 4c. `PR #845` (`edge-full-revoke`) — thu hồi toàn phần / hết lease
- Chỉ còn duy nhất **`1` thẻ trung lập** `▲ [MISSING DATA]` ở mỗi khối, `0` luồng/đơn vị/liên kết, `0` rò canary trên toàn DOM và JSON.

![Thu hồi toàn phần — chỉ còn 1 thẻ trung lập mỗi khối, 0 rò canary](screenshots-df703/13-edge-full-revoke-neutral.png)

---

## 5. Kiểm chứng Grayscale & Mobile `375×812`

- **Grayscale (`filter: grayscale(100%)`):** Phân biệt rõ `■` (viền liền `5px`), `◆` (viền đứt `5px`), `▲` (viền chấm `5px`), `○` (viền mảnh), `[STALE]` (viền kép `5px double`) và nhãn 2 trục mà không cần màu.
- **Mobile `375×812` (`main-large-flows`):**
  - `scrollWidth = 375`, `clientWidth = 375` ở cả đầu trang lẫn `#flow-groups` (**`0` tràn ngang**).
  - `#bsum-blocker-bar` `getBoundingClientRect()`: **`top: 291, bottom: 367, height: 76`** (`367 <= 812`, **hiện trọn trong khung đầu tiên**).

![Chế độ Grayscale EN — phân biệt rõ 2 trục và 4 lớp tri thức không cần màu](screenshots-df703/14-grayscale-en.png)

![Mobile 375x812 — dải #bsum-blocker-bar ở y=291..367, trọn trong khung đầu](screenshots-df703/15-mobile-375x812-blocker-above-fold.png)

![Mobile 375x812 cuộn tới #flow-groups — 0 tràn ngang](screenshots-df703/16-mobile-375x812-flow-groups.png)

![Mobile 375x812 mở Top blocker (1 chạm) — dòng đích nằm ngay trong tầm nhìn, Esc trả focus & scroll](screenshots-df703/17-mobile-375x812-open-blocker.png)

![Mobile 375x812 mở thành viên AST (1 chạm) — dòng đích nằm ngay trong tầm nhìn, Esc trả focus & scroll](screenshots-df703/18-mobile-375x812-open-ast-member.png)

![Mobile 375x812 mở hunk Unassigned (1 chạm) — drawer hiển thị đủ nút chuyển vế Current/Old và dòng tô sáng L1–L4](screenshots-df703/19-mobile-375x812-open-hunk.png)

---

## 6. Đối chiếu review PLAN v1/v2, review Chặng A & Bảng số đo Chrome CDP

| Điểm review | Cách xử lý trong Chặng A | Trạng thái |
| --- | --- | --- |
| Tệp hỗn hợp AST + ngoài AST (không bỏ sót, không đếm chồng) | `subtractCoveredSpans()` trừ khoảng AST theo từng vế; hunk dư `L1–L4` vào `Unassigned` đúng đích dòng (ảnh `05`, `08`) | Đạt |
| Review PR #55 (1): Ràng buộc tệp/vế/dải dòng & ca dòng xóa riêng | `resolveValidatedSnippet()` kiểm khớp `path`, `side`, `[startLine..endLine]`, báo `▲ [MISSING DATA]` (`0` dòng tô sáng) khi lệch; sửa `hunk-revoked-l45-49` trỏ đúng `src/pricing/discount.ts:45-49` và đủ dòng `src/canary-vault.ts:44` / `src/checkout.ts:34` / `src/secret-billing.ts:52`; hunk 2 vế giữ `1` đơn vị & xem cả 2 vế; thêm hunk xóa riêng `old L52–L54` ở `PR #818` (ảnh `08`) | Đạt |
| Review PR #55 (2): Nhãn đầu thẻ `Flow A` không khẳng định quá mức | Thêm `membershipMixed`: khi luồng có cả entry trực tiếp và cạnh tĩnh, đầu thẻ hiện `◆ [INFERENCE · Mixed: entry proved, static edge]` (VI: `Hỗn hợp: entry có bằng chứng, cạnh tĩnh`), giữ thành viên `checkoutSubmit` là `■` và `applyDiscount` là `◆`, `Flow A blocker=1`, `Flow B blocker=0` (ảnh `02`, `07`) | Đạt |
| Review PR #55 (3): Mobile `375×812` hiện dòng đích ngay & trả focus/tab/scroll | Drawer `#code-inspector` ghim cố định ở `<=960px` kèm `.inspector-backdrop`, `scrollIntoView` trên `.code-line.cited`, focus vào `Back (Esc)`, nhấn `Esc` trả đúng `tab`, `scrollY` và `focus` về nút mở (ảnh `17`–`19`) | Đạt |
| Review PR #55 `16f897bb` (1): CI cấp PR chưa ánh xạ không dẫn sai tới mã | Gỡ `path`/`line`/`snippetKey` khỏi `blk-05-pr-ci` (`signalScope: 'pr_level'`, `target.kind: 'scope'`), đổi nút sang `Inspect CI scope` / `Xem phạm vi CI`, chặn `OPEN_CODE` (`0` dòng tô sáng), giữ đối chứng `blk-01-ci-unit` (ảnh `20`) | Đạt |
| Review PR #55 `16f897bb` (2): Vế hunk thiếu trích đoạn & ẩn vế bị thu hồi | Thêm `missingSides` cho các vế còn quyền thiếu trích đoạn (`PR #821` hiện rõ thiếu `Old L4–L5` + lý do, vẫn mở được `Current L4–L6`, `Unique` đếm `1`); hỗ trợ trường hợp ngược lại (`Current` thiếu, `Old` còn mở được); vế bị thu hồi bị loại từ bước lọc quyền (`0` nhắc trong `missingSides`/HTML/JSON) (ảnh `09`) | Đạt |
| Review PR #55 `a845c7bf`: Cảnh báo tổng thiếu CI ở `PR #821` không dẫn sai tới mã | Đặt `mis-incomplete-ci` thành `signalScope: 'pr_level'`, `actionKind: 'scope'`, `scopeKey: 'ci:pending'`, gỡ `path`/`line`/`snippetKey`; `#risk-overview` chỉ hiện `Inspect CI scope` / `Xem phạm vi CI` (`0` dòng tô sáng nếu ép `OPEN_CODE`), giữ `Current (L4–L6)` ở `Unassigned` và khóa `Approve` (ảnh `09`) | Đạt |
| Thay đổi chung 2 luồng + test fail 1 luồng + CI cấp PR | Tách 2 trục `membershipEpistemic` / `signalEpistemic`; `Flow A: blocker=1, ■/◆`, `Flow B: blocker=0, ◆`, PR-level strip riêng (ảnh `02`, `07`) | Đạt |
| Tệp nhị phân / diff bị cắt trong tổng `Unique` | Đếm đúng `1` đơn vị cấp tệp (`kind: 'file'`) trong `Unique`, ghi rõ chưa thể kiểm chứng từng dòng (ảnh `04`, `08`) | Đạt |
| Mất quyền một phần (hunk span, tệp nhị phân, luồng chia sẻ, `A → B → C`) | Lọc fail-closed trước khi dựng tên/nhãn/hash/đếm/đích; đổi tên trung lập `endpoints A, C`; `0` rò canary EN/VI (ảnh `11`, `12`) | Đạt |
| Cổng UX trước khi sửa mã sản phẩm (AC8) | Chưa chạm `src/`, `web/`, `bin/`, `dist/`, `scripts/` | Đạt |

**Số đo prototype thực tế (Chrome `159.0.8154.113` headless CDP, `file://`, tách bạch khỏi reviewer thật):**

| Chỉ số | Nguồn đo | Kết quả |
| --- | --- | --- |
| `#bsum-blocker-bar` rect (`1366×900`) | Chrome CDP (`main-large-flows`) | `top: 335, bottom: 387, height: 51` (`≤ 900`) |
| `#bsum-blocker-bar` rect (`375×812`) | Chrome CDP (`main-large-flows`) | `top: 291, bottom: 367, height: 76` (`≤ 812`, `0` tràn ngang) |
| Mở top blocker → `.code-line.cited` (`375×812`) | Chrome CDP (`#bsum-blocker-bar`) | **`1` chạm**, `y=188..206` (`inViewport: true`), `Esc` trả `scrollY=0`, `tab=priority`, `focus=blk-01-ci-unit` |
| Mở thành viên AST → `.code-line.cited` (`375×812`) | Chrome CDP (`.fg-member`) | **`1` chạm**, `y=204..222` (`inViewport: true`), `Esc` trả `scrollY=1474`, `tab=priority`, `focus=flow-a::ast:checkout-submit` |
| Mở hunk `Unassigned` → `.code-line.cited` (`375×812`) | Chrome CDP (`src/pricing/discount.ts:L1–L4`) | **`1` chạm**, `4` dòng `y=121..155` (`inViewport: true`), `Esc` trả `scrollY=1379`, `tab=unassigned`, `focus=hunk:28a658af69b36e1e` |
| Request ngoài / Lỗi JS | Chrome CDP | **`0` request ngoài / `0` `pageErrors`** |
| Hiểu tổng quan `1–3` phút | Reviewer người thật | **`n = 0` — chưa đo** |
| Giảm `50–70%` thời gian không tăng bỏ sót | Reviewer người thật | **`n = 0` — chưa đo** |

---

## 7. Checklist duyệt Cổng UX (AC8) trước khi sang Chặng B

Anh Tuấn vui lòng xác nhận để chuyển sang **Chặng B (triển khai mã sản phẩm DF-703)**:
- [ ] Vị trí `#flow-groups` dưới `#risk-overview`, bảo toàn `#business-summary` (`#bsum-blocker-bar` trên khung đầu `1366×900` & `375×812`) và `#risk-overview` (ảnh `01`, `02`, `15`).
- [ ] Thanh đếm bất biến rời nhau (`Unique = AST + Uncovered hunks + Binary/truncated = Assigned unique + Unassigned`), tách rõ tệp nhị phân/bị cắt chưa kiểm chứng (ảnh `04`, `08`).
- [ ] Tách 2 trục tri thức (`membershipEpistemic` vs `signalEpistemic`), ca `Flow A` vs `Flow B` và dải CI cấp PR riêng (ảnh `02`, `07`, `14`).
- [ ] Mở đúng diff/dải dòng `.code-line.cited` (AST & hunk `Unassigned`) trong `1` chạm, `Esc` khôi phục tab (ảnh `05`).
- [ ] Xử lý `0` luồng thiếu dữ liệu, `[STALE · OLD HEAD]`, thu hồi một phần (`A → B → C`, hunk span, tệp nhị phân, luồng chia sẻ) và thu hồi toàn phần (ảnh `09`–`13`).
- [ ] `EN` mặc định, chuyển `VI` giữ nguyên 100% thứ tự và `0` tràn ngang trên `375×812` (ảnh `06`, `15`, `16`).
