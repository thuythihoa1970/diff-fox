# Đặc tả UX DiffFox v0.6 & Đối chiếu với v0.5 (DF-601)

- **Issue kế hoạch:** [thuythihoa1970/diff-fox#34](https://github.com/thuythihoa1970/diff-fox/issues/34)
- **Nền đối chiếu:** `main` [`a5fda368358bd9a6cf82cef75ee2cf38060d4d35`](https://github.com/thuythihoa1970/diff-fox/commit/a5fda368358bd9a6cf82cef75ee2cf38060d4d35) (tiếp nối DF-516 · [PR #33](https://github.com/thuythihoa1970/diff-fox/pull/33))
- **Bản prototype cục bộ:** `prototype/v0.6/index.html` (mở trực tiếp bằng trình duyệt, hướng dẫn tại `prototype/v0.6/README.vi.md`)
- **Kiểm thử tự động:** `test/prototype-v06.test.mjs`

> **Tuyên bố phạm vi & trung thực dữ liệu:** Toàn bộ PR mẫu (#482, #489, #476), tệp thay đổi, mã nguồn, cảnh báo, kết quả CI và phiên bản `v1 → v2` trong tài liệu và prototype này là **dữ liệu mô phỏng ngoại tuyến 100%**. Không dùng token, không gọi mạng, không gọi AI/GitHub thật, không đăng bình luận hay tự merge. Mã nguồn vận hành `v0.5` (`src/`, `web/`, `bin/`, `dist/`) được giữ nguyên.

---

## 1. Bối cảnh & Bài toán từ DiffFox v0.5

Từ báo cáo đánh giá nội bộ `v0.5.0` ([`docs/eval-v0.5-3prs.vi.md`](../eval-v0.5-3prs.vi.md)) và kiểm tra mã giao diện `web/main.js`, `web/advice.js`, người review gặp 4 nút thắt chính khi mở PR lớn do AI tạo (hàng chục đến hàng trăm tệp):

1. **Khởi động nhiều thao tác thủ công:** Ở `v0.5`, người dùng phải mở hộp thoại *Mở PR* rồi dán code hai bên, chọn hai thư mục cùng cấp gốc, hoặc chạy CLI sinh HTML/JSON. Chưa có hàng đợi PR ưu tiên theo rủi ro.
2. **Nhóm thay đổi lặp che khuất ngoại lệ:** Khi AI sửa hàng loạt ~90 tệp tương tự, giao diện danh sách phẳng của `v0.5` làm loãng sự chú ý; một tệp ngoại lệ rủi ro cao rất dễ bị bỏ sót nếu không được tách nổi riêng.
3. **Chưa tách bạch bằng chứng và suy luận trên sơ đồ:** Sơ đồ luồng của `v0.5` biểu diễn lời gọi tĩnh, nhưng chưa phân biệt rạch ròi bằng cả kiểu nét và nhãn chữ giữa *bằng chứng AST/diff/test* và *suy luận từ gọi động hoặc tệp ngoài JS/TS*.
4. **Đứt gãy tiến độ khi tác giả push commit mới (`HEAD` đổi):** Chưa có màn hình chỉ rõ phần nào mới đổi, kết luận/CI cũ nào mất hiệu lực, và phần nào (ghi chú ở tệp không đổi, các tệp lặp đã xem) được giữ nguyên.

---

## 2. Nguyên tắc thiết kế v0.6

- **Con người quyết định cuối cùng:** Prototype tuyệt đối **không tự approve**; nút `Approve` luôn bị khóa khi còn cảnh báo chặn, thiếu Issue/CI, kết luận mất hiệu lực hoặc còn phạm vi ngoài AST chưa kiểm tra.
- **Nhãn mô phỏng xuyên suốt:** Thanh cảnh báo trên cùng luôn gắn nhãn `[MÔ PHỎNG]` và ghi rõ `0 mạng · 0 token · 0 gọi AI/GitHub thật`.
- **An toàn khi bỏ màu (grayscale-safe):** Mọi mức rủi ro, bằng chứng/suy luận và trạng thái hiệu lực đều dùng đồng thời **nhãn chữ + ký hiệu/kiểu nét** (`■` viền dày, nét liền `[BẰNG CHỨNG]`, nét đứt `[SUY LUẬN]`, viền đứt `MẤT HIỆU LỰC DO HEAD ĐỔI`).
- **Tối giản đường đi tới dòng code & giữ ngữ cảnh quay lại:** Mở PR tới tổng quan `≤ 3` thao tác sau kết nối giả lập; từ cảnh báo tới đúng dòng code tô sáng + test liên quan `≤ 2` thao tác; bấm `Quay lại` hoặc `Esc` khôi phục màn trước, vị trí cuộn và bộ lọc.
- **Mở trực tiếp qua `file://`:** Dùng classic script thuần (`data.js`, `app.js`), CSS thuần (`styles.css`), SVG nội bộ; không dùng ES module, CDN, font ngoài hay `fetch()`.

---

## 3. Đặc tả 9 màn hình liên thông (PR mẫu #482 · 108 tệp · `v1 → v2`)

### Phân bổ dữ liệu mô phỏng của PR #482 (`108` tệp)
- **92 tệp nhóm lặp (`src/adapters/billing/`):**
  - `91` tệp đồng nhất (`adapter-01-region.ts` … `adapter-92-region.ts`), chuẩn hóa chữ ký `formatCurrency(amount, ctx)`, mặc định thu gọn.
  - **`1` ngoại lệ rủi ro cao ẩn trong nhóm lặp:** `src/adapters/billing/adapter-47-enterprise.ts` (bỏ `idempotencyKey` và đổi `roundMoney` sang `Math.floor`).
- **8 tệp logic lõi:** `discount-engine.ts`, `rounding.ts`, `order-service.ts`, `reconcile-handler.ts`, `retry-queue.ts`, `scope-guard.ts` (ngoài phạm vi task), `pricing.d.ts`, `feature-flags.ts` (mâu thuẫn `Issue #410`).
- **4 tệp kiểm thử:** `discount-engine.test.ts`, `adapter-47-enterprise.test.ts`, `reconcile-handler.test.ts`, `order-service.test.ts`.
- **4 tệp ngoài phân tích tĩnh (`skipped`):** `infra/terraform/webhook-timeout.tf`, `db/migrations/20261228_discount_tier.sql`, `docs/runbook-billing.md`, `config/gateway-routing.yaml`, kèm **2 điểm gọi động** (`registry[gatewayName]`, `EventEmitter.emit("charge.settled")`).
- Tổng: `92 + 8 + 4 + 4 = 108` tệp. Hai phiên bản: `v1` (`9a4c1d2`) và `v2` (`e7b3f80`) trên base `3c8a910`.

### Màn 1 · Bắt đầu (`start`)
Chọn URL PR mẫu (`github.example.invalid/acme/billing-core/pull/482`) hoặc repo cục bộ giả lập (không dán code, không chọn hai thư mục, không cấu hình HTML). Có hai nút thử nhanh ca biên **Thiếu quyền** và **Tải lỗi**.

![Màn 1 - Bắt đầu kết nối giả lập](screenshots/01-start-connect.png)

### Màn 2 · Danh sách PR ưu tiên (`queue`)
Sắp xếp PR theo rủi ro, lỗi chặn và việc còn lại (`PR #482` nghiêm trọng 108 tệp → `PR #489` thiếu Issue/CI 14 tệp → `PR #476` rủi ro thấp 6 tệp). Có bộ lọc nhanh (`Tất cả PR`, `Nghiêm trọng`, `Thiếu Issue/CI`).

![Màn 2 - Danh sách PR ưu tiên](screenshots/02-pr-queue.png)

### Màn 3 · Tổng quan thay đổi (`overview`)
Hiển thị lý do ưu tiên đọc, chỉ số tổng hợp (`108` tệp, `97/108` đã xem, `4` cảnh báo, `6` mục phạm vi bỏ sót). **Nhóm 92 tệp lặp thu gọn mặc định**, riêng **ngoại lệ `adapter-47-enterprise.ts`** luôn được tách nổi ở đầu màn với nút nhảy thẳng tới dòng code (`1 chạm`). Hỗ trợ mở rộng/tìm lọc trong 92 tệp khi cần.

![Màn 3 - Tổng quan PR #482 và ngoại lệ nhóm lặp](screenshots/03-pr-overview.png)

### Màn 4 · Yêu cầu từ Issue/PR (`requirements`)
Trích tiêu chí kèm nguồn (`Issue #410`, mô tả `PR #482`). Đánh dấu rõ tiêu chí vi phạm, tiêu chí **mâu thuẫn Issue ↔ PR** (`REQ-03`: cờ `newDiscountEngine` đặt `true` trái với yêu cầu `false`) và cho phép bật nhanh ca biên **Thiếu Issue/CI** (hoặc chuyển sang `PR #489`).

![Màn 4 - Yêu cầu có nguồn và phát hiện mâu thuẫn](screenshots/04-requirements-conflict.png)

### Màn 5 · Sơ đồ Trước / Sau / So sánh (`diagram`)
3 góc nhìn (`Luồng dữ liệu`, `Sequence`, `Lifecycle`) × 3 chế độ (`Trước PR`, `Sau PR`, `So sánh`). Phân biệt rõ **`[BẰNG CHỨNG]`** (nét liền) với **`[SUY LUẬN]` / `[SL]`** (nét đứt). Bấm vào nút trên sơ đồ để mở hộp chi tiết và truy vết thẳng tới cảnh báo.

![Màn 5 - Sơ đồ so sánh Bằng chứng vs Suy luận](screenshots/05-diagram-evidence-inference.png)

### Màn 6 · So sánh code 3 tầng (`code3way`)
So sánh song song `Gốc (base) / Hiện tại (HEAD) / Đề xuất minh họa` cho `adapter-47-enterprise.ts`, `reconcile-handler.ts`, `feature-flags.ts`, kèm bảng đánh đổi. Cho phép chọn `Chấp nhận hướng sửa đề xuất`, **`Giữ nguyên hiện tại (kèm lý do)`** hoặc `Cần kiểm chứng thêm`; lý do được đưa tự động vào bản tổng kết Màn 9.

![Màn 6 - So sánh code 3 tầng và đánh đổi](screenshots/06-code-3way-tradeoff.png)

### Màn 7 · Truy vết vấn đề → dòng code & test (`trace`)
Chuỗi `Cảnh báo → Bằng chứng → Đúng dòng code tô sáng + Test liên quan`. Cho phép lọc cảnh báo (`Tất cả`, `Mức chặn`, `Ngoại lệ lặp`) và lưu ghi chú tại dòng. Bấm `Quay lại` hoặc phím `Esc` để khôi phục đúng màn trước, `scrollY` và bộ lọc.

![Màn 7 - Truy vết cảnh báo đến đúng dòng code và test](screenshots/07-trace-alert-to-line.png)

### Màn 8 · Tái review sau khi push (`rereview`: `v1 → v2`)
Khi mô phỏng `HEAD` đổi từ `v1` (`9a4c1d2`) sang `v2` (`e7b3f80`), màn hình tách ngay thành 3 phần:
- **Kết luận cũ mất hiệu lực:** `ALERT-02` (`reconcile-handler.ts`), `ALERT-04` (`discount-engine.ts`) và kết quả CI `v1`.
- **Tiến độ & ghi chú còn hiệu lực:** `ALERT-01` (`adapter-47-enterprise.ts`), `ALERT-03` (`feature-flags.ts`) và trạng thái đã xem của `91` tệp lặp đồng nhất.
- **Thay đổi mới trong commit `v2`:** liệt kê cụ thể 4 tệp đổi ở `v2`.

![Màn 8 - Tái review sau khi push v2](screenshots/08-rereview-head-v2.png)

### Màn 9 · Tổng kết & soạn nhận xét (`summary`)
Tổng hợp lý do chặn theo đúng SHA hiện tại (`v1`/`v2`), quyết định từ Màn 6, trạng thái cảnh báo và phạm vi bỏ sót. Cho chọn `Yêu cầu sửa` hoặc `Cần kiểm chứng thêm`, soạn nhận xét, sao chép hoặc tải `.md`. **Không tự approve.**

![Màn 9 - Tổng kết và khóa tự approve](screenshots/09-summary-no-auto-approve.png)

### Ca biên · Thiếu quyền truy cập (`edge=missing_permission`)
Hiển thị thông báo chặn rõ ràng không yêu cầu dán token thật, kèm nút cấp quyền giả lập & thử lại.

![Ca biên - Thiếu quyền truy cập](screenshots/10-edge-cases-permission.png)

---

## 4. Biên bản nghiệm thu thao tác từng bước

### 4.1. Từ chọn PR / kết nối giả lập đến Tổng quan (`≤ 3` thao tác)
1. *(Bước kết nối giả lập tại Màn 1)*: Chọn nguồn mẫu (mặc định đã chọn `PR #482`) → bấm **Kết nối giả lập & mở danh sách PR** → mở Màn 2 (`queue`).
2. **Thao tác 1 (sau kết nối):** Tại Màn 2 (`queue`), bấm **Bắt đầu review →** trên thẻ `PR #482` → mở thẳng Màn 3 (`overview`).
- **Kết quả đo trên prototype:** **`1` thao tác sau kết nối** (tối đa `2` thao tác tính cả bước kết nối từ Màn 1), **đạt ngưỡng `≤ 3`**.

### 4.2. Từ cảnh báo đến đúng dòng code & test (`≤ 2` thao tác)
- **Từ Màn 3 (`overview`):** Bấm **Xem đúng dòng code (1 chạm) →** trên thẻ ngoại lệ `ALERT-01` (hoặc **Đi tới dòng code & test (1 chạm)** trên bất kỳ cảnh báo nào) → mở Màn 7 (`trace`) với dòng code đã tô sáng và test liên quan. **Số thao tác: `1` (đạt `≤ 2`).**
- **Từ Màn 4 (`requirements`):** Bấm **Xem bằng chứng & dòng code →** → mở Màn 7 đúng cảnh báo. **Số thao tác: `1` (đạt `≤ 2`).**
- **Từ Màn 5 (`diagram`):** Bấm vào nút trên sơ đồ (`1`) → bấm **Truy vết cảnh báo →** (`2`). **Số thao tác: `2` (đạt `≤ 2`).**

### 4.3. Chứng minh phát hiện ngoại lệ trong nhóm 92 tệp lặp
1. Mở Màn 3 (`overview`) ở trạng thái mặc định (`repExpanded === false`, nhóm 92 tệp đang thu gọn).
2. Thẻ cảnh báo đỏ **■ NGOẠI LỆ TRONG 92 TỆP LẶP** hiển thị ngay `src/adapters/billing/adapter-47-enterprise.ts` mà reviewer **không cần** mở rộng 92 tệp.
3. Bấm **Xem đúng dòng code (1 chạm) →** tới thẳng `ALERT-01`, dòng 20 (`Math.floor` thay cho `roundMoney`) và `idempotencyKey` bị xóa.
4. Khi bấm **Mở rộng 92 tệp** và nhập `adapter-47`, hàng ngoại lệ được viền đỏ và gắn chữ `■ [NGOẠI LỆ]`.

### 4.4. Chứng minh đổi HEAD (`v1 → v2`)
1. Ở `v1`, `ALERT-01` có ghi chú của reviewer tại `adapter-47-enterprise.ts` và `ALERT-02`/`ALERT-04` có kết luận ở `v1`.
2. Bấm **Mô phỏng push v2 (HEAD đổi)** trên thanh đầu trang hoặc Màn 8.
3. Xác minh:
   - **Mất hiệu lực:** `ALERT-02` (`reconcile-handler.ts`), `ALERT-04` (`discount-engine.ts`) chuyển sang `MẤT HIỆU LỰC DO HEAD ĐỔI` và CI `v1` không còn giá trị bằng chứng cho `v2`.
   - **Còn hiệu lực:** `ALERT-01` (`adapter-47-enterprise.ts`, gồm cả ghi chú tùy chỉnh), `ALERT-03` (`feature-flags.ts`) và trạng thái đã xem của `91` adapter lặp được giữ nguyên.

### 4.5. Bốn ca biên & Quay lại giữ trạng thái
- **Thiếu quyền:** Nút `Thử ca biên: Thiếu quyền` ở Màn 1 (`missing_permission`) + nút phục hồi.
- **Tải lỗi:** Nút `Thử ca biên: Tải lỗi` ở Màn 1 (`load_error`) + nút `Thử lại` khôi phục về hàng đợi.
- **Thiếu Issue/CI:** Mở `PR #489` hoặc bật nút `Mô phỏng thiếu Issue/CI` ở Màn 4 → Màn 9 tự động thêm lý do chặn và khóa gợi ý sẵn sàng.
- **HEAD thay đổi:** Chuyển đổi `v1 ↔ v2` ở thanh trên hoặc Màn 8.
- **Quay lại / `Esc`:** Lưu ngăn xếp gồm `screen`, `scrollY`, `overviewFilter`, `traceFilter`, `queueFilter`, `repExpanded`, `diagramType`, `diagramView`.

---

## 5. Bảng đo thao tác đối chiếu `v0.5` vs `v0.6`

| Tác vụ của reviewer | `v0.5` (đối chiếu từ `web/main.js`, `web/advice.js`) | `v0.6` Prototype (đo trực tiếp) | Chênh lệch / Nhận xét |
| --- | --- | --- | --- |
| Từ kết nối/mở báo cáo đến tổng quan rủi ro | Mở `Mở PR` → dán code/chọn 2 thư mục/nạp JSON → bấm phân tích (≥3–4 thao tác ngoài CLI) | `1` thao tác sau kết nối (`2` từ Màn 1) | Không cần dán code hay chọn 2 thư mục |
| Tìm 1 ngoại lệ ẩn trong 92 tệp lặp | Danh sách tệp/luồng phẳng, chưa gom 91 tệp lặp đồng nhất | `0` thao tác để thấy thẻ nổi; `1` thao tác mở đúng dòng | Giảm nhiễu lặp mà không che ngoại lệ |
| Từ cảnh báo đến đúng dòng code & test | Banner → *Xem đề xuất* (`advice`) → *Xem mã* (`inspect-advice`) = `2` thao tác (nhưng chưa hiện sẵn đoạn test liên quan ngay cạnh) | `1` thao tác từ Tổng quan/Yêu cầu; `2` từ Sơ đồ (kèm luôn đoạn test liên quan) | Đạt `≤ 2` và hợp nhất bằng chứng + test |
| Quay lại đúng vị trí & bộ lọc | Chỉ khôi phục tiêu điểm/cuộn khi đóng inspector (`closeInspector` ở DF-511) | `1` thao tác (`Quay lại` hoặc `Esc`) khôi phục cả màn trước, `scrollY` và bộ lọc | Xuyên suốt giữa các màn |
| Tái review sau khi push (`v1 → v2`) | Chưa có màn hình so sánh `v1 → v2` tích hợp; cần xuất/nhập hoặc chạy lại báo cáo | `1` thao tác chuyển `v1 → v2`, tự phân loại mất hiệu lực vs còn hiệu lực | Giữ tiến độ 91 tệp lặp và ghi chú không đổi |
| Chặn tự approve khi thiếu Issue/CI | Đã chặn qua `assess()` trong `src/advice.mjs` | Giữ nguyên nguyên tắc chặn + giải thích rõ trên Màn 9 | Đồng nhất triết lý an toàn |

---

## 6. Tách bạch 3 nhóm số liệu (chống nhầm lẫn mô phỏng với thực đo)

### 6.1. Số liệu thao tác đo trực tiếp (deterministic)
- `PR #482` kết nối giả lập → Tổng quan: **`1` thao tác sau kết nối** (`2` từ Màn 1), kiểm tra tự động trong `test/prototype-v06.test.mjs`.
- Cảnh báo → Dòng code tô sáng + test: **`1` thao tác** từ Tổng quan/Yêu cầu; **`2` thao tác** từ Sơ đồ.
- Gọi mạng ngoài khi mở `prototype/v0.6/index.html`: **`0`** (quét tĩnh + mở cục bộ qua `file://`).
- Thay đổi mã `v0.5` (`src/`, `web/`, `bin/`, `dist/`): **`0` tệp sửa đổi**.

### 6.2. Dữ liệu mô phỏng (synthetic fixture)
- Số tệp của `PR #482` (`108`), nhóm lặp (`92` gồm `91` đồng nhất + `1` ngoại lệ `adapter-47-enterprise.ts`), `8` tệp lõi, `4` tệp test, `4` tệp skipped, `2` điểm gọi động, `4` cảnh báo, `2` phiên bản `v1`/`v2`, kết quả CI mô phỏng.
- Các con số này chỉ phục vụ trình diễn trải nghiệm và kiểm thử logic giao diện, **không phải** độ chính xác (precision/recall) trên mã thật.

### 6.3. Phương pháp pilot đo thời gian hiểu PR & lỗi nghiêm trọng bỏ sót *(CHƯA đo người dùng thật: `n = 0`)*
Để đánh giá xem `v0.6` có thực sự giúp người review nhanh hơn và ít bỏ sót lỗi hơn `v0.5` hay không, đề xuất chạy thử nghiệm có đối chứng sau khi hoàn tất phần tích hợp dữ liệu thật:

1. **Bộ dữ liệu chuẩn (ground truth):** Tối thiểu `12` PR lớn có đáp án lỗi nghiêm trọng do maintainer khóa trước (gồm ca ngoại lệ ẩn trong nhóm lặp, ca mâu thuẫn Issue/PR, ca thay đổi ngoài JS/TS và ca push `v1 → v2`).
2. **Thiết kế luân phiên chéo (crossover A/B):** Tối thiểu `4` reviewer độc lập; mỗi PR được review bởi hai người khác nhau (một người dùng quy trình `v0.5`, một người dùng `v0.6`). Mỗi reviewer chỉ xem mỗi PR **một lần** để tránh hiệu ứng nhớ đáp án.
3. **Chỉ số chính:**
   - **Thời gian hiểu PR và ra quyết định (`Time-to-Decision`):** Trung vị thời gian chủ động (phút) từ lúc mở PR đến lúc hoàn thành bản nháp nhận xét có dẫn chứng (tách riêng thời gian chờ CI/mạng).
   - **Tỷ lệ bỏ sót lỗi nghiêm trọng (`Critical Bug Miss Rate`):** `số lỗi nghiêm trọng trong đáp án không được nêu / tổng số lỗi nghiêm trọng trong đáp án`. Báo cả tử số và mẫu số từng PR.
   - **Tỷ lệ tái xác minh sai sau push (`False Re-check / Premature Close`):** Số kết luận còn đúng bị buộc làm lại và số lỗi chặn bị đóng nhầm sau `v1 → v2`.
4. **Quy tắc trung thực:** Không công bố phần trăm tiết kiệm thời gian hay giảm bỏ sót cho tới khi có kết quả đo thật với người dùng. **Hiện trạng DF-601: `0` lượt đo người dùng thật.**

---

## 7. Phần chưa kiểm chứng & Rủi ro còn lại

- **Chưa kiểm chứng người dùng thật:** Chưa đo `Time-to-Decision` hay `Critical Bug Miss Rate` trên reviewer độc lập.
- **Chưa tích hợp backend thật:** Chưa đọc GitHub API, Git CLI trực tiếp hay CI thật (thuộc các giai đoạn sau DF-601).
- **Trình duyệt chụp ảnh:** Ảnh được chụp bằng Google Chrome headless cục bộ ở desktop (`1440px`); bố cục di động (`max-width: 720px`) đã có CSS đáp ứng nhưng chưa kiểm thử tự động trên thiết bị di động thật.
- **Bộ đếm thao tác:** Phản ánh đường dẫn ngắn nhất được thiết kế; thời gian thực tế của reviewer còn phụ thuộc vào độ dài diff và kinh nghiệm domain.
