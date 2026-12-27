# Đánh giá DiffFox v0.5.0 trên 3 PR nội bộ (DF-516)

> **Phạm vi & tính trung thực:** Báo cáo này đánh giá **DiffFox `v0.5.0`** ([release `v0.5.0`](https://github.com/thuythihoa1970/diff-fox/releases/tag/v0.5.0), SHA [`7432aead7e54da278050c505c97ff2c631630fa0`](https://github.com/thuythihoa1970/diff-fox/commit/7432aead7e54da278050c505c97ff2c631630fa0), CI 3/3 đạt tại [run 52095683157](https://github.com/thuythihoa1970/diff-fox/actions/runs/52095683157), PR [#31](https://github.com/thuythihoa1970/diff-fox/pull/31) HEAD [`1e830a2ef5af222f6bfcfb231f11ff7b2f73c027`](https://github.com/thuythihoa1970/diff-fox/commit/1e830a2ef5af222f6bfcfb231f11ff7b2f73c027)) trên đúng 3 PR nội bộ đã được duyệt trong [Issue #32](https://github.com/thuythihoa1970/diff-fox/issues/32) (`PLAN v1`, mã `v1-62d3680e06`). Toàn bộ lượt đo chạy ngoại tuyến 100%, **0 thực thi mã PR, 0 gọi API AI thật, 0 gửi dữ liệu ra ngoài**.

## 1. Căn cứ được phép sử dụng & thiên lệch tự đánh giá

- **Căn cứ dữ liệu:** 3 PR đã merge của chính kho công khai [`thuythihoa1970/diff-fox`](https://github.com/thuythihoa1970/diff-fox) (giấy phép **MIT**), đọc trực tiếp từ Git blob cục bộ bằng chế độ `--direct`.
- **Công khai thiên lệch dogfooding:** Cả 3 PR đều do chính maintainer dự án tạo và merge, có **0 review comment từ bên thứ ba** trên GitHub. Kết quả này **chỉ phản ánh thử nghiệm nội bộ (dogfooding)** trên chính mã nguồn DiffFox, **không thay thế** bằng chứng từ người dùng thật hay dự án bên ngoài.
- **Lựa chọn 3 ca:**
  1. [PR #17](https://github.com/thuythihoa1970/diff-fox/pull/17) (`DF-509`) — bảo mật / khử rò rỉ dữ liệu backend (`--exclude`, `contextMeta`, `stderr`).
  2. [PR #21](https://github.com/thuythihoa1970/diff-fox/pull/21) (`DF-511`) — giao diện web / DOM / tiêu điểm / cuộn / CSS và masking nhãn trợ năng.
  3. [PR #25](https://github.com/thuythihoa1970/diff-fox/pull/25) (`DF-513`) — thay đổi xuyên tầng Planner + CLI + Web + tài liệu.

## 2. Phương pháp đo, đơn vị đo & quy tắc phân loại (khóa trước khi chạy)

### 2.1. Quy trình 2 lượt ngoại tuyến cho mỗi PR

Theo thiết kế CLI `v0.5.0` ([`src/cli.mjs`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/src/cli.mjs)), nhánh `--preview-ai` không ghi tệp `--out`. Do đó mỗi PR được chạy thành **2 lượt độc lập** với cùng `--base`, `--head`, `--direct`, và cùng tệp `--task` cố định:

1. **Lượt 1 (Phân tích tĩnh):** Xuất báo cáo JSON qua `--out report-pr<N>.json --force`. Tín hiệu `advice.items` được tính tất định từ báo cáo này qua `assess(model, checklist(model, model.metadata.task), { viewed: [], results: {}, ai: null })` ([`src/advice.mjs`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/src/advice.mjs), [`src/review.mjs`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/src/review.mjs)) — cùng hàm CLI dùng để in tóm tắt.
2. **Lượt 2 (Kiểm tra phạm vi ngoại tuyến):** Chạy riêng `--preview-ai --format json` (không dùng `--out`) để đo `planStatus`, `limits`, `budget`, `summary` và `git.skipped`. Mã thoát `3` khi `planStatus === "blocked"` (`max_requests_exceeded` với mặc định `maxRequests: 5`) là hành vi chặn trước mạng đúng thiết kế, không phải lỗi CLI.

Môi trường tái lập cục bộ: `Node.js v22.9.0`, chỉ cài gói ngoại tuyến từ cache (`npm ci --offline --ignore-scripts --no-audit --no-fund`), không dùng biến môi trường khóa API.

### 2.2. Ba lớp đơn vị đo tách biệt

1. **Tín hiệu gợi ý review (`advice.items`):** Định danh theo `(id, location, node, rule, tier)`. Các luật quan sát được ở 3 ca gồm `removed`, `frequency`, `guard`, `returns` (không phát sinh `syntax` hay `contract`).
2. **Đường gọi ảnh hưởng (`impacts`):** Các **nút gọi chưa sửa (`node.state === 'same'`)** có đường gọi tĩnh tới ký hiệu thay đổi (theo [`src/analyze.mjs#L620-L665`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/src/analyze.mjs#L620-L665)). Một nút chưa sửa có thể nằm trong **tệp chưa sửa** hoặc trong **tệp có sửa hàm/nút khác**; bảng đối chiếu bên dưới tách rõ cả hai trạng thái. Luôn báo riêng **đường gọi sản phẩm (`!p.test`)** và **đường gọi kiểm thử (`p.test`)**.
3. **Phạm vi & tệp ngoài phân tích (`skipped` / `preview-ai`):** Tệp không thuộc tập phân tích JS/TS (`.html`, `.css`, `.md`, ...) và thông số gói xem trước ngoại tuyến. Không gộp tệp `skipped` vào `FN` của bộ phân tích JS/TS.

### 2.3. Bốn nhãn loại trừ lẫn nhau & quy tắc tính số liệu

| Nhãn | Định nghĩa áp dụng nhất quán cho cả 3 ca |
| --- | --- |
| **Đúng (`TP`)** | Với `advice.item`: chỉ đúng vào thay đổi logic, nhánh điều kiện, hợp đồng hàm, hoặc điểm kiểm thử hồi quy thực sự liên quan tới mục tiêu PR (kể cả thêm nhánh kiểm tra quyền/lỗi/che dữ liệu). Với `impact`: đường gọi tĩnh từ **nút gốc chưa sửa (`node.state === 'same'`)** (có thể thuộc tệp chưa sửa hoặc tệp có sửa nút khác) tới ký hiệu thay đổi có thật ở `base`/`HEAD`. |
| **Báo nhầm (`FP`)** | Tín hiệu nhiễu thuần do tái cấu trúc cú pháp, đổi tên biến tương đương, tách helper nội bộ (mà logic không bị mất), thay đổi số lần gọi hàm tiện ích định dạng/UI/chuẩn hóa thuần (`esc`, `byId`, `$`, `isPlainObject`, `normalizePath`), hoặc dịch vị trí gọi hàm tiện ích trong cùng biểu thức điều kiện tương đương. |
| **Bỏ sót (`FN`)** | Thay đổi logic/rủi ro thực tế nằm **trong phạm vi phân tích tĩnh JS/TS** của tập đối chứng khóa trước (`GT-*-*`) nhưng không có `advice.item` nào gắn trực tiếp vào điểm đó (ví dụ: tệp mới hoàn toàn, hàm mới được thêm, hoặc thay đổi hằng số/tập dữ liệu). Các tệp ngoài phân tích tĩnh (`skipped`) và hành vi runtime được báo riêng ở mục giới hạn. |
| **Chưa xác minh (`Unverified`)** | Không đủ bằng chứng tĩnh để kết luận đúng/sai mà không chạy mã PR. Không ép vào `TP` hay `FP`. |

**Quy tắc ghép, tách 3 tầng bằng chứng & chống suy diễn:**
- **Không** dùng CI xanh để tự kết luận một cảnh báo là đúng hay sai.
- **Tách rõ 3 tầng bằng chứng (không gộp lẫn):**
  1. **Đối chứng khóa trước (`GT-*-*`):** danh sách hạng mục mức mô-đun/tệp/khối thay đổi được khóa **trước** khi chạy DiffFox (mục `§4.2`, `§5.2`, `§6.2`).
  2. **Chấm lại sau review (post-review rescoring):** khi vòng review chỉ ra lỗi phân loại ban đầu, tài liệu ghi rõ vết thay đổi từ bản đầu (`5c8d3c1f`) sang bản chỉnh (`86a7a991`) kèm lý do kỹ thuật thay vì trình bày như điểm số nguyên bản chưa sửa (xem lịch sử ở `§6.5`).
  3. **Phân nhóm hậu nghiệm cho `FN` (`3/8`, `2/4`, `3/6`):** các số đếm này là **phân nhóm hậu nghiệm** được lập **sau khi xem kết quả** (không phải mẫu số khóa trước). Quy tắc nhóm: mỗi đơn vị là một hàm/nhóm hàm cùng trách nhiệm, một tệp thêm mới hoàn toàn, hoặc một hằng/tập dữ liệu trọng yếu thuộc phạm vi JS/TS của `GT-*-*`. Do độ mịn khác nhau giữa một tệp mới và một hàm đơn lẻ (ví dụ ở Ca 2, toàn bộ `web/flow-state.js` tính `1` đơn vị còn riêng `closeInspector` cũng tính `1` đơn vị), các phân số này **không** dùng để tính `Recall` hay so sánh tỷ lệ giữa các ca.
- `Precision (advice.items) = TP / (TP + FP)` chỉ được tính khi `TP + FP > 0` và kèm đầy đủ số đếm, mẫu số và số lượng `Unverified` (ở cả 3 ca đều có `Unverified = 0`).
- **`Recall` phát hiện lỗi ẩn (bug-finding recall):** Ghi rõ **`N/A`** cho cả 3 ca vì cả 3 là PR nội bộ đã merge với 0 review comment bên thứ ba nên không có tập lỗi ẩn độc lập hoàn chỉnh làm mẫu số.
- **`Recall` của `impacts`:** Ghi rõ **`N/A`** vì chưa thực hiện quét độc lập toàn bộ đồ thị caller toàn kho cho từng ký hiệu đổi.
- **Không suy rộng** số liệu từ `n = 3` PR nội bộ thành tỷ lệ tổng quát cho các dự án khác.

---

## 3. Tổng hợp nhanh 3 case study

| Chỉ số (báo riêng từng ca, không cộng suy rộng) | Ca 1 · PR #17 (DF-509) | Ca 2 · PR #21 (DF-511) | Ca 3 · PR #25 (DF-513) |
| --- | --- | --- | --- |
| Tệp diff (phân tích / ngoài phân tích `skipped`) | `6 / 1` (tổng `7`) | `5 / 2` (tổng `7`) | `11 / 2` (tổng `13`) |
| Tệp phân tích (sản phẩm / test) | `3 / 3` | `3 / 2` | `5 / 6` |
| Lỗi cú pháp / hợp đồng (`diagnostics` / `contracts`) | `0 / 0` | `0 / 0` | `0 / 0` |
| Trạng thái khuyến nghị tĩnh (chưa có biên bản CI) | `Cần kiểm tra thêm` | `Cần kiểm tra thêm` | `Cần kiểm tra thêm` |
| `advice.items` (`TP / FP / Unverified`, tổng) | `15 / 16 / 0` (`31`) | `23 / 12 / 0` (`35`) | `9 / 3 / 0` (`12`) * |
| `Precision` của `advice.items` (mẫu số `TP + FP`) | `15/31` (`48,4%`) | `23/35` (`65,7%`) | `9/12` (`75,0%`) * |
| `FN` (phân nhóm hậu nghiệm từ `GT` gốc, tách khỏi `skipped`) | `3/8` đơn vị | `2/4` đơn vị | `3/6` đơn vị |
| `Recall` phát hiện lỗi ẩn | `N/A` (thiếu đối chứng) | `N/A` (thiếu đối chứng) | `N/A` (thiếu đối chứng) |
| `impacts` sản phẩm (`TP / FP / Unverified`) | `4 / 0 / 0` (`4`) | `0` (`N/A`) | `4 / 0 / 0` (`4`) |
| `impacts` kiểm thử (`TP / FP / Unverified`) | `1 / 0 / 0` (`1`) | `0` (`N/A`) | `10 / 0 / 0` (`10`) |
| `Recall` của `impacts` | `N/A` | `N/A` | `N/A` |
| Lượt 2 `--preview-ai` (`required / max`, exit) | `48 / 5` (exit `3`) | `27 / 5` (exit `3`) | `102 / 5` (exit `3`) |

*\*Ghi chú minh bạch:* Ở Ca 3 (PR #25), bản đầu [`5c8d3c1f`](https://github.com/thuythihoa1970/diff-fox/commit/5c8d3c1fd3a261c0fab6ca6f46a8e76c11b8f5f7) chấm `4 TP / 8 FP` (`4/12 = 33,3%`); sau vòng review, 7 cảnh báo `guard` tại `src/plan.mjs:1906` được đối chiếu lại ở [`86a7a991`](https://github.com/thuythihoa1970/diff-fox/commit/86a7a9910aa6709626507feaace8939f55d39e98) thành `9 TP / 3 FP` (`9/12 = 75,0%`, chi tiết tại `§6.5`). Các số `FN` `3/8`, `2/4`, `3/6` là **phân nhóm hậu nghiệm** lập sau khi xem kết quả (không phải mẫu số khóa trước) và **không** dùng để tính `Recall`.

---

## 4. Ca 1 — PR #17 (`DF-509`: Khử rò rỉ `--exclude` trong báo cáo JSON/HTML)

- **PR:** [thuythihoa1970/diff-fox#17](https://github.com/thuythihoa1970/diff-fox/pull/17) (`MERGED`, tác giả `phanngoctuan1990`, 0 review comment bên thứ ba)
- **Issue gốc:** [Issue #16](https://github.com/thuythihoa1970/diff-fox/issues/16) (đối chiếu lỗi `BB-4` trong [`docs/RELEASE-0.5.vi.md`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/docs/RELEASE-0.5.vi.md))
- **Cặp commit:** `base` [`af06f20a216873f33ff885a2ab156f1e0e2d1de6`](https://github.com/thuythihoa1970/diff-fox/commit/af06f20a216873f33ff885a2ab156f1e0e2d1de6) → `HEAD` [`83351a068bc476fc030a80e5d13f2ed1c816f721`](https://github.com/thuythihoa1970/diff-fox/commit/83351a068bc476fc030a80e5d13f2ed1c816f721) (7 tệp)
- **CI (tham khảo độc lập, không suy trực tiếp TP/FP):** 3/3 đạt Node 20/22/24 tại [run 51569791995](https://github.com/thuythihoa1970/diff-fox/actions/runs/51569791995)

### 4.1. Yêu cầu `--task` cố định (`task-pr17.md`)

```text
[REQ-01] Khử hoàn toàn tên thư mục, đường dẫn và ký hiệu tệp bị loại (--exclude) trong contextMeta (edgeSiteViaPaths, omittedRefs) và toàn bộ báo cáo JSON/HTML. [sanitizeReportForOutput]
[REQ-02] Áp dụng --exclude ở cả nhánh CLI không có --ai và lọc stderr skipped/lỗi theo allowlist mã lỗi an toàn. [runCli]
[REQ-03] Bảo toàn đối chứng hợp lệ, trạng thái AI dở dang và chế độ verified khi không có --exclude. [portable]
[REQ-04] Giữ idempotent khi vòng lặp importSession -> portable -> importSession không double-hash và 0 rò canary. [sanitizeAiForExport]
```

### 4.2. Đối chứng độc lập đã khóa trước

- `GT-17-1` (`src/session.mjs`): tách `sanitizeModelCore`, thêm `sanitizeContextMeta`/`sanitizeSafeErrorCode`/`formatSafeErrorByCode`/token hash, đổi nhánh & giá trị trả về trong `portable`/`sanitizeReportForOutput`/`sanitizeAiForExport`/`sanitizeManifestForExport`/`sanitizeDisclosureList`.
- `GT-17-2` (`src/cli.mjs`): đổi chữ ký `writeReportOutput`, thêm `effectiveExcludedPaths`/`hasRestrictedScope` trong `runCli`.
- `GT-17-3` (`dist/index.html`): ngoài phân tích tĩnh (`skipped`).
- `GT-17-4`: CI 3/3 xanh, có test hồi quy, 0 review comment bên thứ ba.

### 4.3. Lệnh tái lập ngoại tuyến trên `v0.5.0`

```sh
# Lượt 1: phân tích tĩnh (exit 0)
node bin/difffox.mjs --repo . \
  --base af06f20a216873f33ff885a2ab156f1e0e2d1de6 \
  --head 83351a068bc476fc030a80e5d13f2ed1c816f721 \
  --direct --pr 17 --title "PR #17 DF-509" \
  --task ./task-pr17.md --out ./report-pr17.json --force

# Lượt 2: kiểm tra phạm vi ngoại tuyến (exit 3 — blocked trước mạng vì 48 > 5)
node bin/difffox.mjs --repo . \
  --base af06f20a216873f33ff885a2ab156f1e0e2d1de6 \
  --head 83351a068bc476fc030a80e5d13f2ed1c816f721 \
  --direct --pr 17 --title "PR #17 DF-509" \
  --task ./task-pr17.md --preview-ai --format json > ./preview-pr17.json
```

### 4.4. Kết quả thực tế của DiffFox

- **Lượt 1:** `6` tệp phân tích (`3` sản phẩm: `scripts/demo-v05.mjs`, `src/cli.mjs`, `src/session.mjs`; `3` test: `test/cli.test.mjs`, `test/release-v05.test.mjs`, `test/session.test.mjs`); `1` tệp ngoài phân tích (`dist/index.html`); `0` `diagnostics`; `0` `contracts`; `31` `advice.items` (`30` `check`, `1` `tip`); `5` `impacts` (`4` sản phẩm, `1` test). Cả 4 dòng `REQ-01..04` liên kết đúng 4 hàm mục tiêu và đều giữ trạng thái `unknown` (chưa có biên bản CI).
- **Lượt 2 (`--preview-ai`):** `planId: plan:sha256:15844e5838eed69e`, `planStatus: blocked`, `blockedBeforeNetwork: true`, `blockReason: max_requests_exceeded`, `primaryRequests: 48`, `requiredRequests: 48`, `plannedRequests: 0`, `maxRequests: 5`, `totalChars: 890703`, `totalBytes: 899262`, `estimatedInputTokens: 244654` (`heuristic_chars_div_4`, `costStatus: unknown`), `manifest.files: 6` (tất cả `blocked`), `snippets: 235` (`not_approved: 119`, `missing_source: 116`), `git.skipped: ["dist/index.html"]`, mã thoát `3`.

### 4.5. Đối chiếu từng `advice.item` (`31/31`)

| # | Luật / Vị trí | Ký hiệu | Nhãn | Lý do đối chiếu diff tĩnh |
| --- | --- | --- | --- | --- |
| 1 | `removed` · `src/session.mjs:601` (trước PR) | `sanitizeAiForExport` | `TP` | Đổi thật từ `normalizeRevokedScope(revokedScope)` sang `collectEffectiveRevokedScope({ ai }, revokedScope)` để tôn trọng `ai.revokedScope`. |
| 2 | `frequency` · `src/session.mjs:912` | `sanitizeAiForExport` | `TP` | `isPathInRevokedScope` 3→6 vị trí do bổ sung lọc `changedPaths`, `deselectedChangedPaths`, `files`. |
| 3 | `frequency` · `src/session.mjs:922` | `sanitizeAiForExport` | `TP` | `redactDeep` 3→1 do chuyển `rejectedDetails` qua `sanitizeRejectedDetails` để khử đường dẫn bị loại. |
| 4 | `guard` · `src/session.mjs:1025` | `sanitizeAiForExport` | `TP` | Thêm nhánh `!(useSafeErrorPolicy)` cho `o.error` (allowlist mã lỗi an toàn). |
| 5 | `guard` · `src/session.mjs:1100` | `sanitizeAiForExport` | `TP` | Thêm nhánh `!(useSafeErrorPolicy)` cho `ai.liveStateError`. |
| 6 | `frequency` · `src/session.mjs:1161` | `sanitizeManifestForExport` | `FP` | `isPlainObject` 2→3 chỉ là kiểm tra kiểu phụ trợ. |
| 7 | `frequency` · `src/session.mjs:1172` | `itemInScope` | `TP` | `idPath` 3→10 do mở rộng kiểm tra `fromNodeId`, `toNodeId`, `from`, `to`. |
| 8 | `guard` · `src/session.mjs:1213` | `sanitizeManifestForExport` | `TP` | Đảo nhánh trọng yếu `item?.kind === 'excluded' ||` → `item?.kind !== 'excluded' &&`. |
| 9 | `frequency` · `src/session.mjs:1208` | `sanitizeManifestForExport` | `TP` | `idPath` 4→11 do bổ sung lọc `excluded`, `entries`, `supporting`, `crossPacketDependencies`, `provenanceIssues`. |
| 10 | `removed` · `src/session.mjs:853` (trước PR) | `sanitizeManifestForExport` | `FP` | Bọc qua hàm nội bộ `pathInScope` vẫn gọi `isPathInRevokedScope`; không mất kiểm tra. |
| 11 | `frequency` · `src/session.mjs:1593` | `portable` | `FP` | `isPlainObject` 2→1 do tách sang `sanitizeModelCore`. |
| 12 | `frequency` · `src/session.mjs:1609` | `portable` | `FP` | `redactSecrets` 15→7 do tách sang `sanitizeModelCore`. |
| 13 | `frequency` · `src/session.mjs:1762` | `portable` | `FP` | `isPathInRevokedScope` 9→6 do tách sang `sanitizeModelCore`. |
| 14 | `removed` · `src/session.mjs:982` (trước PR) | `portable` | `FP` | `normalizeRelativePath` chuyển vào `sanitizeModelCore` / `redactPathToken`. |
| 15 | `removed` · `src/session.mjs:985` (trước PR) | `portable` | `FP` | `redactLinesInCode` chuyển vào `sanitizeModelCore`. |
| 16 | `removed` · `src/session.mjs:1016` (trước PR) | `portable` | `FP` | `sha256Hex16` chuyển vào `redactPathToken`/`redactNodeIdToken`. |
| 17 | `frequency` · `src/session.mjs:1857` | `portable` | `FP` | `isSpanInRevokedScope` 4→1 do tách sang `sanitizeModelCore`. |
| 18 | `frequency` · `src/session.mjs:1691` | `portable` | `FP` | `redactDeep` 12→13 do dịch chuyển cấu trúc khi tách helper. |
| 19 | `removed` · `src/session.mjs:1313` (trước PR) | `portable` | `FP` | `parseSnippetIdSpan` chuyển vào `isSnippetIdInRevokedPath`. |
| 20 | `frequency` · `src/session.mjs:1918` | `sanitizeReportForOutput` | `FP` | `redactSecrets` 5→1 do tách sang `sanitizeModelCore`. |
| 21 | `frequency` · `src/session.mjs:1974` | `sanitizeReportForOutput` | `FP` | `isPathInRevokedScope` giảm do tách sang `sanitizeModelCore`. |
| 22 | `removed` · `src/session.mjs:1457` (trước PR) | `sanitizeReportForOutput` | `FP` | `sha256Hex16` chuyển vào `sanitizeModelCore` / `redactPathToken`. |
| 23 | `guard` · `src/session.mjs:782` | `sanitizeDisclosureList` | `TP` | Thay đổi nhánh để áp dụng `restrictError` / `useSafeErrorPolicy`. |
| 24 | `guard` · `src/session.mjs:1165` | `idPath` | `FP` | Báo "đã bỏ nhánh" nhưng thực tế chuyển sang gọi `inferPathFromNodeId`. |
| 25 | `guard` · `src/session.mjs:1180` | `itemInScope` | `TP` | Bổ sung mảng `candidates` để bắt đủ đường dẫn bị loại. |
| 26 | `guard` · `src/session.mjs:1604` | `portable` | `FP` | Nhiễu lệch chỉ số nhánh AST (`typeof cloned.metadata.task → review.evidence`) sau khi tách `sanitizeModelCore`. |
| 27 | `guard` · `src/session.mjs:1931` | `sanitizeReportForOutput` | `TP` | Thêm nhánh `isPlainObject(clean.contextMeta)` → `sanitizeContextMeta` (sửa `BB-4`). |
| 28 | `guard` · `src/cli.mjs:575` | `writeReportOutput` | `TP` | Thêm nhánh `excludedPaths` → `revokedScope`. |
| 29 | `guard` · `src/cli.mjs:803` | `runCli` | `TP` | Thêm gộp `effectiveExcludedPaths` từ `selectionData` và `--exclude`. |
| 30 | `guard` · `scripts/demo-v05.mjs:228` | `main` | `TP` | Thay đổi thật (bỏ vòng lặp kiểm từng mục để quét toàn bộ `exclRaw`), nhưng số dòng báo ở khai báo `main` (`228`) thay vì vùng sửa (`638`). |
| 31 | `returns` · `src/session.mjs:1742` | `portable` | `TP` | Cảnh báo hợp lý (`tip`): hợp đồng trả về của `portable` đổi và có 2 luồng sản phẩm phụ thuộc. |

- **Điểm bỏ sót tĩnh (`FN = 3/8` — phân nhóm hậu nghiệm, ánh xạ về `GT-17-*` gốc, không phải mẫu số khóa trước; tách riêng khỏi `GT-17-3` `skipped` `dist/index.html`):**
  - **Không có `advice.item` trực tiếp (`3` đơn vị `FN`, đều thuộc `GT-17-1` — `src/session.mjs`):** (1) `sanitizeContextMeta` (chỉ có `[27]` ở nơi gọi), (2) `sanitizeSafeErrorCode` / `formatSafeErrorByCode`, (3) nhóm token hash & scope mới (`redactPathToken`/`redactScopeRuleToken`/`redactNodeIdToken`/`buildSanitizedExportedScope`).
  - **Đã có tín hiệu trực tiếp (`5` đơn vị):** `4` thuộc `GT-17-1` (`sanitizeAiForExport`, `sanitizeManifestForExport`, `sanitizeDisclosureList`, `portable`/`sanitizeReportForOutput`) + `1` thuộc `GT-17-2` (`src/cli.mjs`: `writeReportOutput`/`runCli`).
  - *Lưu ý:* `Recall` phát hiện lỗi ẩn vẫn là `N/A` (không có tập lỗi ẩn độc lập hoàn chỉnh).
- **Đối chiếu `impacts` (`5/5` `TP` — tách rõ nút gốc chưa sửa vs tệp gốc):**

| # | Loại | Nút gốc (`node.state = same`) | Trạng thái tệp gốc | Nút đích (`modified`) | Đường gọi & dòng (`base` → `HEAD`) | Nhãn |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Sản phẩm | `web/main.js::<module>` | Tệp chưa sửa | `src/session.mjs::portable` | `web/main.js::<module> → src/session.mjs::portable` (`L1019` → `L1019`) | `TP` |
| 2 | Sản phẩm | `bin/difffox.mjs::<module>` | Tệp chưa sửa | `src/cli.mjs::runCli` | `bin/difffox.mjs::<module> → src/cli.mjs::runCli` (`L10` → `L10`) | `TP` |
| 3 | Sản phẩm | `scripts/demo.mjs::<module>` | Tệp chưa sửa | `src/session.mjs::portable` | `scripts/demo.mjs::<module> → reread` (`L79,L80`) `→ json` (`L77`) `→ src/session.mjs::portable` (`L76`) (khớp `base`/`HEAD`) | `TP` |
| 4 | Sản phẩm | `scripts/demo-v05.mjs::<module>` | **Tệp có sửa nút khác** (`main`) | `scripts/demo-v05.mjs::main` | `scripts/demo-v05.mjs::<module> → scripts/demo-v05.mjs::main` (`L661` → `L661`) | `TP` |
| 5 | Kiểm thử | `test/cli.test.mjs::assertBlockedSendAndRetry` | **Tệp có sửa nút khác** | `src/cli.mjs::runCli` | `test/cli.test.mjs::assertBlockedSendAndRetry → src/cli.mjs::runCli` (`base L1585` → `HEAD L1589`) | `TP` |

- **Tổng hợp số đếm Ca 1:** `advice.items`: `TP = 15`, `FP = 16`, `Unverified = 0`, mẫu số = `31` → `Precision = 15/31 (48,4%)`; `FN` (phân nhóm hậu nghiệm) = `3/8`; `Recall` lỗi ẩn = `N/A`. `impacts`: `4/4` sản phẩm (`3` tệp chưa sửa + `1` tệp có sửa nút khác) + `1/1` test (`1` tệp có sửa nút khác) (`Recall = N/A`).

---

## 5. Ca 2 — PR #21 (`DF-511`: UI DOM/Focus/Scroll + lý do loại + CSS)

- **PR:** [thuythihoa1970/diff-fox#21](https://github.com/thuythihoa1970/diff-fox/pull/21) (`MERGED`, tác giả `phanngoctuan1990`, 0 review comment bên thứ ba)
- **Issue gốc:** [Issue #20](https://github.com/thuythihoa1970/diff-fox/issues/20) (sửa lỗi chặn `BB-2`/`B15.c` và `BB-3`/`B15.b`)
- **Cặp commit:** `base` [`d7217c4d6aad727b4d72280c4a59782e1733a058`](https://github.com/thuythihoa1970/diff-fox/commit/d7217c4d6aad727b4d72280c4a59782e1733a058) → `HEAD` [`266fa3a877e5d01f95830156229c599e52c0c5d6`](https://github.com/thuythihoa1970/diff-fox/commit/266fa3a877e5d01f95830156229c599e52c0c5d6) (7 tệp)
- **CI (tham khảo độc lập):** 3/3 đạt Node 20/22/24 tại [run 51744856982](https://github.com/thuythihoa1970/diff-fox/actions/runs/51744856982)

### 5.1. Yêu cầu `--task` cố định (`task-pr21.md`)

```text
[REQ-01] Khôi phục tiêu điểm và vị trí cuộn về đúng hàng mở khi đóng inspector bằng Esc hoặc nút Đóng chi tiết (BB-2 / B15.c). [closeInspector]
[REQ-02] Hiển thị trạng thái ngữ cảnh và lý do loại của hàng luồng trong tối đa 2 thao tác mà không tự duyệt hoặc gọi mạng (BB-3 / B15.b). [inspector]
[REQ-03] Che tên, đường dẫn, mã nguồn và nhãn trợ năng (title, aria-label, data-loc, SVG title) cho tệp bị loại ở cả danh sách và đồ thị. [draw]
[REQ-04] Giữ không tràn ngang ở 1348x900 và 375x812, nhãn đọc rõ khi bỏ màu grayscale (B15.a/d). [rowButton]
```

### 5.2. Đối chứng độc lập đã khóa trước

- `GT-21-1` (`web/main.js`): thêm `closeInspector`, đổi nhánh render/DOM & masking ở `inspect`, `rowButton`, `inspector`, `pathView`, `connections`, `fileList`, `search`, `showFile`, `note`, `load`, `refresh`, `click`/`keydown`.
- `GT-21-2` (`web/graph.js`): đổi chữ ký/nhánh `draw`, `drawEdge`, `card` để che nhãn/tooltip SVG.
- `GT-21-3` (`web/flow-state.js`): tệp mới `+1.023/-0` dòng (có 4 commit vá edge-case regex masking `#`, query/hash, multiline/backtick, không khoảng trắng trước dấu nháy).
- `GT-21-4` (`web/style.css`, `dist/index.html`, hành vi DOM/focus/scroll/grayscale runtime): ngoài phân tích tĩnh.
- `GT-21-5`: CI 3/3 xanh, có test hồi quy, 0 review comment bên thứ ba.

### 5.3. Lệnh tái lập ngoại tuyến trên `v0.5.0`

```sh
# Lượt 1: phân tích tĩnh (exit 0)
node bin/difffox.mjs --repo . \
  --base d7217c4d6aad727b4d72280c4a59782e1733a058 \
  --head 266fa3a877e5d01f95830156229c599e52c0c5d6 \
  --direct --pr 21 --title "PR #21 DF-511" \
  --task ./task-pr21.md --out ./report-pr21.json --force

# Lượt 2: kiểm tra phạm vi ngoại tuyến (exit 3 — blocked trước mạng vì 27 > 5)
node bin/difffox.mjs --repo . \
  --base d7217c4d6aad727b4d72280c4a59782e1733a058 \
  --head 266fa3a877e5d01f95830156229c599e52c0c5d6 \
  --direct --pr 21 --title "PR #21 DF-511" \
  --task ./task-pr21.md --preview-ai --format json > ./preview-pr21.json
```

### 5.4. Kết quả thực tế của DiffFox

- **Lượt 1:** `5` tệp phân tích (`3` sản phẩm: `web/flow-state.js`, `web/graph.js`, `web/main.js`; `2` test: `test/release-v05.test.mjs`, `test/ui-context.test.mjs`); `2` tệp ngoài phân tích (`dist/index.html`, `web/style.css`); `0` `diagnostics`; `0` `contracts`; `35` `advice.items` (đều `check`); `0` `impacts`. Cả 4 dòng `REQ-01..04` liên kết đúng 4 hàm mục tiêu và đều giữ `unknown`.
- **Lượt 2 (`--preview-ai`):** `planId: plan:sha256:64f73d426f906d25`, `planStatus: blocked`, `blockedBeforeNetwork: true`, `blockReason: max_requests_exceeded`, `primaryRequests: 27`, `requiredRequests: 27`, `plannedRequests: 0`, `maxRequests: 5`, `totalChars: 479862`, `totalBytes: 488984`, `estimatedInputTokens: 132331`, `manifest.files: 5` (tất cả `blocked`), `snippets: 154` (`not_approved: 154`), `git.skipped: ["dist/index.html", "web/style.css"]`, mã thoát `3`.

### 5.5. Đối chiếu từng `advice.item` (`35/35`)

| # | Luật / Vị trí | Ký hiệu | Nhãn | Lý do đối chiếu diff tĩnh |
| --- | --- | --- | --- | --- |
| 1 | `frequency` · `web/graph.js:109` | `card` | `FP` | Đếm số lần gọi `esc` 3→4 (nhiễu tiện ích escape HTML). |
| 2 | `guard` · `web/graph.js:101` | `card` | `TP` | Thêm `!(masked)` trước `basename` để che tên tệp bị loại trên SVG card. |
| 3 | `guard` · `web/main.js:246` | `rowButton` | `TP` | Đổi điều kiện gọi `byId` sang `r.ids.length` khi bổ sung `last` và nhãn trạng thái luồng. |
| 4 | `frequency` · `web/main.js:253` | `rowButton` | `FP` | `esc` 5→7 (nhiễu escape HTML). |
| 5 | `frequency` · `web/main.js:291` | `fileList` | `FP` | `esc` 1→2 (nhiễu escape HTML). |
| 6 | `guard` · `web/main.js:292` | `fileList` | `TP` | Thêm `!(excluded)` trước `colorCount` để ẩn thống kê dòng tệp bị loại. |
| 7 | `removed` · `web/main.js:254` (trước PR) | `extraChecks.item` | `FP` | Bọc `locationOf(n)` qua `safeLocation(n, idx)`; không mất hàm tra vị trí. |
| 8 | `guard` · `web/main.js:339` | `notes` | `TP` | Thêm `!(excluded)` trước `ib` (ẩn nút sửa ghi chú phạm vi bị loại). |
| 9 | `guard` · `web/main.js:339` | `notes` | `TP` | Thêm `!(excluded)` trước `at`. |
| 10 | `guard` · `web/main.js:466` | `connections` | `FP` | Đưa `esc` (`h(...)`) ra ngoài biểu thức `s.guard ? ...` (điều kiện `s.guard` vẫn giữ nguyên). |
| 11 | `frequency` · `web/main.js:450` | `connections` | `FP` | `byId` 1→2 (chỉ thêm biến cục bộ `fromNode` cho `maskLine`). |
| 12 | `guard` · `web/main.js:508` | `inspector` | `TP` | Thêm `!(nodeExcluded)` trước `ib` (ẩn nút ghi chú khi nút bị loại). |
| 13 | `frequency` · `web/main.js:492` | `inspector` | `FP` | `esc` 11→13 (nhiễu escape HTML). |
| 14 | `removed` · `web/main.js:422` (trước PR) | `inspector` | `FP` | Bọc `locationOf(n)` qua `safeLocation(n, idx)`. |
| 15 | `removed` · `web/main.js:657` (trước PR) | `search.update` | `FP` | Bọc `locationOf(n)` qua `safeLocation(n, idx)`. |
| 16 | `guard` · `web/main.js:768` | `showFile` | `TP` | Thêm `!(excluded)` trước `sourceLines`. |
| 17 | `guard` · `web/main.js:776` | `showFile` | `TP` | Thêm `!(excluded)` trước `colorCount`. |
| 18 | `guard` · `web/main.js:777` | `showFile` | `TP` | Thêm `!(excluded)` trước `citationHeader`. |
| 19 | `guard` · `web/main.js:782` | `showFile` | `TP` | Thêm `!(excluded)` trước `btn`. |
| 20 | `guard` · `web/main.js:782` | `showFile` | `TP` | Thêm `!(excluded)` trước `at`. |
| 21 | `frequency` · `web/main.js:794` | `note` | `FP` | `esc` 2→4 (nhiễu escape HTML). |
| 22 | `guard` · `web/main.js:799` | `note` | `TP` | Thêm `!(excluded)` trước `btn`. |
| 23 | `guard` · `web/main.js:801` | `note` | `TP` | Thêm `!excluded` trước `$`. |
| 24 | `frequency` · `web/main.js:914` | `inspect` | `FP` | `$` 2→4 (nhiễu tiện ích chọn DOM). |
| 25 | `frequency` · `web/main.js:1034` | `<module>` | `FP` | `refresh` 8→6 do gom vào `closeInspector()`. |
| 26 | `guard` · `web/graph.js:72` | `drawEdge` | `TP` | Thêm nhánh `isEdgeMasked` che tooltip liên kết SVG. |
| 27 | `guard` · `web/main.js:1357` | `<module>` | `TP` | Thêm `flowIndex().isLocationExcluded(noteDraft?.location)` chặn lưu ghi chú phạm vi bị loại. |
| 28 | `guard` · `web/main.js:203` | `refresh` | `TP` | Thêm kiểm tra `rows[panel.row]` tránh truy cập vượt biên sau khi dựng lại danh sách. |
| 29 | `guard` · `web/main.js:234` | `side` | `TP` | Thêm nhánh `!r || flowIndex().isRowExcluded(r)`. |
| 30 | `guard` · `web/main.js:403` | `citationHeader` | `TP` | Thêm nhánh `masked` che tiêu đề trích dẫn. |
| 31 | `guard` · `web/main.js:413` | `diff` | `TP` | Thêm nhánh `idx.isNodeExcluded(n)`. |
| 32 | `guard` · `web/main.js:421` | `logic` | `TP` | Thêm nhánh `idx.isNodeExcluded(n)`. |
| 33 | `guard` · `web/main.js:709` | `help` | `TP` | Thêm nhánh `idx.isPathExcluded(p)`. |
| 34 | `guard` · `web/main.js:743` | `search.update` | `TP` | Thêm nhánh `idx.isNodeExcluded(n)`. |
| 35 | `guard` · `web/main.js:913` | `inspect` | `TP` | Thêm `wasClosed` lưu neo focus/scroll khi mở inspector từ danh sách (`BB-2`). |

- **Điểm bỏ sót tĩnh (`FN = 2/4` — phân nhóm hậu nghiệm, ánh xạ về `GT-21-*` gốc, không phải mẫu số khóa trước; tách riêng khỏi `GT-21-4` `skipped` `dist/index.html`, `web/style.css`):**
  - **Không có `advice.item` trực tiếp (`2` đơn vị `FN`):**
    1. **`web/flow-state.js` (+1.023 dòng thêm mới, ánh xạ `GT-21-3`):** **0 tín hiệu** dù đây là phần phức tạp và rủi ro nhất của PR #21 (có 4 commit sửa lỗi regex che import/query/`#`/multiline). Nguyên nhân: bộ luật `src/advice.mjs` hiện chỉ so sánh `old` vs `current` trên nút `modified`/`removed`, nên tệp/hàm thêm mới không sinh cảnh báo.
    2. **`web/main.js::closeInspector` (hàm mới, ánh xạ `GT-21-1`):** **0 tín hiệu** trực tiếp (chỉ có `[25]` gián tiếp `refresh` 8→6).
  - *Lưu ý độ mịn:* Cả tệp mới `web/flow-state.js` tính `1` đơn vị còn riêng hàm `closeInspector` cũng tính `1` đơn vị — chênh lệch độ mịn này là lý do không dùng `2/4` làm mẫu số khóa trước hay để tính `Recall`.
  - **Đã có tín hiệu trực tiếp (`2` đơn vị):** các hàm sửa đổi trong `web/main.js` (ánh xạ `GT-21-1`: `inspect`, `rowButton`, `inspector`, `side`, `refresh`, `showFile`, `note`, `notes`, `fileList`, `help`, `diff`, `logic`, `citationHeader`, `search.update`) và các hàm sửa đổi trong `web/graph.js` (ánh xạ `GT-21-2`: `card`, `drawEdge`).
  - *Lưu ý:* `Recall` phát hiện lỗi ẩn vẫn là `N/A`.
- **Ngoài phạm vi phân tích tĩnh:** `web/style.css`, `dist/index.html` (`skipped`), hành vi focus/scroll/responsive `375px`/grayscale thực tế trên trình duyệt.
- **Đối chiếu `impacts` (`0`):** `web/main.js` là điểm vào trình duyệt (không tệp nào khác import); `web/graph.js::draw` chỉ được gọi bởi `web/main.js` vốn đã sửa trong cùng PR. Mẫu số `0` → `Precision`/`Recall` ghi `N/A`.
- **Tổng hợp số đếm Ca 2:** `advice.items`: `TP = 23`, `FP = 12`, `Unverified = 0`, mẫu số = `35` → `Precision = 23/35 (65,7%)`; `FN` (phân nhóm hậu nghiệm) = `2/4`; `Recall` lỗi ẩn = `N/A`.

---

## 6. Ca 3 — PR #25 (`DF-513`: Planner + CLI + Web + docs xuyên tầng)

- **PR:** [thuythihoa1970/diff-fox#25](https://github.com/thuythihoa1970/diff-fox/pull/25) (`MERGED`, tác giả `phanngoctuan1990`, 0 review comment bên thứ ba)
- **Issue gốc:** [Issue #24](https://github.com/thuythihoa1970/diff-fox/issues/24) (`B08.a`/`B08.b`)
- **Cặp commit:** `base` [`9782321cfed7849102a66ea6ed9b44556e809be0`](https://github.com/thuythihoa1970/diff-fox/commit/9782321cfed7849102a66ea6ed9b44556e809be0) → `HEAD` [`9a99d9aa7d3d2c29044e2954afa53e3502aa6126`](https://github.com/thuythihoa1970/diff-fox/commit/9a99d9aa7d3d2c29044e2954afa53e3502aa6126) (13 tệp)
- **CI (tham khảo độc lập):** 3/3 đạt Node 20/22/24 tại [run 51758236740](https://github.com/thuythihoa1970/diff-fox/actions/runs/51758236740)

### 6.1. Yêu cầu `--task` cố định (`task-pr25.md`)

```text
[REQ-01] Chặn cứng khi thay đổi chính vượt maxRequests và in hướng dẫn thu hẹp bằng cờ CLI hợp lệ không lộ đường dẫn bị loại (B08.a). [formatPreviewText]
[REQ-02] Khi thay đổi chính vừa ngân sách nhưng ngữ cảnh phụ vượt maxRequests, giữ 100% thay đổi chính và lược tiền tố dài nhất ngữ cảnh phụ theo ưu tiên ổn định (B08.b). [planReview]
[REQ-03] Đo lại chính xác plannedRequests, chars, bytes, tokenEstimate trên packets thực tế và giữ nguyên mục omitted Pha 1. [planReview]
[REQ-04] Hiển thị rõ phần bị chặn B08.a và phần bị lược B08.b trên UI mà không tự gửi. [renderPlanSummaryHtml]
```

### 6.2. Đối chứng độc lập đã khóa trước

- `GT-25-1` (`src/plan.mjs`): tách đóng gói chính vs toàn phần trong `planReview`, nhị phân lược B08.b, thêm `limits.primaryRequests`, ảnh hưởng tới các caller chưa sửa (`src/run-core.mjs`, `web/flow-state.js`, `bin/difffox.mjs`, ...).
- `GT-25-2` (`src/cli.mjs`): thêm `formatCliFlagArg`, cập nhật nhánh B08.a/B08.b trong `formatPreviewText` và `runCli`.
- `GT-25-3` (`web/ai.js`, `web/ai-state.js`, `src/session.mjs`): cập nhật `renderPlanSummaryHtml`, `BLOCK_REASON_LABELS`, thêm mã `'max_requests_exceeded'` trong `KNOWN_INTERNAL_ERROR_CODES`.
- `GT-25-4` (`docs/context-v1.md`, `dist/index.html`): ngoài phân tích tĩnh (`skipped`).
- `GT-25-5`: CI 3/3 xanh, 6 tệp test hồi quy, 0 review comment bên thứ ba.

### 6.3. Lệnh tái lập ngoại tuyến trên `v0.5.0`

```sh
# Lượt 1: phân tích tĩnh (exit 0)
node bin/difffox.mjs --repo . \
  --base 9782321cfed7849102a66ea6ed9b44556e809be0 \
  --head 9a99d9aa7d3d2c29044e2954afa53e3502aa6126 \
  --direct --pr 25 --title "PR #25 DF-513" \
  --task ./task-pr25.md --out ./report-pr25.json --force

# Lượt 2: kiểm tra phạm vi ngoại tuyến (exit 3 — blocked trước mạng vì 102 > 5)
node bin/difffox.mjs --repo . \
  --base 9782321cfed7849102a66ea6ed9b44556e809be0 \
  --head 9a99d9aa7d3d2c29044e2954afa53e3502aa6126 \
  --direct --pr 25 --title "PR #25 DF-513" \
  --task ./task-pr25.md --preview-ai --format json > ./preview-pr25.json
```

### 6.4. Kết quả thực tế của DiffFox

- **Lượt 1:** `11` tệp phân tích (`5` sản phẩm: `src/cli.mjs`, `src/plan.mjs`, `src/session.mjs`, `web/ai-state.js`, `web/ai.js`; `6` test: `test/cli.test.mjs`, `test/context-baseline.test.mjs`, `test/plan.test.mjs`, `test/release-v05.test.mjs`, `test/session.test.mjs`, `test/ui-context.test.mjs`); `2` tệp ngoài phân tích (`dist/index.html`, `docs/context-v1.md`); `0` `diagnostics`; `0` `contracts`; `12` `advice.items` (đều `check`); `14` `impacts` (`4` sản phẩm, `10` test). Cả 4 dòng `REQ-01..04` liên kết đúng 3 hàm mục tiêu và đều giữ `unknown`.
- **Lượt 2 (`--preview-ai`):** `planId: plan:sha256:85a0bb2184a1ba56`, `planStatus: blocked`, `blockedBeforeNetwork: true`, `blockReason: max_requests_exceeded`, `primaryRequests: 102`, `requiredRequests: 102`, `plannedRequests: 0`, `maxRequests: 5`, `totalChars: 1889929`, `totalBytes: 1913904`, `estimatedInputTokens: 519186`, `manifest.files: 11` (tất cả `blocked`), `snippets: 452` (`not_approved: 258`, `missing_source: 194`), `git.skipped: ["dist/index.html", "docs/context-v1.md"]`, mã thoát `3`.

### 6.5. Đối chiếu từng `advice.item` (`12/12`)

> **Phân tích riêng 7 cảnh báo `guard` trong `src/plan.mjs` (mục `1, 2, 4, 5, 6, 7, 8`) & lịch sử chấm lại sau review:** Tất cả cùng bắt nguồn từ điều kiện bao ngoài `if (!blockedBeforeNetwork && builtPackets.length > 1)` → `if (!blockedBeforeNetwork && finalPackets.length > 1)` ([`src/plan.mjs#L1906`](https://github.com/thuythihoa1970/diff-fox/blob/9a99d9aa7d3d2c29044e2954afa53e3502aa6126/src/plan.mjs#L1906)), với `finalPackets = blockedBeforeNetwork ? [] : activePackResult.packets`:
> - **Khi đủ ngân sách (`requiredRequests <= maxRequests`):** `activePackResult === fullPackResult`, nên `finalPackets` **tương đương** `builtPackets` trước PR #25.
> - **Khi phải lược ngữ cảnh phụ (`B08.b`: `primaryRequests <= maxRequests < requiredRequests`):** trước PR #25, `blockedBeforeNetwork === true` nên toàn bộ khối này **không chạy**; sau PR #25, `blockedBeforeNetwork === false` và `finalPackets` là tập gói **đã đóng gói lại sau khi lược `trimmedContextUnits`**, có thể khác số gói (ví dụ giảm về `1` gói thì không dựng `crossPacketDependencies`) và khác nội dung so với phương án đầy đủ. Tại HEAD PR #25, [`test/plan.test.mjs#L919-L937`](https://github.com/thuythihoa1970/diff-fox/blob/9a99d9aa7d3d2c29044e2954afa53e3502aa6126/test/plan.test.mjs#L919-L937) xác nhận đoạn `c6.ts` phía `current` bị đánh dấu `blocked` (`reason: 'budget_exceeded'`, `packetParts: []`), ngân sách/số gói được đo lại khớp `finalPackets` (`5` gói), và **không có cạnh xuất phát (`fromNodeId`) từ `c6.ts::*`** trong `manifest.crossPacketDependencies` (*phạm vi hạn chế: test này không kiểm tra mọi cạnh đi tới `toNodeId` của `c6.ts`*).
> - **Lịch sử chấm lại sau review:** Bản đầu [`5c8d3c1f`](https://github.com/thuythihoa1970/diff-fox/commit/5c8d3c1fd3a261c0fab6ca6f46a8e76c11b8f5f7) chấm **`4 TP / 8 FP` (`4/12 = 33,3%`)** do gộp cả 7 `guard` tại `src/plan.mjs:1906` thành `FP` ("đổi tên biến"). Sau vòng review, đã đối chiếu lại 2 trường hợp (đủ ngân sách vs lược `B08.b`) và chấm lại tại [`86a7a991`](https://github.com/thuythihoa1970/diff-fox/commit/86a7a9910aa6709626507feaace8939f55d39e98) theo tác động tại từng vị trí gọi: **5 mục lập chỉ mục gói/cạnh (`4, 5, 6, 7, 8`) → `TP`** (có hiệu ứng fan-out từ nhánh cha `src/plan.mjs:1906`), và **2 mục gọi hàm chuẩn hóa chuỗi thuần (`1, 2`, `normalizePath`) → `FP`** → **`9 TP / 3 FP` (`9/12 = 75,0%`)**.

| # | Luật / Vị trí | Ký hiệu | Nhãn | Lý do đối chiếu diff tĩnh |
| --- | --- | --- | --- | --- |
| 1 | `guard` · `src/plan.mjs:1948` | `planReview` | `FP` | `normalizePath(f.path)` là hàm chuẩn hóa chuỗi thuần túy; bị gắn cờ lặp do fan-out từ nhánh cha `src/plan.mjs:1906` (`builtPackets → finalPackets`). |
| 2 | `guard` · `src/plan.mjs:1998` | `planReview` | `FP` | Tương tự mục `[1]`: `normalizePath(toNode.path)` thuần túy, fan-out từ cùng nhánh cha `src/plan.mjs:1906`. |
| 3 | `frequency` · `src/plan.mjs:1784` | `planReview` | `TP` | `packItemsIntoPackets` 1→3 vị trí — thay đổi cốt lõi của B08.b (tách đóng gói đầy đủ, đóng gói chính, và vòng tìm kiếm nhị phân lược ngữ cảnh phụ). |
| 4 | `guard` · `src/plan.mjs:1937` | `planReview` | `TP` | Lập chỉ mục `contextNodeParts` qua `addToMapSet` trên `finalPackets` (đủ ngân sách: tương đương; nhánh B08.b: chỉ chạy sau PR trên tập gói đã lược). |
| 5 | `guard` · `src/plan.mjs:1939` | `planReview` | `TP` | Lập chỉ mục `contextLineParts` qua `addToMapSet` trên `finalPackets` (tương tự `[4]`, quyết định `siteFromParts` cho `edge_across_packets`). |
| 6 | `guard` · `src/plan.mjs:1951` | `planReview` | `TP` | Lập chỉ mục `fileSideParts` qua `addToMapSet` trên `finalPackets` (thay đổi thật ở nhánh B08.b khi số gói/nội dung gói sau lược khác phương án đầy đủ). |
| 7 | `guard` · `src/plan.mjs:1953` | `planReview` | `TP` | Lập chỉ mục `fileLineParts` qua `addToMapSet` trên `finalPackets` (tương tự `[6]`, dùng cho `targetPartsFor`). |
| 8 | `guard` · `src/plan.mjs:2009` | `planReview` | `TP` | Gọi `targetPartsFor(bucket.toNodeId, bucket.side)` trên `keptContextUnits` và `finalPackets` — quyết định tạo/bỏ `edge_across_packets` sau khi lược B08.b. |
| 9 | `frequency` · `web/ai.js:316` | `renderPlanSummaryHtml` | `FP` | `esc` 6→11 (nhiễu escape HTML, áp dụng nhất quán như Ca 2). |
| 10 | `guard` · `src/cli.mjs:568` | `formatPreviewText` | `TP` | Bổ sung hiển thị `item.span` và khối hướng dẫn B08.a/B08.b trên preview CLI. |
| 11 | `guard` · `src/cli.mjs:1077` | `runCli` | `TP` | Thêm nhánh `ai.blockReason === 'max_requests_exceeded' && ai.limits` in gợi ý thu hẹp trên `stderr`. |
| 12 | `guard` · `web/ai.js:306` | `renderPlanSummaryHtml` | `TP` | Thêm nhánh hiển thị `primaryRequests` và banner B08.a/B08.b. |

- **Điểm bỏ sót tĩnh (`FN = 3/6` — phân nhóm hậu nghiệm, ánh xạ về `GT-25-*` gốc, không phải mẫu số khóa trước; tách riêng khỏi `GT-25-4` `skipped` `dist/index.html`, `docs/context-v1.md`):**
  - **Không có `advice.item` trực tiếp (`3` đơn vị `FN`):** (1) hàm mới `src/cli.mjs::formatCliFlagArg` (POSIX shell-quoting — trọng tâm commit vá cuối `9a99d9aa`, ánh xạ `GT-25-2`), (2) `web/ai-state.js::BLOCK_REASON_LABELS` (cập nhật chuỗi hằng, ánh xạ `GT-25-3`), (3) `src/session.mjs::KNOWN_INTERNAL_ERROR_CODES` (+1 dòng `'max_requests_exceeded'`, ánh xạ `GT-25-3`; vẫn được bắt ở `impacts` bên dưới).
  - **Đã có tín hiệu trực tiếp (`3` đơn vị):** `src/plan.mjs::planReview` (`→ GT-25-1`), `src/cli.mjs` (`formatPreviewText`/`runCli`, `→ GT-25-2`), `web/ai.js::renderPlanSummaryHtml` (`→ GT-25-3`).
  - *Lưu ý:* `Recall` phát hiện lỗi ẩn vẫn là `N/A`.
- **Đối chiếu `impacts` (`14/14` `TP` — liệt kê đầy đủ từng đường gọi, tách rõ nút gốc chưa sửa vs tệp gốc):**

| # | Loại | Nút gốc (`node.state = same`) | Trạng thái tệp gốc | Nút đích (`modified`) | Đường gọi & dòng (`base` → `HEAD`) | Nhãn |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Sản phẩm | `bin/difffox.mjs::<module>` | Tệp chưa sửa | `src/cli.mjs::runCli` | `bin/difffox.mjs::<module> → src/cli.mjs::runCli` (`L10` → `L10`) | `TP` |
| 2 | Sản phẩm | `web/main.js::<module>` | Tệp chưa sửa | `src/plan.mjs::planReview` | `web/main.js::<module> → flowIndex` (`L1357`) `→ web/flow-state.js::buildFlowContextIndex` (`L45`) `→ src/plan.mjs::planReview` (`L505`) | `TP` |
| 3 | Sản phẩm | `scripts/demo-v05.mjs::<module>` | Tệp chưa sửa | `src/plan.mjs::planReview` | `scripts/demo-v05.mjs::<module> → main` (`L712`) `→ src/session.mjs::importSession` (`L604,L610,L688,L700,L703`) `→ verifyPlannedAiForModel` (`L2992`→`L2993`) `→ src/plan.mjs::planReview` (`L2807`→`L2808`) | `TP` |
| 4 | Sản phẩm | `scripts/demo.mjs::<module>` | Tệp chưa sửa | `src/session.mjs::KNOWN_INTERNAL_ERROR_CODES` | `scripts/demo.mjs::<module> → reread` (`L79,L80`) `→ json` (`L77`) `→ src/session.mjs::portable` (`L76`) `→ sanitizeAiForExport` (`L1624`→`L1625`) `→ sanitizeSafeErrorCode` (`L1003`→`L1004`) `→ isAllowedSafeErrorCode` (`L159,L162`→`L160,L163`) `→ KNOWN_INTERNAL_ERROR_CODES` (`L110`→`L111`) *(ảnh hưởng bắc cầu 8 bước từ 1 dòng thêm vào `Set`)* | `TP` |
| 5 | Kiểm thử | `test/run.test.mjs::makeMultiPacketFixture` | Tệp chưa sửa | `src/plan.mjs::planReview` | `makeMultiPacketFixture → src/plan.mjs::planReview` (`L78,L85` → `L78,L85`) | `TP` |
| 6 | Kiểm thử | `test/run.test.mjs::<module>` | Tệp chưa sửa | `src/plan.mjs::planReview` | `test/run.test.mjs::<module> → src/plan.mjs::planReview` (`13` vị trí `L211,L238,L320,L416,L525,L593,L801,L968,L1119,L1454,L1576,L1584,L1865`, khớp `base`/`HEAD`) | `TP` |
| 7 | Kiểm thử | `test/plan.test.mjs::runPriv` | **Tệp có sửa nút khác** | `src/plan.mjs::planReview` | `runPriv → src/plan.mjs::planReview` (`base L1670` → `HEAD L1990`) | `TP` |
| 8 | Kiểm thử | `test/session.test.mjs::makeTightTwoPacketLimits` | **Tệp có sửa nút khác** | `src/plan.mjs::planReview` | `makeTightTwoPacketLimits → src/plan.mjs::planReview` (`L126` → `L126`) | `TP` |
| 9 | Kiểm thử | `test/ui-context.test.mjs::makeTwoPacketReport` | **Tệp có sửa nút khác** | `src/plan.mjs::planReview` | `makeTwoPacketReport → src/plan.mjs::planReview` (`L117` → `L117`) | `TP` |
| 10 | Kiểm thử | `test/cli.test.mjs::assertBlockedSendAndRetry` | **Tệp có sửa nút khác** | `src/cli.mjs::runCli` | `assertBlockedSendAndRetry → src/cli.mjs::runCli` (`base L1632` → `HEAD L1638`) | `TP` |
| 11 | Kiểm thử | `test/cli.test.mjs::run` | **Tệp có sửa nút khác** | `src/cli.mjs::runCli` | `run → src/cli.mjs::runCli` (`base L2265` → `HEAD L2271`) | `TP` |
| 12 | Kiểm thử | `test/cli.test.mjs::preview` | **Tệp có sửa nút khác** | `src/cli.mjs::runCli` | `preview → test/cli.test.mjs::run` (`L2276`→`L2282`) `→ src/cli.mjs::runCli` (`L2265`→`L2271`) | `TP` |
| 13 | Kiểm thử | `test/release-v05.test.mjs::runBlocked` | **Tệp có sửa nút khác** | `src/cli.mjs::runCli` | `runBlocked → src/cli.mjs::runCli` (`base L571` → `HEAD L616`) | `TP` |
| 14 | Kiểm thử | `test/release-v05.test.mjs::previewTarget` | **Tệp có sửa nút khác** | `src/cli.mjs::runCli` | `previewTarget → src/cli.mjs::runCli` (`base L748` → `HEAD L793`) | `TP` |

- **Tổng hợp số đếm Ca 3:** `advice.items`: `TP = 9`, `FP = 3`, `Unverified = 0`, mẫu số = `12` → `Precision = 9/12 (75,0%)` *(chấm lại sau review từ `4/12` ở `5c8d3c1f`, lưu ý hiệu ứng fan-out: `5/9` `TP` cùng bắt nguồn từ nhánh cha `src/plan.mjs:1906`)*; `FN` (phân nhóm hậu nghiệm) = `3/6`; `Recall` lỗi ẩn = `N/A`. `impacts`: `4/4` sản phẩm (`4` tệp chưa sửa) + `10/10` test (`2` tệp chưa sửa + `8` tệp có sửa nút khác) (`Recall = N/A`).

---

## 7. Giới hạn & điều rút ra (tránh suy rộng)

1. **Thiên lệch mẫu nhỏ (`n = 3`) & dogfooding:** Cả 3 ca đều là PR nội bộ của chính DiffFox (0 review comment bên thứ ba, đều đã qua CI xanh và test hồi quy). Kết quả chỉ mô tả hành vi thực tế của `v0.5.0` trên 3 PR này.
2. **Điểm mạnh quan sát được:**
   - Phát hiện đúng các nhánh kiểm tra riêng tư/an toàn mới (`!(excluded)`, `!(masked)`, `!(useSafeErrorPolicy)`, `isPlainObject(clean.contextMeta)`), thay đổi đảo logic lọc (`item?.kind !== 'excluded'`), và tách đóng gói `packItemsIntoPackets` 1→3.
   - Bản đồ đường gọi `impacts` truy đúng các luồng chưa sửa xuyên mô-đun (`web/main.js`, `bin/difffox.mjs`, `scripts/demo*.mjs`, `test/*.mjs`) mà không cần chạy mã PR.
   - Chế độ `--preview-ai` chặn trước mạng chính xác (exit `3`) khi kích thước PR thực tế vượt `maxRequests: 5`.
3. **Điểm yếu & nhiễu quan sát được:**
   - **Tệp/hàm thêm mới thiếu cảnh báo:** Không có `advice.item` nào soi trực tiếp vào logic của tệp mới (`web/flow-state.js` 1.023 dòng) hay hàm mới (`closeInspector`, `formatCliFlagArg`, `sanitizeContextMeta`).
   - **Nhiễu từ luật `frequency`/`guard` khi tái cấu trúc & hiệu ứng fan-out:** Tách hàm (`sanitizeModelCore`), thêm/dịch lệnh escape HTML (`esc`), và nhân bản cảnh báo từ cùng nhánh cha (`normalizePath` ở `src/plan.mjs:1906`) tạo ra `16/31` (Ca 1), `12/35` (Ca 2), và `3/12` (Ca 3) tín hiệu `FP`. Riêng Ca 3 có thêm `5/9` `TP` cùng phát sinh từ nhánh cha `src/plan.mjs:1906` nên cần đọc theo nhóm nhánh khi review PR lớn.
   - **Số dòng chưa chính xác khi báo "đã bỏ nhánh":** Ở Ca 1 (`[30]`), `scripts/demo-v05.mjs::main` trỏ dòng `228` (khai báo hàm) thay vì vùng bị sửa (`638`).
   - **Giới hạn phân tích tĩnh:** `src/analyze.mjs` chạy TypeScript AST với `noLib: true`, bỏ qua tệp `.html`/`.css`/`.md` (`skipped`), không đo được hành vi DOM/focus/scroll/grayscale runtime hay chất lượng suy luận của AI.
4. **Hành động không thực hiện trong phạm vi DF-516:** Không sửa mã sản phẩm `src/` hay `web/`, không chạy mã của 3 PR, không gọi API AI thật, không suy rộng sang tỷ lệ tổng quát của dự án.
