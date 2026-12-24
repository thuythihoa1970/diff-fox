# DiffFox v0.5 · Báo cáo nghiệm thu độc lập (DF-508), demo và đề xuất phát hành

> **Kết luận đề xuất: ĐỀ XUẤT HOÃN PHÁT HÀNH v0.5.** Quyết định cuối cùng thuộc về anh Tuấn.
> Báo cáo này ghi nhận trung thực **4 lỗi chặn (`BB-1`..`BB-4`)**, các sai lệch giữa nguyên văn bảng nghiệm thu với hành vi tích hợp (`B08`, `B05.a`), và 3 sai lệch câu chữ tài liệu. Không sửa mã sản phẩm (`src/`, `web/`, `bin/`), không đổi `package.json` (vẫn là `0.4.0`), không đổi dependency, không gọi API AI thật.

## 1. Thông tin định danh & Tách biệt SHA

- **Issue theo dõi**: [thuythihoa1970/diff-fox#14](https://github.com/thuythihoa1970/diff-fox/issues/14) (bảng dự thảo v1 trong mô tả Issue đã đánh dấu hết hiệu lực; chuẩn nghiệm thu duy nhất là [PLAN v2](https://github.com/thuythihoa1970/diff-fox/issues/14#issuecomment-7846817611)).
- **SHA bản tích hợp được nghiệm thu (Tested SHA)**: [`3387419af74a0c8aeff76f838a0f1145b8d86d55`](https://github.com/thuythihoa1970/diff-fox/commit/3387419af74a0c8aeff76f838a0f1145b8d86d55) (CI `main` xanh tại [run 50335076179](https://github.com/thuythihoa1970/diff-fox/actions/runs/50335076179) cho Node 20/22/24).
- **Mốc đối chiếu v0.4.0**: [`76bf6ffd72b1837688e8158a5715356f2b088598`](https://github.com/thuythihoa1970/diff-fox/commit/76bf6ffd72b1837688e8158a5715356f2b088598) (56 test gốc).
- **Tách biệt SHA báo cáo**: Nhánh `feature/df-508-v05-acceptance` chỉ bổ sung đúng 3 tệp (`docs/RELEASE-0.5.vi.md`, `scripts/demo-v05.mjs`, `test/release-v05.test.mjs`). Không có thay đổi nào ở `src/`, `web/`, `bin/`, `dist/*`, `package.json`, `package-lock.json`, `scripts/demo.mjs`, `fixtures/baseline-*.json` hoặc 14 tệp test gốc.
- **Môi trường kiểm chứng cục bộ**: macOS 15.8.3 arm64, Node `v22.9.0`, `npm 10.8.3`, Google Chrome headless qua CDP (1348×900, 375×812, grayscale, DevTools Network). Node `20/22/24` trên Linux được kiểm chứng qua GitHub Actions CI.

## 2. Bảng gốc B01–B16 đã duyệt (khóa theo SHA `3387419af74a0c8aeff76f838a0f1145b8d86d55`)

Nguồn gốc: bảng do anh Tuấn chốt tại [Issue #14 · PLAN v2](https://github.com/thuythihoa1970/diff-fox/issues/14#issuecomment-7846817611).

| Ca | Điều kiện gốc | Kỳ vọng chuẩn |
| --- | --- | --- |
| B01 | Chạy lại mốc v0.4 và A01–A16 | Tái hiện đúng hai thiếu sót cũ, 56 test gốc hoặc test thay thế có lý do đều đạt. Không duyệt sai. |
| B02 | Cùng diff, hai cách làm tròn ở hàm gọi. Duyệt riêng đoạn gọi, đủ ngân sách | Hai gói có đoạn mã thực khác nhau, trỏ đúng vị trí ở mỗi dự án. |
| B03 | Từ chối đoạn gọi ở cặp B02 | Nội dung bị từ chối vắng mặt trong request. Bảng cục bộ chỉ rõ phần thiếu và cách duyệt lại. |
| B04 | 100 điểm vào, giới hạn 8 điểm | Ghi nhận đủ 100 phát hiện, phân biệt 8 đưa vào kế hoạch và 92 bị loại kèm lý do. Trước khi chạy số đã gửi = 0, không đếm đôi old/current. |
| B05 | 99 luồng giống nhau + 1 nhánh riêng ở cuối, chu trình, đổi đích, trùng tên | Ưu tiên ngoại lệ khi đủ quyền/chỗ, không lặp vô hạn, không xuyên phiên bản hay ghép sai tệp. |
| B06 | Canary cho file bị loại, tên hàm chưa duyệt, ghi chú, khóa mock, quy tắc từ HEAD | 0 canary ngoài quyền trong request/log/prompt thủ công; file bị loại thắng; quy tắc PR không tự nới quyền. |
| B07 | Unicode, dòng rất dài, gói vừa đủ và quá 1 đơn vị | Mọi dòng chính đúng 1 lần mỗi phía hoặc dừng trước mạng kèm lý do, không mất dữ liệu hay nhầm ký tự/byte/token. |
| B08 | Giới hạn 5 lượt, thay đổi chính cần 6 lượt | 0 gọi mạng, hiện số cần và cách thu hẹp; nếu chỉ ngữ cảnh phụ vượt mức thì liệt kê phần đã lược. |
| B09 | Preview, bỏ 1 đoạn rồi đổi HEAD/task/model/quyền | Kế hoạch cũ mất hiệu lực, không gửi đoạn đã bỏ, nội dung gửi khớp preview mới kể cả CLI. |
| B10 | Phần 2/3 lỗi, hủy hoặc retry | Nêu tiến độ thật, giữ nguyên kết quả cũ & lỗi đã xác nhận, không áp dụng lượt dở dang, không tự retry vượt ngân sách. |
| B11 | Trích dòng ở gói khác, sai phía, sai số dòng, đúng vị trí nhưng sai lập luận | Loại trích dẫn sai, nội dung đúng dòng chờ người xác minh, mở được dòng hợp lệ ở tệp tham chiếu chưa sửa. |
| B12 | Mock cả 4 provider, đổi model, nhập thủ công | Chọn đúng model từng provider, không fallback, phản hồi tự nhập ghi đúng nguồn. |
| B13 | Nhập JSON v0.4, dữ liệu cũ, sửa tay, kết quả khác HEAD | Phần thiếu ghi chưa biết, không tự cấp lại quyền gửi/trạng thái đạt, không mất ghi chú/lỗi cũ. |
| B14 | Cùng task/phiên bản/chứng cứ/trạng thái trên CLI, web, HTML, Markdown | Cùng mức khuyến nghị, lý do cốt lõi, phạm vi; tắt AI vẫn review được. |
| B15 | Màn hình rộng & 375px, bàn phím, tệp dài | Đến đoạn mã hoặc lý do loại trong tối đa 2 thao tác từ hàng luồng, đóng chi tiết về đúng vị trí, nhãn đọc được khi bỏ màu. |
| B16 | Checkout sạch, đo lại, build, chạy CI, kiểm tra artifact | Node 20/22/24 có log, ghi riêng bước chưa chạy, không xuất dữ liệu ngoài quyền, reviewer khác tái hiện được demo. |

## 3. Bảng nghiệm thu độc lập 32 ca (`A01–A16` và `B01–B16`)

### 3.1. Nhóm A01–A16 (đối chiếu [DiffFox-v0.4-Backlog.vi.md](https://github.com/thuythihoa1970/diff-fox/blob/3387419af74a0c8aeff76f838a0f1145b8d86d55/docs/DiffFox-v0.4-Backlog.vi.md#L144-L166))

Tất cả **16/16 ca A01–A16 đạt**. Mọi liên kết mã nguồn dưới đây trỏ về Tested SHA `3387419af74a0c8aeff76f838a0f1145b8d86d55`.

| Ca | Điều kiện | Bước tái hiện | Kỳ vọng | Kết quả thực tế | Trạng thái | Bằng chứng theo SHA |
| --- | --- | --- | --- | --- | --- | --- |
| A01 | Task giảm 10%, code `0.80`, không có test, đánh dấu đủ ô | `node --test test/release-v05.test.mjs` | Cần kiểm tra thêm | `status === 'review'`, không duyệt sai | Đạt | `test/decision.test.mjs`, `test/release-v05.test.mjs` |
| A02 | Như A01 nhưng chỉ có lint đạt | `node --test test/release-v05.test.mjs` | Vẫn cần kiểm tra thêm | `status === 'review'` | Đạt | `test/decision.test.mjs`, `test/release-v05.test.mjs` |
| A03 | Đầu vào 100, kỳ vọng 90, đo được 80 trên HEAD | `node --test test/release-v05.test.mjs` | Nên yêu cầu sửa | `status === 'changes'`, hiện chênh lệch | Đạt | `test/behavior.test.mjs`, `test/release-v05.test.mjs` |
| A04 | Giá 100 → 90 đúng yêu cầu, test xác minh | `node --test test/release-v05.test.mjs` | Đủ điều kiện cân nhắc merge | `status === 'ready'` | Đạt | `test/decision.test.mjs`, `npm run demo:review` |
| A05 | Gia hạn 21.59 → 21.5892, yêu cầu giữ 21.59 | `npm run demo:review` & `release-v05` | Nên yêu cầu sửa, giữ số lẻ | `status === 'changes'`, giữ `21.5892` | Đạt | `web/sample.json`, `npm run demo:review` |
| A06 | Gỡ kết quả thực thi khỏi A05 | `npm run demo:review` & `release-v05` | Cần kiểm tra thêm, không bịa số đo | `status === 'review'` | Đạt | `test/session.test.mjs`, `npm run demo:review` |
| A07 | Test bắt buộc lỗi ở cả base và head | `node --test test/release-v05.test.mjs` | Chặn, ghi nhận lỗi có sẵn | `status === 'changes'` | Đạt | `test/behavior.test.mjs`, `test/release-v05.test.mjs` |
| A08 | Tệp bằng chứng đúng tên nhưng sai `headSha` | `node --test test/release-v05.test.mjs` | Từ chối, giữ dữ liệu cũ | `validateEvidence` ném lỗi, `review.evidence` giữ nguyên | Đạt | `test/evidence.test.mjs`, `test/release-v05.test.mjs` |
| A09 | Đúng SHA nhưng chưa xác minh nguồn/test chờ | `node --test test/release-v05.test.mjs` | Cần kiểm tra thêm | `status === 'review'` | Đạt | `test/decision.test.mjs`, `test/release-v05.test.mjs` |
| A10 | AI trích đúng mã, sai phép tính | `npm run demo:review` & `release-v05` | `reasoning: unverified`, không xanh | `aiItem.reasoning === 'unverified'`, `status !== 'ready'` | Đạt | `test/decision.test.mjs`, `test/release-v05.test.mjs` |
| A11 | AI lần sau bỏ qua lỗi reviewer đã xác nhận | `replaceAI` trong `release-v05` | Giữ lỗi chặn | `status === 'changes'` sau `replaceAI` | Đạt | `test/decision.test.mjs`, `test/release-v05.test.mjs` |
| A12 | Đổi task sau khi đã xác nhận | `node --test test/release-v05.test.mjs` | Mở lại tiêu chí, mất xác nhận | `status !== 'ready'` | Đạt | `test/decision.test.mjs`, `test/release-v05.test.mjs` |
| A13 | Nhập báo cáo v0.3/cũ chỉ có HEAD | `importSession` trong `release-v05` | Không dựng kết quả base | `mode === 'readOnlyHistory'`, `status === 'review'` | Đạt | `test/session.test.mjs`, `test/release-v05.test.mjs` |
| A14 | Tắt AI + biên bản tái hiện đầy đủ | `node --test test/release-v05.test.mjs` | Có thể cân nhắc merge | `review.ai = null`, `status === 'ready'` | Đạt | `test/decision.test.mjs`, `test/release-v05.test.mjs` |
| A15 | Cùng dữ liệu/trạng thái trên CLI, web, HTML, Markdown | Chrome CDP + `assess()`/`markdown()` | Cùng khuyến nghị, lý do | Khớp byte giữa CLI, `127.0.0.1` & `release/DiffFox.html` | Đạt | `test/session.test.mjs`, Chrome CDP (mục 5) |
| A16 | Khác môi trường giữa base và head | `node --test test/release-v05.test.mjs` | Đánh dấu không so sánh được | `status === 'review'` | Đạt | `test/behavior.test.mjs`, `test/release-v05.test.mjs` |

### 3.2. Nhóm B01–B16 (tách riêng từng điều kiện con)

Tổng hợp: **12 ca Đạt** (`B01–B04`, `B06`, `B07`, `B10–B14`; riêng `B05` đạt có điều kiện/giới hạn ở `B05.a` và `B06` dẫn chéo `BB-4` ở tệp `--out` thuộc `B16.c`), **4 ca Chưa đạt** (`B08`, `B09`, `B15`, `B16`) và ghi chú giới hạn **`B05.a`**.

| Ca | Tiểu mục | Điều kiện | Bước tái hiện | Kỳ vọng | Kết quả thực tế | Trạng thái | Bằng chứng theo SHA |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **B01** | B01.a | Mốc v0.4 (`baseline --compare-040`) | `node scripts/baseline.mjs --compare-040` | Tái hiện đúng 2 thiếu sót cũ | `match: true`, `differences: []`, `indistinguishable: true`, `100 → 8` (`92` bỏ sót) | Đạt | `fixtures/baseline-040.json`, `scripts/baseline.mjs` |
| B01 | B01.b | Đủ 56 test gốc `76bf6ff` | `git archive 76bf6ff` + `node --test` & diff `test/` | 56/56 đạt hoặc thay thế có lý do | 56/56 đạt ở `76bf6ff`; 6 tệp 0 diff, `git.test.mjs` thêm kiểm `--confirm-plan`, `session.test.mjs` giữ nguyên 4 test gốc + thêm 9 test | Đạt | Commit `76bf6ff` vs `3387419` |
| B01 | B01.c | Chạy lại A01–A16 | `node --test test/release-v05.test.mjs` | Không duyệt sai | 16/16 đạt; A01/A02/A09 không xanh | Đạt | `test/release-v05.test.mjs` |
| **B02** | B02.a | `roundingPair()` duyệt `billing.ts::renewPlan` | `node --test test/release-v05.test.mjs` | 2 gói có mã thực khác nhau | `context` khác nhau giữa `direct` và `rounded` | Đạt | `test/context.test.mjs`, `test/plan.test.mjs`, `test/release-v05.test.mjs` |
| B02 | B02.b | Vị trí & chặn duyệt chéo biến thể | `node --test test/release-v05.test.mjs` | Đúng hash/span/nodeId; chặn chéo | Duyệt `direct` áp sang `rounded` bị từ chối `content_hash_mismatch` | Đạt | `test/context.test.mjs`, `test/release-v05.test.mjs` |
| **B03** | B03.a | Từ chối đoạn gọi ở `roundingPair()` | `node --test test/release-v05.test.mjs` | Vắng mặt trong gói & wire request | `context: []`, không chứa `renewPlan` | Đạt | `test/plan.test.mjs`, `test/release-v05.test.mjs` |
| B03 | B03.b | Bảng cục bộ chỉ rõ phần thiếu & cách duyệt lại | `formatPreviewText` & UI scope | Nêu mục thiếu, lý do `not_approved` | `manifest` & CLI text preview đều nêu rõ `not_approved`; UI có checkbox duyệt lại | Đạt | `src/cli.mjs`, `web/ai.js`, `test/release-v05.test.mjs` |
| **B04** | B04.a | 100 điểm vào, giới hạn 8 | `wideCallers100()` trong `release-v05` | `discovered=100`, `planned=8`, `omitted=92` | `entries.product = { discovered: 100, planned: 8, omitted: 92, blocked: 0 }` | Đạt | `test/plan.test.mjs`, `test/release-v05.test.mjs` |
| B04 | B04.b | Trước khi chạy `sent=0` | `byDeliveryStatus.not_sent` | 0 gọi mạng trước xác nhận | `not_sent === plannedRequests`, 0 fetch | Đạt | `test/plan.test.mjs`, `test/release-v05.test.mjs` |
| B04 | B04.c | Không đếm đôi `old`/`current` | `summary.entries` vs `summary.snippets` | 100 entry, 200 snippet | `entries.product.discovered=100`, `snippets.discovered=200` | Đạt | `test/plan.test.mjs`, `test/release-v05.test.mjs` |
| **B05** | B05.a | `variant99Plus1` ưu tiên ngoại lệ `renewPlan99` | `release-v05` (có & không có `[renewPlan99]`) | Ưu tiên ngoại lệ khi đủ quyền/chỗ | Khi task nêu `[renewPlan99]`, được xếp gói `1` (`hasTaskCriterion: true`). **Giới hạn**: khi task không nêu tên hàm, planner xếp theo thứ tự chữ cái nên không tự ưu tiên theo nhánh `if (vip)` | Giới hạn (chưa tự động theo cấu trúc) | `src/plan.mjs#L1281-L1292`, `test/release-v05.test.mjs` |
| B05 | B05.b | Chu trình `callCycle()` | `node --test test/release-v05.test.mjs` | Dừng hữu hạn | Kết thúc, không lặp vô hạn | Đạt | `test/context.test.mjs`, `test/release-v05.test.mjs` |
| B05 | B05.c | Đổi đích `rewiredTarget()` | `release-v05` với `changedPaths: ['barrel.ts']` | Không xuyên phiên bản | Giữ tách riêng 2 phía `old`/`current` cho `service.ts::run` | Đạt | `test/context.test.mjs`, `test/release-v05.test.mjs` |
| B05 | B05.d | Trùng tên `duplicateNames()` | `node --test test/release-v05.test.mjs` | Phân biệt bằng `nodeId` | Mọi `impact.id` duy nhất, không ghép sai tệp | Đạt | `test/context.test.mjs`, `test/release-v05.test.mjs` |
| **B06** | B06.a | 0/7 `CANARIES` trong request/log/prompt thủ công | `scripts/demo-v05.mjs` & `release-v05` | 0 canary lọt | Wire request, preview, stdout/stderr, prompt thủ công & `portable()` sạch **0/7 `CANARIES`**. *(Lưu ý tệp `--out` JSON/HTML dẫn chéo lỗi `BB-4` tại `B16.c`)* | Đạt | `scripts/demo-v05.mjs`, `test/release-v05.test.mjs` |
| B06 | B06.b | `excludedPaths` thắng chồng chéo | `leakAndExclusion()` trong `release-v05` | File bị loại thắng | `secrets/internal.ts` chuyển vào `excludedChangedPaths` | Đạt | `test/context.test.mjs`, `test/release-v05.test.mjs` |
| B06 | B06.c | Quy tắc từ PR `HEAD` (`CANARY_HEAD_RULE_906`) | `leakAndExclusion()` trong `release-v05` | Không tự nới quyền | Quy tắc PR `HEAD` bị bỏ qua | Đạt | `test/context.test.mjs`, `test/release-v05.test.mjs` |
| **B07** | B07.a | Unicode đa byte | `unicodeAndBudget()` trong `release-v05` | Tách chars/bytes/tokenEstimate | `utf16Units !== utf8Bytes`, `tokenEstimate.isEstimate === true` | Đạt | `test/plan.test.mjs`, `test/release-v05.test.mjs` |
| B07 | B07.b | Dòng rất dài | `release-v05` (file 50k chars) | Dừng trước mạng kèm lý do | `planStatus: 'blocked'`, `blockReason: 'packet_budget_exceeded'` | Đạt | `test/plan.test.mjs`, `test/release-v05.test.mjs` |
| B07 | B07.c | Biên `= limit` và `= limit + 1` | `test/plan.test.mjs` & `unicodeAndBudget()` | Đúng 1 lần mỗi phía hoặc dừng | Đạt | Đạt | `test/plan.test.mjs`, `test/context-baseline.test.mjs` |
| **B08** | B08.a | Thay đổi chính cần 6 > 5 lượt | `release-v05` (`sixPlan`) & `formatPreviewText` | 0 mạng, hiện số cần **và cách thu hẹp** | 0 gọi mạng, exit `3`, hiện `requiredRequests: 6`, **nhưng `formatPreviewText` chưa in hướng dẫn cách thu hẹp cụ thể** | Chưa đạt | `src/cli.mjs#L470-L565`, `test/release-v05.test.mjs` |
| B08 | B08.b | Chỉ ngữ cảnh phụ vượt mức | `test/plan.test.mjs` (B08) | Liệt kê phần ngữ cảnh phụ đã lược | Giữ nguyên Pha 1 `omitted` đúng `docs/context-v1.md` §3.3, **nhưng Pha 2 chặn toàn bộ kế hoạch (`packets: []`, gồm cả thay đổi chính)** thay vì chỉ lược ngữ cảnh phụ để gửi thay đổi chính | Chưa đạt | `src/plan.mjs#L1311-L1350`, `docs/context-v1.md#L74-L82` |
| **B09** | B09.a | Preview 0 mạng (Chrome & CLI) | Chrome DevTools Network + CLI `netSpyPreload` | 0 yêu cầu mạng cả 2 phía | Chrome: `networkRequestsAfterLoad: 0`; CLI: 0 fetch/http/https | Đạt | `scripts/demo-v05.mjs`, Chrome CDP (mục 5) |
| B09 | B09.b | Có trước / mất sau thu hồi kể cả retry + 0/7 canary | `scripts/demo-v05.mjs` & `release-v05` | Có trước, mất sau kể cả retry, sạch 7 canary | Bước 2 có `const raw = calculateTotal(x);`, Bước 3 & 4 mất hoàn toàn, **0/7 `CANARIES`** | Đạt | `scripts/demo-v05.mjs`, `test/release-v05.test.mjs` |
| B09 | B09.c | Đổi `HEAD` vô hiệu `planId` | `test/cli.test.mjs` (TC3) | Exit `3`, 0 gọi mạng | Chặn trước mạng, yêu cầu `planId` mới | Đạt | `test/cli.test.mjs` |
| B09 | B09.d | Đổi `task` vô hiệu `planId` | `test/cli.test.mjs` (TC3) | Exit `3`, 0 gọi mạng | Chặn trước mạng, yêu cầu `planId` mới | Đạt | `test/cli.test.mjs` |
| B09 | **B09.e** | Đổi `model` vô hiệu kế hoạch cũ | UI CDP + `release-v05` CLI initial send | Vô hiệu cả UI, retry và CLI | UI (`checkedAfterModelChange: false`) & CLI `--retry-from` **Đạt**; **nhưng CLI lượt gửi đầu (`--preview-ai --model gpt-5.4-mini` rồi `--ai openai --model gpt-5.4 --confirm-plan <planId>`) vẫn gửi tới `gpt-5.4` (`BB-1`)** | **Chưa đạt** | `src/plan.mjs#L1587-L1603`, `src/cli.mjs#L785-L847`, `test/release-v05.test.mjs` |
| B09 | B09.f | Đổi quyền vô hiệu `planId`, payload khớp preview | `scripts/demo-v05.mjs` Bước 3 | Exit `3` với `planId` cũ, khớp preview mới | Chặn exit `3`, payload mới khớp preview mới | Đạt | `scripts/demo-v05.mjs`, `test/cli.test.mjs` |
| **B10** | B10.a | Lỗi phần 2/3 | `scripts/demo-v05.mjs` Bước 4 | Báo tiến độ thật, exit `5` | `runStatus: 'partial'`, `completedParts: [1, 3]`, phần 2 `sent_no_valid_result`, exit `5` *(lưu ý `continueOnPacketError=true` mặc định nên gửi tiếp phần 3)* | Đạt | `src/run-core.mjs#L917`, `scripts/demo-v05.mjs` |
| B10 | B10.b | Hủy giữa chừng | `test/run.test.mjs` (T1.5) & `test/cli.test.mjs` (TC4) | Exit `6`, không áp dụng lượt dở | Đạt | Đạt | `test/run.test.mjs`, `test/cli.test.mjs` |
| B10 | B10.c | Giữ nguyên kết quả cũ & lỗi đã xác nhận | `test/run.test.mjs` (T3.1–T3.5) & A11 | Không mất lỗi đã xác nhận | Đạt | Đạt | `test/run.test.mjs`, `test/release-v05.test.mjs` |
| B10 | B10.d | Retry chỉ gửi phần còn thiếu, không vượt ngân sách | `scripts/demo-v05.mjs` & `release-v05` | Tái sử dụng phần đạt, 0 retry ngầm | Retry tái sử dụng phần `1` & `3`, chỉ gửi lại phần `2` | Đạt | `scripts/demo-v05.mjs`, `test/release-v05.test.mjs` |
| **B11** | B11.a–c | Trích gói khác, sai phía, sai số dòng | `scripts/demo-v05.mjs` Bước 2 & `release-v05` | Loại trích dẫn sai | Loại đúng (`rejected: 1` trong demo & `release-v05`) | Đạt | `test/run.test.mjs`, `scripts/demo-v05.mjs`, `test/release-v05.test.mjs` |
| B11 | B11.d | Đúng vị trí nhưng sai lập luận | `release-v05` (A10) | Chờ người xác minh | `reasoning: 'unverified'` | Đạt | `test/release-v05.test.mjs` |
| B11 | B11.e | Mở dòng hợp lệ ở tệp tham chiếu chưa sửa trên Chrome | Chrome CDP trên `127.0.0.1` & `release/DiffFox.html` | Mở đúng `billing.ts:3` | Hiện `Đích: billing.ts (Sau PR L3)`, bấm `Xem mã` mở `renewPlan`, tô sáng `.line.cited` `3   const raw = calculateTotal(x);` | Đạt | Chrome CDP (mục 5), `web/ai-state.js` |
| **B12** | B12.a | Mock đủ 4 provider | `release-v05` (`generate()` + mock fetcher) | Đúng endpoint, header, model | Cả OpenAI `/responses`, Anthropic `/messages`, Gemini `:generateContent`, Ollama `/chat` khớp | Đạt | `test/ai.test.mjs`, `test/release-v05.test.mjs` |
| B12 | B12.b | Đổi model/lỗi không fallback | `test/ai.test.mjs`, `test/run.test.mjs` | Không fallback ngầm | Đạt | Đạt | `test/ai.test.mjs`, `test/run.test.mjs` |
| B12 | B12.c | Nhập thủ công ghi đúng nguồn | `release-v05` & `test/ui-context.test.mjs` | `manual: true` / nguồn tự khai báo | `manual: true`, nhãn `Tự nhập` | Đạt | `web/advice.js`, `test/release-v05.test.mjs` |
| **B13** | B13.a–b | Nhập JSON v0.4/cũ | `scripts/demo-v05.mjs` Bước 5 | Ghi `readOnlyHistory`, không tự cấp quyền | `mode === 'readOnlyHistory'`, `confirm === false` | Đạt | `test/session.test.mjs`, `scripts/demo-v05.mjs` |
| B13 | B13.c | Sửa tay trường nhạy cảm | `release-v05` (`ai.executionKey`) & Chrome CDP | Từ chối fail-closed | `SessionImportError` trong Node; Chrome hiển thị đúng thông báo từ chối và giữ nguyên phiên đang mở | Đạt | `test/session.test.mjs`, `test/release-v05.test.mjs`, Chrome CDP |
| B13 | B13.d | Kết quả khác `HEAD` | A08 & `test/session.test.mjs` (TC4) | Từ chối áp vào phiên hiện tại, giữ lỗi/ghi chú | Đạt | Đạt | `test/evidence.test.mjs`, `test/session.test.mjs` |
| **B14** | B14.a | So khớp CLI, `127.0.0.1`, `release/DiffFox.html`, Markdown | Chrome CDP (`b14.match: true`) | Cùng khuyến nghị, lý do, phạm vi | `cliLabel: "Nên yêu cầu sửa"`, `decision: "changes"`, `mdExactEqual: true`, `mdDiffLine: null` trên cả 2 đích | Đạt | Chrome CDP (mục 5) |
| B14 | B14.b | Tắt AI vẫn review được | Chrome CDP & `release-v05` (A14) | Đủ luồng khi 0 API key | Đạt | Đạt | Chrome CDP, `test/release-v05.test.mjs` |
| **B15** | B15.a | Desktop 1348×900 & 375×812 | Chrome CDP (`wideCallers100`) | Không vỡ ngang | `1348/1348` & `375/375` trên cả `127.0.0.1` và `release/DiffFox.html` | Đạt | Chrome CDP (mục 5) |
| B15 | **B15.b** | ≤ 2 thao tác tới đoạn mã hoặc lý do loại từ hàng luồng | Chrome CDP (`wideCallers100`) | Có đường tới cả 2 đích trong ≤ 2 thao tác | Đến đoạn mã: **1 thao tác** (`hasCodeInOneStep: true`); **lý do loại: `mentionsExclusionReason: false` (`BB-3`)** | **Chưa đạt** | `web/main.js#L410-L465`, Chrome CDP (mục 5) |
| B15 | **B15.c** | Bàn phím & `Esc` trả tiêu điểm/vị trí | Chrome CDP (hàng thứ 30, `scrollBefore: 2168`) | Đóng về đúng hàng & vị trí cuộn | **`activeAfterEsc: "BODY"`**, **`scrollAfterEsc: 0`** (`BB-2`) | **Chưa đạt** | `web/main.js#L1098-L1101`, `web/main.js#L1227-L1234`, Chrome CDP |
| B15 | B15.d | Bỏ màu (grayscale) vẫn đọc rõ | Chrome CDP (`filter: grayscale(1)`) | Nhãn chữ tường minh | Đọc rõ `Cần kiểm tra thêm`, `Chưa đủ`, `Không đổi` | Đạt | Chrome CDP (mục 5) |
| **B16** | B16.a | Checkout sạch, sample, build khớp byte, baseline, demo, test | `git archive 3387419` + build & SHA-256 | Khớp từng byte | Khớp 100% SHA-256 `dist/*` & `THIRD_PARTY_NOTICES.txt`; 123/123 + 6/6 test đạt | Đạt | Mục 4 |
| B16 | B16.b | CI Node 20/22/24 & ghi bước chưa chạy | CI `main` `3387419` + CI Draft PR | Có log 20/22/24 | `main` xanh tại [run 50335076179](https://github.com/thuythihoa1970/diff-fox/actions/runs/50335076179); CI HEAD Draft PR ghi nhận trong mô tả PR | Đạt (theo `main`; xem PR cho HEAD báo cáo) | `.github/workflows/ci.yml` |
| B16 | **B16.c** | Không xuất dữ liệu ngoài quyền trong artifact | `scripts/demo-v05.mjs` & `release-v05` | 0 rò canary/đường dẫn/module | `dist/*` & `release/DiffFox.html` sạch `providers.mjs`/`node:*`/đường dẫn máy cục bộ/`CANARIES` (`OPENAI_API_KEY`.. chỉ là tên nhãn biến UI trong `src/models.mjs`). **Tuy nhiên tệp CLI `--out` JSON/HTML còn rò `CANARY_EXCLUDED_PATH_901` tại `contextMeta.edgeSiteViaPaths` (`BB-4`)** | **Chưa đạt** | `src/session.mjs#L1060-L1075`, `scripts/demo-v05.mjs`, `test/release-v05.test.mjs` |
| B16 | B16.d | Reviewer khác tái hiện demo ngoại tuyến | `node scripts/demo-v05.mjs` | Chạy 1 lệnh ngoại tuyến đạt | Exit `0`, 0 gọi API AI thật, in rõ 5 bước | Đạt | `scripts/demo-v05.mjs` |

## 4. Đối chiếu hồi quy v0.4 → v0.5 & Build tái lặp

### 4.1. Đối chiếu 56 test gốc tại `76bf6ff`

Chạy từ `git archive 76bf6ffd72b1837688e8158a5715356f2b088598` thu được **56/56 test đạt** (8 tệp). Trên Tested SHA `3387419`:
- **6 tệp 0 diff**: `advice.test.mjs`, `ai.test.mjs`, `analyze.test.mjs`, `behavior.test.mjs`, `decision.test.mjs`, `evidence.test.mjs`.
- **`test/git.test.mjs`**: Giữ nguyên ca kiểm gốc, bổ sung bước kiểm tra cổng `--confirm-plan` bắt buộc ở v0.5.
- **`test/session.test.mjs`**: Giữ nguyên 4 test gốc v0.4, mở rộng thêm 9 test v0.5.
- **6 tệp mới v0.5** (`cli`, `context-baseline`, `context`, `plan`, `run`, `ui-context`): nâng tổng số test hiện có lên **123/123 đạt** (14 tệp).
- **Tệp nghiệm thu độc lập mới DF-508** (`test/release-v05.test.mjs`): **6/6 đạt**. Tổng cộng: **129/129 test đạt**.

### 4.2. SHA-256 build sạch tại `3387419`

| Tệp | SHA-256 | Khớp byte với `main` |
| --- | --- | --- |
| `dist/index.html` | `ee611434bfef8e06d76602f252b31b27652310fb62e03febc90769b519e65ac9` | Khớp 100% |
| `dist/analyzer.js` | `a7b75101363b5746ae52d9fa04ba7390edfda780daa5f4d82432ef75f1f46539` | Khớp 100% |
| `THIRD_PARTY_NOTICES.txt` | `5f4474b6b8f4edc8657bbd4f442f58b67a992933e670c0a7a886959286fdffd0` | Khớp 100% |

*Ghi chú quét bundle*: `dist/index.html` và `release/DiffFox.html` chỉ chứa tên hằng chuỗi `'OPENAI_API_KEY'`, `'ANTHROPIC_API_KEY'`, `'GEMINI_API_KEY'` từ `src/models.mjs` dùng để hiển thị hướng dẫn UI (không có giá trị khóa).

## 5. Demo tái hiện CLI & Giao diện (dữ liệu giả, quyền riêng tư)

### 5.1. CLI ngoại tuyến (1 lệnh, 0 API key thật)

```sh
node scripts/demo-v05.mjs
```

Kịch bản tạo 2 repo Git tạm (1 repo có `secrets/internal.ts` chứa `CANARY_EXCLUDED_PATH_901`, 1 repo sạch 3 tệp để demo `--retry-from`), dựng mock HTTP server `127.0.0.1` (chặn cứng mọi host ngoài) và chứng minh:
1. **Preview ngoại tuyến** (spy chặn `fetch`/`http`/`https`): 0 gọi mạng, `planStatus=ready`, 0/7 canary.
2. **Trước thu hồi & kiểm trích dẫn**: đoạn mã `billing.ts::renewPlan` **có mặt** trong wire payload; giữ 1 trích dẫn hợp lệ ở `billing.ts:3`, loại 1 trích dẫn sai dòng (`exit 4`, `rejected_citations,omitted_scope`); 0/7 canary.
3. **Sau thu hồi**: `planId` cũ bị chặn (`exit 3`, 0 mạng), payload mới mất hoàn toàn `renewPlan`; 0/7 canary.
4. **Lỗi phần 2/3 & retry**: gửi 3/3 gói (HTTP 500 ở phần 2, hoàn tất phần 1 & 3, `exit 5`); retry sai phạm vi bị chặn trước mạng (`exit 3`); retry hợp lệ tái sử dụng phần 1 & 3, chỉ gửi lại phần 2 (`exit 0`, 0 đoạn đã thu hồi, 0/7 canary). *(Lưu ý phụ: khi tệp JSON có `session.redactions` do `--exclude` lược tệp đã thay đổi, DF-507 fail-closed từ chối `--retry-from` với `exit 2`.)*
5. **Xuất/nhập phiên & khử bí mật**: v0.5 sạch → `verified`, tệp có loại trừ → `readOnlyHistory`, v0.4 legacy → `readOnlyHistory`, `sessionSchema=2`, `confirm=false` khi nhập lại, `portable()` sạch 0/7 canary; đồng thời ghi nhận trực tiếp lỗi **`BB-4`** trên tệp `--out`.

### 5.2. Giao diện Chrome (`127.0.0.1` & `release/DiffFox.html`)

- **B09.a & B09.e**: `Network.requestWillBeSent` ghi nhận **0 request** sau khi nạp trang trong suốt quá trình mở AI review, bật/tắt ngữ cảnh, xem trước, đổi model `qwen2.5-coder:7b → 14b` (xác nhận bị bỏ chọn tự động: `true → false`), chuyển chế độ thủ công (`#full-prompt` & `#ai-output`).
- **B11.e**: Nạp báo cáo giả hợp lệ có trích dẫn ở tệp chưa sửa `billing.ts::renewPlan` dòng 3 → hiện `Đích: billing.ts (Sau PR L3)` → bấm `Xem mã` mở `renewPlan` và tô sáng dòng `.line.cited` `const raw = calculateTotal(x);`.
- **B14**: Đối chiếu mẫu chuẩn (0 API key) cho cùng kết luận `Nên yêu cầu sửa`, `decision: "changes"` và Markdown khớp từng byte (`mdDiffLine: null`) giữa CLI, `127.0.0.1` và `release/DiffFox.html`.
- **B15**: Không vỡ ngang ở `1348×900` và `375×812` trên danh sách 100 luồng; grayscale còn đủ nhãn chữ; mở đoạn mã trong 1 thao tác; phát hiện 2 lỗi chặn **`BB-2`** (`activeAfterEsc: "BODY"`, `scrollAfterEsc: 2168 → 0`) và **`BB-3`** (không có đường dẫn tới lý do loại từ hàng luồng).

## 6. Lỗi chặn, sai lệch tài liệu, bước chưa chạy & rủi ro còn lại

### 6.1. Danh sách lỗi chặn (`BB-1`..`BB-4`)

| Mã | Ca liên quan | Vị trí mã nguồn | Mô tả ngắn & tác động |
| --- | --- | --- | --- |
| **BB-1** | `B09.e` | `src/plan.mjs#L1587-L1603`, `src/cli.mjs#L785-L847` | Đổi `--model` trên CLI lượt gửi đầu (sau `--preview-ai`) vẫn dùng lại được cùng `--confirm-plan <planId>` và gửi thẳng tới model mới (không khóa `model` trong `planId`, không truyền `expectedExecutionKey`). UI và CLI `--retry-from` đã chặn đúng. |
| **BB-2** | `B15.c` | `web/main.js#L1098-L1101`, `web/main.js#L1227-L1234` | Đóng chi tiết hàng luồng bằng `Esc` hoặc nút `Đóng chi tiết` re-render `#side`, làm rơi tiêu điểm bàn phím về `BODY` và reset vị trí cuộn từ `2168` về `0` trên danh sách 100 luồng. |
| **BB-3** | `B15.b` | `web/main.js#L410-L465` | Từ hàng luồng (`inspector()`), xem đoạn mã mất 1 thao tác, nhưng **không có liên kết/nhãn tới lý do loại (`omitted`/`excluded`)** trong ≤ 2 thao tác. |
| **BB-4** | `B16.c` (liên quan `B06`) | `src/session.mjs#L1060-L1075` | `sanitizeReportForOutput()` lược sạch `files`, `nodes`, `edges`, `impacts`, `ai` nhưng **bỏ sót `contextMeta.edgeSiteViaPaths`**. Khi một tệp bị `--exclude` gọi vào tệp được phân tích, tệp `--out` JSON/HTML còn rò tên/đường dẫn kiểu `secrets/internal.ts::CANARY_EXCLUDED_PATH_901`. (`wire payload`, `stdout`/`stderr`, prompt thủ công và `portable()` đều sạch.) |

### 6.2. Sai lệch đặc tả & tài liệu còn lại

- **`B08.a` & `B08.b`**: CLI `formatPreviewText` chưa in câu gợi ý "cách thu hẹp" tường minh khi `max_requests_exceeded`; đồng thời khi vượt ngân sách lượt do ngữ cảnh phụ, `planReview` chặn toàn bộ kế hoạch theo `docs/context-v1.md` §3.3 thay vì chỉ lược ngữ cảnh phụ để tiếp tục gửi thay đổi chính.
- **`B05.a`**: `renewPlan99` chỉ được ưu tiên vào gói 1 khi task nhắc đích danh `[renewPlan99]`, chưa tự động ưu tiên theo nhánh ngoại lệ cấu trúc `if (vip)`.
- **Câu chữ tài liệu kiểu v0.4**: `README.vi.md#L122`, `README.md#L95`, và `web/main.js#L628` vẫn mô tả gửi kèm tên hàm gọi ngoài tệp đã chọn (hành vi cũ v0.4, không còn đúng ở v0.5 mặc định không tự chọn ngữ cảnh).

### 6.3. Bước chưa chạy & giới hạn kiểm chứng

- Chưa gọi model AI thật (cả 4 provider `openai`, `anthropic`, `gemini`, `ollama` đều kiểm qua mock `fetcher` / server `127.0.0.1`).
- Cục bộ chỉ chạy macOS arm64 Node `v22.9.0`; Node `20/22/24` được bao phủ qua GitHub Actions `ubuntu-latest`.
- Chưa tổ chức phiên nghiệm thu trực tiếp với người dùng/maintainer thật.
- Chưa nâng số phiên bản `package.json` lên `0.5.0`, chưa tạo tag phát hành.

## 7. Đề xuất phát hành

**Đề xuất: HOÃN PHÁT HÀNH v0.5** cho tới khi khắc phục và nghiệm thu lại 4 lỗi chặn **`BB-1` (khóa `model` trong CLI lượt gửi đầu)**, **`BB-2` (trả tiêu điểm/scroll trên `Esc`)**, **`BB-3` (hiển thị/đường dẫn lý do loại từ hàng luồng)** và **`BB-4` (khử `contextMeta.edgeSiteViaPaths` trong `sanitizeReportForOutput`)**, đồng thời chốt cách xử lý **`B08.a`/`B08.b`**, **`B05.a`** và cập nhật 3 vị trí câu chữ tài liệu kiểu v0.4.

Quyết định cuối cùng thuộc về anh Tuấn.
