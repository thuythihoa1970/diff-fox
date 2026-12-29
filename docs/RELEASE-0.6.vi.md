# DiffFox v0.6 · Báo cáo nghiệm thu đầu cuối (DF-608)

> **Kết luận đề xuất: ĐẠT CÓ ĐIỀU KIỆN (chờ anh Tuấn quyết định phát hành & các mục UX/phát hành v0.6).**
> Không phát hiện blocker mã nguồn làm vỡ luồng an toàn/cô lập dữ liệu trên SHA nền [`a684969f`](https://github.com/thuythihoa1970/diff-fox/commit/a684969f4d421903b8cc5c9e28f342680b80cee7). Đường gửi coding agent thật được giữ **khóa cứng mặc định** (`403 real_agent_disabled`, `0` spawn). Các chỉ số thời gian hiểu tổng quan (`1–3 phút`) và giảm `50–70%` thời gian không tăng bỏ sót vẫn là **chưa đo trên người dùng thật (`n = 0`)**. Một số màn hình trong prototype 9 màn DF-601 (`queue`, `overview` gom nhóm lặp, `diagram` sequence/lifecycle, `code3way`, `rereview` v1→v2) hiện mới triển khai một phần hoặc khác thiết kế — mọi thay đổi UX cần anh Tuấn duyệt kịch bản và wireframe trước khi viết mã.
> **Không sửa `src/`, `web/`, `bin/`, `package.json`, `package-lock.json`, `README*.md`, `dist/*` hay bất kỳ test/demo/fixture sẵn có nào.** Không gọi API AI thật, không dùng token GitHub thật, không tự merge hay phát hành.

---

## 1. Thông tin định danh & Tách biệt SHA

| Hạng mục | Giá trị |
| --- | --- |
| **Issue kế hoạch** | [thuythihoa1970/diff-fox#48](https://github.com/thuythihoa1970/diff-fox/issues/48) (`PLAN v1 · v1-e81b21d48b`) |
| **SHA nền được nghiệm thu (Tested SHA / `main`)** | [`a684969f4d421903b8cc5c9e28f342680b80cee7`](https://github.com/thuythihoa1970/diff-fox/commit/a684969f4d421903b8cc5c9e28f342680b80cee7) (Merge [PR #47](https://github.com/thuythihoa1970/diff-fox/pull/47), HEAD `78ee9b8781616aa7b328b887c0b9943a4c0a78f1`) |
| **Mốc đối chiếu v0.5 (`v0.5.0`)** | [`7432aead7e54da278050c505c97ff2c631630fa0`](https://github.com/thuythihoa1970/diff-fox/commit/7432aead7e54da278050c505c97ff2c631630fa0) (Merge [PR #31](https://github.com/thuythihoa1970/diff-fox/pull/31)) |
| **Nhánh Draft PR DF-608** | [PR #49](https://github.com/thuythihoa1970/diff-fox/pull/49) · nhánh `feature/df-608-v06-e2e-acceptance` (chỉ thêm đúng 3 tệp: `docs/RELEASE-0.6.vi.md`, `scripts/demo-v06-e2e.mjs`, `test/release-v06.test.mjs`) |
| **Tách biệt SHA bằng chứng** | Toàn bộ liên kết mã sản phẩm/test gốc trỏ về Tested SHA `a684969f`; SHA HEAD của Draft PR và kết quả CI Node 20/22/24 được gắn trực tiếp trong mô tả Draft PR (`Closes #48`). |
| **Môi trường kiểm chứng cục bộ** | macOS 15.8.3 arm64, Node `v22.9.0`, `npm 10.8.3`, Google Chrome headless qua CDP (`1366×900`, `375×812`, grayscale, DevTools Network). Node `20/22/24` trên Ubuntu kiểm chứng qua GitHub Actions CI. |

---

## 2. Ma trận truy vết DF-601–DF-607 trên cùng SHA `a684969f` (AC1)

| Mã DF | Issue / PR | Merge SHA | Mô-đun chính (tại `a684969f`) | Kiểm thử / Demo | Nguồn bằng chứng (Thật vs Fixture/Mock) | Trạng thái |
| --- | --- | --- | --- | --- | --- | --- |
| **DF-601** | #34 / [PR #35](https://github.com/thuythihoa1970/diff-fox/pull/35) | [`09072246`](https://github.com/thuythihoa1970/diff-fox/commit/090722461f46887613c13208993c2532aba50cf0) | [`docs/v0.6/ux-spec.vi.md`](https://github.com/thuythihoa1970/diff-fox/blob/a684969f4d421903b8cc5c9e28f342680b80cee7/docs/v0.6/ux-spec.vi.md), `prototype/v0.6/*` | `test/prototype-v06.test.mjs`, `test/release-v06.test.mjs` | **Fixture ngoại tuyến** (PR mẫu #482 · 108 tệp mô phỏng) + **Đọc thật** tài sản tĩnh trên đĩa | **Đạt** (đặc tả/prototype) |
| **DF-602** | #36 / [PR #37](https://github.com/thuythihoa1970/diff-fox/pull/37) | [`a1f0aaf5`](https://github.com/thuythihoa1970/diff-fox/commit/a1f0aaf594f00e31cd491dbf9cc5d939e686864f) | `web/start-state.js`, `web/main.js`, `web/style.css` | `test/start-screen.test.mjs`, `test/release-v06.test.mjs`, Chrome CDP | **Thật** trên trình duyệt Chrome headless (`127.0.0.1` & `release/DiffFox.html`) | **Đạt** |
| **DF-603** | #38 / [PR #39](https://github.com/thuythihoa1970/diff-fox/pull/39) | [`70a6b34f`](https://github.com/thuythihoa1970/diff-fox/commit/70a6b34f9eab0aaa53718ea12b300cc41c1e2906) | `src/github-pr.mjs`, `src/i18n.mjs`, `web/main.js`, `scripts/build.mjs` | `test/github-pr.test.mjs`, `test/i18n.test.mjs`, `scripts/demo-v06-e2e.mjs` | **Mock fetcher** (`GET` không token, chặn host lạ). Live GET `api.github.com` trong sandbox bị chặn (`ENOTFOUND`) — **chưa xác minh mạng thật** | **Đạt** (mock/unit + CDP EN/VI) |
| **DF-604** | #40 / [PR #41](https://github.com/thuythihoa1970/diff-fox/pull/41) | [`8f2c233b`](https://github.com/thuythihoa1970/diff-fox/commit/8f2c233bf58e57ecd97dd9399aa5bc1d6aad80b2) | `src/github-context.mjs`, `src/github-ci.mjs`, `src/advice.mjs`, `src/session.mjs` | `test/github-context.test.mjs`, `test/github-ci.test.mjs`, `scripts/demo-v06-e2e.mjs` | **Mock fetcher** (Issue, mâu thuẫn, CI SHA lệch/pending/missing/rerun) | **Đạt** (mock/unit) |
| **DF-605** | #42 / [PR #43](https://github.com/thuythihoa1970/diff-fox/pull/43) | [`a45de58b`](https://github.com/thuythihoa1970/diff-fox/commit/a45de58b6618223b74c811a95093c4f774110ad3) | `src/git-local.mjs`, `src/server.mjs`, `web/local-git-client.js`, `web/main.js` | `test/git-local.test.mjs`, `scripts/demo-v06-e2e.mjs`, Chrome CDP | **Git thật read-only** trên repo standalone tạm + Chrome CDP; trên linked worktree (`.git` gitfile) xác nhận từ chối an toàn `gitfile_unsupported` | **Đạt** |
| **DF-606** | #44 / [PR #45](https://github.com/thuythihoa1970/diff-fox/pull/45) | [`2330a29a`](https://github.com/thuythihoa1970/diff-fox/commit/2330a29ad57537ee1c15e61f006f8325a4267e6e) | `src/github-private.mjs`, `src/github-private-state.mjs`, `web/github-private-client.js`, `web/ai.js` | `test/github-private.test.mjs`, `scripts/demo-v06-private.mjs`, `scripts/demo-v06-e2e.mjs`, Chrome CDP | **Fixture ngoại tuyến** (`fixtures/github-private.mjs`, PR #101/#102, 0 token thật) | **Đạt** (fixture + CDP) |
| **DF-607** | #46 / [PR #47](https://github.com/thuythihoa1970/diff-fox/pull/47) | [`a684969f`](https://github.com/thuythihoa1970/diff-fox/commit/a684969f4d421903b8cc5c9e28f342680b80cee7) | `src/agent-core.mjs`, `src/agent.mjs`, `web/agent-client.js`, `web/agent.js`, `bin/serve.mjs` | `test/agent.test.mjs`, `scripts/demo-v06-agent.mjs`, `scripts/demo-v06-e2e.mjs`, Chrome CDP | **Fake agent ngoại tuyến** (`fixtures/fake-agent.mjs`); đường gửi thật **khóa cứng** (`403 real_agent_disabled`, `0` spawn) | **Đạt** (fake mode + khóa cứng gửi thật) |
| **DF-608** | #48 / [PR #49](https://github.com/thuythihoa1970/diff-fox/pull/49) | Nhánh `feature/df-608-v06-e2e-acceptance` | `scripts/demo-v06-e2e.mjs`, `test/release-v06.test.mjs`, `docs/RELEASE-0.6.vi.md` | `test/release-v06.test.mjs`, 5 demo ngoại tuyến, Chrome CDP | Tổng hợp bằng chứng thật được phép + fixture/mock | **Đang review** |

> **Ghi chú về GitHub Public PR live GET:** Lệnh kiểm tra GET không token tới `https://api.github.com/repos/thuythihoa1970/diff-fox` trong sandbox trả về `ENOTFOUND` (sandbox không có mạng ngoài; ngoài ra kho `diff-fox` là private nên GET không token cũng không đọc được). Luồng `DF-603`/`DF-604` được xác minh qua mock fetcher cưỡng chế `method === 'GET'`, `credentials === 'omit'`, không `Authorization` header.

---

## 3. Đối chiếu 1-1 cả 9 màn DF-601 với bản thật (`dist/index.html` & `release/DiffFox.html`) & EN/VI (AC2)

| # | Màn DF-601 | Trạng thái trên `a684969f` | Chức năng tương đương hoặc phần thực sự thiếu | Tác động tới reviewer | Đề xuất ưu tiên |
| --- | --- | --- | --- | --- | --- |
| 1 | `start` | **Đạt** | Màn Start đầy đủ (`web/start-state.js`, `web/main.js`) gồm Local Git, Private GitHub, Public GitHub PR, Sample, JSON, CLI, Paste, Folders; có preview đích đọc và hủy/giữ phiên cũ. | Đạt luồng vào nhanh không cần dán code thủ công. | Duy trì |
| 2 | `queue` | **Chưa có** | Chưa có danh sách/hàng đợi nhiều PR xếp theo rủi ro & bộ lọc (`Nghiêm trọng`, `Thiếu Issue/CI`). Reviewer mở từng PR/repo một. | Reviewer quản lý nhiều PR phải mở lần lượt từng URL/repo; khó ưu tiên tự động từ một bảng duy nhất. | **P2** *(cần anh Tuấn duyệt UX/wireframe trước khi làm)* |
| 3 | `overview` | **Đạt một phần (khác thiết kế)** | Có thanh định danh 5 trường, dải verdict, progress ring, scope strip (`lg-scope-bar`, `ghpriv-scope-bar`, GitHub scope strip), tab `Checks / Files / Notes`. **Thiếu:** gom nhóm 90+ tệp lặp thu gọn mặc định và thẻ tách nổi `NGOẠI LỆ TRONG NHÓM LẶP`. | Với PR >100 tệp lặp, danh sách phẳng khó quét hơn; ngoại lệ có nguy cơ chìm nếu chưa gom nhóm. | **P1** *(cần duyệt UX/wireframe nếu triển khai v0.7)* |
| 4 | `requirements` | **Đạt** | Có `renderGitHubSideContext()` hiển thị yêu cầu gắn nguồn (`Explicit` vs `Inferred`), mâu thuẫn Issue↔PR kèm trích dẫn và quyết định gắn đúng cặp `(left, right)`, nút `View code`. | Phủ đủ truy vết yêu cầu, nguồn, mâu thuẫn và cảnh báo thiếu Issue. | Duy trì |
| 5 | `diagram` | **Đạt một phần (khác thiết kế)** | Có sơ đồ luồng SVG tương tác (`web/graph.js`) với 3 chế độ `Before PR / After PR / Compare`, zoom/fit/search. **Thiếu:** 2 góc nhìn `Sequence` và `Lifecycle`, và quy ước nét đứt `[SUY LUẬN]` riêng trên đồ thị gọi động như prototype. | Vẫn đọc được tác động gọi hàm Trước/Sau/So sánh, nhưng chưa tách thị giác đầy đủ cho suy luận động/sequence. | **P2** *(cần duyệt UX)* |
| 6 | `code3way` | **Chưa có** | Inspector hiện so sánh 2 phía (`old` vs `current`) kèm diff từng dòng và tô sáng `.line.cited`. **Thiếu:** cột thứ 3 *"Đề xuất minh họa"* song song và bảng đánh đổi chấp nhận/giữ nguyên. | Reviewer vẫn review được diff thật Base↔HEAD và ghi chú; không có gợi ý sửa code minh họa ngay cạnh diff. | **P3** *(cần duyệt UX)* |
| 7 | `trace` | **Đạt** | Từ banner cảnh báo, yêu cầu, mâu thuẫn, hàng luồng hoặc trích dẫn agent → mở đúng `.line.cited` tô sáng trong ≤2 thao tác, `Esc` đóng về phiên cũ. | Đạt mục tiêu điều hướng nhanh từ bằng chứng tới đúng dòng code. *(Chưa gắn sẵn snippet test liền kề như prototype.)* | Duy trì / P3 cải thiện snippet test |
| 8 | `rereview` | **Đạt một phần (khác thiết kế)** | Có phát hiện `HEAD` đổi / snapshot lệch ở cả Local Git (`lg-stale-banner`), Public PR (`snapshot_changed`), Private GitHub (`checkPr` + `privateHeadChanged`). **Thiếu:** màn so sánh hợp nhất `v1 → v2` chia 3 cột (*Mất hiệu lực / Còn hiệu lực / Đổi mới ở v2*). | Đã chặn an toàn không dùng kết quả cũ sai SHA và giữ ghi chú hợp lệ; nhưng chưa trực quan hóa bảng tái review `v1 → v2`. | **P1** *(cần duyệt UX)* |
| 9 | `summary` | **Đạt** | Hộp thoại `Export summary` xuất Markdown/JSON giữ nguyên verdict từ `assess()`, lý do chặn, phạm vi, ghi chú, **không tự approve**, có Copy/Download. | Đồng nhất CLI/Web/Markdown/HTML; khóa cứng quyết định cuối cùng của con người. | Duy trì |

### Xác minh ngôn ngữ EN mặc định & chuyển EN↔VI (AC2)
- `DEFAULT_LOCALE === 'en'` (`src/i18n.mjs`).
- Cả `dist/index.html` và `release/DiffFox.html` đều có `<html lang="en">` và mở màn Start bằng tiếng Anh (`title: "Start · DiffFox"`).
- Chuyển EN → VI → EN trên Chrome headless CDP giữ nguyên bản nháp đã nhập (`#start-github-url = "https://github.com/acme/demo/pull/77"`, `draftPreserved: true`).
- **Ghi nhận nhỏ (không chặn):** dữ liệu mẫu `web/sample.json` chứa thông điệp bằng chứng tiếng Việt (`"renewPlan(19.99) trả về 21.5892 thay vì 21.59..."`) nên khi ở giao diện EN, khung nhãn chuyển sang `"Changes requested"` nhưng câu mô tả từ fixture vẫn giữ nguyên tiếng Việt (thuộc dữ liệu mẫu, không phải lỗi chuyển ngữ UI).

---

## 4. Kết quả nghiệm thu AC1–AC10, 7 ca lỗi/biên, Canary & Quyền quyết định (AC3–AC6)

### 4.1. Luồng chính & khóa coding agent (AC3)
- **Sample / JSON / CLI offline:** `portable()` → `importSession()` khớp số tệp và cưỡng chế `confirm: false`; CLI `--preview-ai` trả `planId` với `0` mạng.
- **Public PR mock (`DF-603`/`DF-604`):** `scripts/demo-v06-e2e.mjs` thực hiện `9` lệnh `GET` (`0` ghi, `credentials: 'omit'`, `0` Authorization header), giữ đúng `mergeBaseSha`/`headSha`, phát hiện CI lệch SHA và mâu thuẫn Issue↔PR.
- **Local Git read-only (`DF-605`):** Repo standalone tạm chạy `loadLocalGitReview` đạt `0` ghi lên cây làm việc; trên linked worktree (`.git` là gitfile) `validateLocalRepoRoot()` từ chối an toàn `gitfile_unsupported` đúng thiết kế read-boundary safety.
- **Private GitHub (`DF-606`):** Fixture PR #101 (`CI: passed`) và PR #102 (`checks: missing`), UI Chrome CDP ẩn hoàn toàn nút `AI review` (`aiHiddenOnPrivate: true`) và nút `Coding Agent` (`agentHiddenOnPrivate: true`).
- **Coding Agent (`DF-607`):** Mặc định `live_locked` khóa cứng (`403 real_agent_disabled`, `totalSpawns: 0`). Chế độ `--agent-fake` xác minh trích dẫn `2/2` khớp nguồn, tách riêng `unsourced: 1`, `0` mạng ngoài.

### 4.2. Đủ 7 ca lỗi/biên & phục hồi (AC4)
1. **Diff/phạm vi chưa đủ:** `isGitHubScopeIncomplete` (`hitApiFileCap: true`) và `isLocalGitScopeIncomplete` (`incompleteScope: true`, `unverified`) đều trả `true` và chặn `ready`.
2. **CI lệch SHA / thiếu / pending / rerun:** `reconcileGitHubCi` gắn `shaMismatchItems` (lệch SHA), `rollup: 'pending'`, `rollup: 'missing'`; không ca nào đạt `'passed'`.
3. **`HEAD` đổi giữa phiên:** Public PR (`verifyGitHubPrSnapshot` → `snapshot_changed`), Local Git (`checkLocalGitSnapshot` → `changed: true, code: 'source_changed'`), Private GitHub (`checkPr`).
4. **Thiếu/thu hồi quyền & lease hết hạn:** PR #102 thiếu Checks (`checks: 'missing'`, verdict `review`); `evaluatePrivateAuthLease` sau TTL trả `expired: true, blocksReady: true`; `applyPrivatePartialRevocation` thu hồi Actions jobs → verdict `changes`; `applyPrivateFullScrub` → `leaseExpiredRedacted: true`.
5. **Đổi dự án / hủy tải giữ phiên cũ:** `createStartFlowController` khi `failLoad` + `cancelToActiveSession` giữ nguyên `view: 'review'` và `activeModel` cũ.
6. **Agent lỗi / hủy / timeout / `/context` 500:** `agent_exit_error`, `agent_invalid_output`, `agent_timeout`, `user_cancelled` (trong `test/agent.test.mjs`) và Layer 1 lock trên UI khi `/api/agent/context` trả HTTP `500` (`0` yêu cầu `POST /api/agent/run`).
7. **Phục hồi review thủ công:** Tắt AI (`review.ai = null`) kèm biên bản bằng chứng xác minh (`attest`) đạt `verdict: 'ready'`.

### 4.3. Ma trận kiểm tra không rò canary (AC5)
| Biên dữ liệu | Canary kiểm tra | Kết quả |
| --- | --- | --- |
| `--exclude` / `revokedScope` / `maskExcludedCode` | `CANARIES.note`, `CANARIES.excludedPath`, `secrets/internal` | **0 rò** (cả `portable()`, `flow-state`, `demo-v05.mjs` 0/7 canary) |
| Private GitHub `localStorage` | `src/pricing.ts`, `RAM_ONLY_NOTE` / `SENSITIVE_NOTE` | **0 rò** (`serializePrivateProgress` chỉ lưu hash `viewedHashes`) |
| Private GitHub thu hồi từng phần & hết hạn | `FIXTURE_CANARIES.actionsPayload9001` | **0 rò** trong Markdown & `portable()` (`leaseExpiredRedacted: true`) |
| Agent `stdinPayload` & `portable()` | `coupon.ts`, `SAVE10`, `AGENT_DRAFT_PREFIX_EN` | **0 rò** (tệp bị loại vắng mặt ở `stdin`; kết quả agent chỉ ở RAM) |
| Chặn chéo DF-606 → DF-607 sau thu hồi | `blockedPrivateHashes` (`4` hashes) + `privateTainted: true` | **403 `private_content_blocked`, `0` spawn** kể cả sau `revoke-account` |

### 4.4. Quyền quyết định con người (AC6)
- `0` tự cấp quyền, `0` tự gửi mã/AI/agent, `0` lệnh ghi GitHub (chỉ `GET`), `0` tự approve khi còn mâu thuẫn / thiếu bằng chứng / CI lệch SHA / phạm vi chưa đủ / `HEAD` cũ, `0` tự merge hoặc phát hành.

---

## 5. Đo thao tác UI vs `v0.5.0` (`7432aead`) & Thời gian (AC7–AC8)

### 5.1. Quy ước đếm thao tác
- **`1` thao tác** = `1` lần click nút/tab/hàng/liên kết điều hướng, `1` lần chọn tệp (`file input`), hoặc `1` lần nhập/chọn trường dữ liệu bắt buộc.
- **Tách riêng bước thiết lập & kết nối 1 lần/phiên** (`npm ci`, khởi chạy server, bấm `lg-connect` hoặc dán mã ghép nối `ghpriv-pair`) khỏi **thao tác trong app sau khi kết nối**.
- **Cùng đầu vào, cùng mốc đầu/cuối cho cả `v0.5.0` (`7432aead`) và `v0.6` (`a684969f`):** cả hai phiên bản đều chạy bằng `node bin/serve.mjs` trên `127.0.0.1` và đo trực tiếp bằng **Google Chrome headless CDP** (không dùng số tham chiếu từ tài liệu đặc tả). Các luồng chỉ có ở `v0.6` được tách riêng ở **Bảng 5.2b** (không so sánh 1-1 với `v0.5.0`).

### 5.2a. Đối chiếu các luồng chung `v0.5.0` (`7432aead`) vs `v0.6` (`a684969f`) — đo CDP cùng đầu vào

| Kịch bản (cùng đầu vào & mốc đầu/cuối) | Mục tiêu | `v0.5.0` (`7432aead`, đo CDP) | `v0.6` (`a684969f`, đo CDP) | Ghi chú so sánh |
| --- | --- | --- | --- | --- |
| Tải trang → mở bản mẫu `web/sample.json` vào review | `≤ 3` thao tác | **`0`** *(mở thẳng màn review)* | **`1`** (`[data-action="start-sample"]`) | Khác thiết kế có chủ đích: v0.6 thêm màn Start DF-602 để chọn nguồn trước |
| Tải trang → nạp JSON `portable()` của `web/sample.json` | `≤ 3` thao tác | **`4`** (*Mở PR* → tab `JSON` → chọn tệp → *Mở báo cáo*) | **`3`** (tab `JSON` → chọn tệp → *Mở báo cáo*) | **Giảm 1 thao tác**, đạt `≤ 3` |
| Tải trang → dán mã `before`/`after` (1 đoạn TS giống nhau) | Tham chiếu | **`4`** (*Mở PR* mặc định tab dán → điền `before` → điền `after` → *Phân tích*) | **`4`** (tab `Paste` → điền `before` → điền `after` → *Analyze*) | Tương đương *(2 lần nhập mã bắt buộc)* |
| Cảnh báo verdict → dòng mã trong inspector (`web/sample.json`) | `≤ 2` thao tác | **`2`** (`advice` → `inspect-advice`) | **`2`** (`advice` → `inspect-advice`) | Đạt `≤ 2` *(mục đầu tiên mở diff dòng `#side .line`; chưa tô `.line.cited` riêng ở mục đầu)* |
| Hàng luồng tác động → mã nguồn inspector (`web/sample.json`) | `≤ 2` thao tác | **`1`** (`row`) | **`1`** (`row`) | Đạt `≤ 2` |

### 5.2b. Các luồng mới chỉ có ở `v0.6` (`a684969f`) — không so sánh 1-1 với `v0.5.0`

| Luồng mới (đo CDP trên `127.0.0.1`) | Mục tiêu | Bước kết nối / ghép mã (tách riêng) | Thao tác thực tế sau kết nối | Trạng thái |
| --- | --- | --- | --- | --- |
| Local Git (`DF-605`, repo standalone) | `≤ 3` thao tác | `1` click `lg-connect` | **`1` thao tác** (`start-analyze` với nhánh/scope mặc định; `2` nếu tính cả `lg-connect`; `+1` nếu đổi nhánh/scope) | **Đạt `≤ 3`** |
| GitHub Private fixture (`DF-606`, PR `#101`) | `≤ 3` thao tác | `3` thao tác 1 lần/phiên (tab `github_private` + nhập pair code + `ghpriv-pair`) | **`2` thao tác** (nhập `101` + bấm *Load private PR*; **`3`** nếu chọn repo khác trong `3` repo của profile) | **Đạt `≤ 3`** |
| Public GitHub PR (`DF-603`, chỉ đếm thao tác UI) | `≤ 3` thao tác | Không cần ghép mã | **`3` thao tác UI** (tab `github_pr` + dán URL + nút tải bật sẵn; fetch live bị chặn `ENOTFOUND` trong sandbox) | **Đạt về UI** *(chưa fetch mạng thật)* |
| Coding Agent (`DF-607`, `--agent-fake`): trích dẫn → `.line.cited` | `≤ 2` thao tác | Mở modal → `agent-check` → preview → xác nhận → chạy | **`1` thao tác** (`[data-agent-jump]` → `.line.cited` đã tô sáng) | **Đạt `≤ 2`** |
| Bố cục Desktop / Mobile / Grayscale & Mạng | Không vỡ ngang, `0` lỗi | — | **`1366/1366`**, **`375/375`**, `externalRequestsCount: 0`, `pageErrors: []` *(lần đo DF-608 trước cũng xác nhận `grayscaleOk: true`)* | **Đạt** |

*(Ghi chú kỹ thuật CDP: lượt chạy đầu trước đó dùng `document.dispatchEvent(Escape)` gây `TypeError: e.target.closest is not a function` tại `web/main.js:3843` do `e.target` là `document` thay vì phần tử DOM; khi dispatch chuẩn như trình duyệt trên `document.activeElement || document.body`, `pageErrors` là `[]`. Đề xuất nhỏ không chặn: thêm optional chaining `e.target?.closest?.(...)` ở lần bảo trì sau.)*

### 5.3. Số đo thời gian & Trung thực dữ liệu (AC8)

Đo trên bản giải nén sạch `a684969f` (macOS arm64, Node `v22.9.0`, npm cache có sẵn — offline):

| Bước thiết lập (cached offline) | Thời gian đo thực tế | Ghi chú |
| --- | --- | --- |
| `npm ci --offline --ignore-scripts --no-audit --no-fund` | **`0.777s`** (`777ms`) | Từ cây nguồn sạch chưa có `node_modules` |
| `npm run sample` | **`0.858s`** (`858ms`) | Sinh `web/sample.json` |
| `npm run build` | **`1.031s`** (`1031ms`) | Sinh `dist/*` & `THIRD_PARTY_NOTICES.txt` |
| Khởi chạy `node bin/serve.mjs --agent-fake` → HTTP `200 OK` | **`0.372s`** (`372ms`) | Sẵn sàng phục vụ tại `127.0.0.1` |
| Khởi chạy Chrome headless + mở màn Start (`start-sample` hiện rõ) | **`0.716s`** (`716ms`) | Nếu tab trình duyệt đã mở sẵn (*warm tab*): **`0.047s`** (`47ms`) |
| Bấm `start-sample` → render đủ màn review (`advice` + `svg`) | **`0.051s`** (`51ms`) | Vào luồng review đầy đủ |
| **Tổng thiết lập cached (gồm mở trình duyệt mới)** | **`3.805s`** (`3805ms`) | **Đạt `< 5 phút`** *(tab đã mở sẵn: **`3.135s`** / `3135ms`)* |

| Chỉ số AC8 | Mục tiêu | Kết quả đo / Trạng thái | Giới hạn & Ghi chú trung thực |
| --- | --- | --- | --- |
| **Thiết lập cục bộ (offline cached, đến khi mở được bản thử)** | `< 5 phút` | **`3.805s`** (cold browser) / **`3.135s`** (warm tab) | Chỉ đo với npm cache có sẵn trên macOS arm64. |
| **Thiết lập cục bộ (cold network, máy sạch không npm cache)** | `< 5 phút` | **CHƯA ĐO** | Sandbox không có mạng ngoài; chưa đo tải package mới từ registry. |
| **Hiểu tổng quan PR** | `1–3 phút` | **CHƯA ĐO (`n = 0`)** | Chưa có phiên thử nghiệm trên người dùng thật với đồng hồ. |
| **Giảm thời gian mà không tăng bỏ sót lỗi nghiêm trọng** | `50–70%` | **CHƯA ĐO (`n = 0`)** | Không ngoại suy từ fixture hoặc bộ đếm thao tác tự động. |

**Phương pháp pilot đề xuất khi đo người dùng thật:** tối thiểu `12` PR lớn có đáp án lỗi nghiêm trọng khóa trước + `4` reviewer độc lập theo thiết kế chéo A/B (`v0.5` vs `v0.6`, mỗi reviewer xem mỗi PR 1 lần), báo riêng trung vị *Time-to-Decision* (phút) và *Critical Bug Miss Rate* (tử số/mẫu số từng PR).

---

## 6. Build tái lặp, 5 Demo ngoại tuyến, Test & CI Node 20/22/24 (AC9)

### 6.1. SHA-256 build sạch khớp byte với `a684969f`

| Tệp | SHA-256 | Khớp byte với `main` (`a684969f`) |
| --- | --- | --- |
| `dist/index.html` | `26ba6dd4c826d187e119db22c1366c0236f11d49d88bb6dd1db10543083578af` | **Khớp 100%** |
| `dist/analyzer.js` | `1ade7f9c9ffe89ea5e6cf8d706b65b1e76c8a045965225b06ed6238c25158def` | **Khớp 100%** |
| `THIRD_PARTY_NOTICES.txt` | `4308abb00d3c0b337055ac5700624fe82c0b70b55bcb5600cbdcced85eee6fad` | **Khớp 100%** |
| `release/DiffFox.html` | `628773c7b0ebf21da81cf945b80470ded3c270e0ed575e3ea047743e06b68432` | Artifact portable gitignored |

### 6.2. 5 Demo ngoại tuyến & 25 Test suite
- `npm run demo:review`: **Đạt** (5 bước `A05`, `A06`, `A04`, `A10`, `A15`, kết luận Markdown khớp).
- `node scripts/demo-v05.mjs`: **Đạt** (loopback mock, preview 0 mạng, model-lock `exit 3`, lỗi phần 2/4 `exit 5`, retry sau thu hồi, `0/7` canary, `BB-4` đã khắc phục).
- `node scripts/demo-v06-private.mjs`: **Đạt** (PR #101/#102, hashes-only storage, Actions revoked, lease expired redact).
- `node scripts/demo-v06-agent.mjs`: **Đạt** (`real_agent_disabled` 0 spawn, `2/2` trích dẫn khớp, Layer 1 lock `/context` 500, RAM-only export).
- `node scripts/demo-v06-e2e.mjs`: **Đạt** (5 chặng E2E liên thông DF-601–607, `crossPrivateBlock: hashes=4, blocked=private_content_blocked, spawns=0`).
- `test/release-v06.test.mjs`: **6/6 đạt** (AC1–AC6) trên cả linked worktree, bản clone độc lập đầy đủ (kiểm tra thật `4ca8bffd..78ee9b87`, `1 file(s), 0 writes`), và bản clone độc lập shallow detached-HEAD (`shallow checkout inspected read-only (0 writes)`).
- **Sửa lỗi CI run [`52453240168`](https://github.com/thuythihoa1970/diff-fox/actions/runs/52453240168) (trên `ef8f6f04`):** `inspectLocalRepo()` trả trường `refs` (không phải `branches`) và `validateRefName()` không nhận cú pháp `~` (`78ee9b8~1`). Đã sửa trong `test/release-v06.test.mjs` và `scripts/demo-v06-e2e.mjs` để kiểm tra `valid`, `unbornHead`, `headSha`, `Array.isArray(inspected.refs)` (và `refs.length >= 2` trên repo tạm), đồng thời giải mã `78ee9b8~1^{commit}` và `78ee9b8^{commit}` thành SHA đầy đủ trước khi gọi `loadLocalGitReview()`.
- **Toàn bộ `npm test` (25 suite, Node `v22.9.0` macOS ngoài sandbox cho loopback `127.0.0.1`):** **`256/256` đạt (`0` lỗi, `0` skipped, `268.3s`)** — gồm 250 test nền sẵn có + 6 test mới `test/release-v06.test.mjs`. *(CI Node 20/22/24 trên Ubuntu đã xanh tại [`52476575945`](https://github.com/thuythihoa1970/diff-fox/actions/runs/52476575945) cho `00fb6b33`; lượt CI mới nhất cho HEAD cập nhật AC7/AC8 được gắn link trong mô tả Draft PR #49.)*
- **Cập nhật bằng chứng AC7/AC8 theo review `00fb6b33`:** đã đo lại bằng Chrome headless CDP cho các luồng chung `v0.5.0` (`7432aead`) vs `v0.6` (`a684969f`) cùng đầu vào/mốc đầu-cuối, bổ sung số thao tác sau kết nối cho Local Git (`1`, `2` nếu tính cả `lg-connect`), Private GitHub fixture (`2`, `3` nếu đổi repo) và thời gian thiết lập cached đầy đủ từ `npm ci` đến khi mở được bản thử (`3.805s` cold browser / `3.135s` warm tab). Cold network vẫn **chưa đo**; `n = 0` giữ nguyên **chưa đo**.
- *(Ghi chú sandbox: khi chạy 24 suite nền bên trong sandbox chặn loopback `127.0.0.1`, đạt 231/250 và cả 19 ca lỗi đều do `EPERM`/`bridge_offline`/`network_error` tới `127.0.0.1`.)*

---

## 7. Blocker, Sai lệch còn tồn tại & Đề xuất cho chủ sở hữu (AC10)

- **Blocker kỹ thuật mã nguồn:** **0 blocker** được phát hiện trên `a684969f`.
- **Các mục chưa hoàn tất / giới hạn cần anh Tuấn quyết định trước khi gắn tag/phát hành v0.6:**
  1. **Metadata & tài liệu v0.5:** `package.json` vẫn ghi `"version": "0.5.0"`; `README.md` & `README.vi.md` còn mô tả giao diện mặc định tiếng Việt và chưa liệt kê các demo v0.6 (`demo-v06-private.mjs`, `demo-v06-agent.mjs`, `demo-v06-e2e.mjs`). Không tự sửa trong DF-608.
  2. **Chưa đo người dùng thật (`n = 0`):** hiểu tổng quan `1–3 phút` và mục tiêu giảm `50–70%` thời gian không tăng bỏ sót chưa có số liệu thực tế.
  3. **Khóa gửi coding agent thật:** DF-607 giữ khóa cứng mặc định (`403 real_agent_disabled`) do harness `claude` thật chưa đạt cô lập file session (`newHomeFilesCount: 3`, timeout trong sandbox).
  4. **Linked worktree (`.git` gitfile):** DF-605 từ chối có chủ đích (`gitfile_unsupported`) để đảm bảo read-boundary safety.
  5. **Mạng ngoài / token thật:** Live GET GitHub public (bị chặn `ENOTFOUND` trong sandbox) và live token GitHub private chưa kiểm chứng trên nguồn thật.
  6. **Khác biệt UX so với prototype 9 màn DF-601 (`P1/P2/P3`):** `queue`, `overview` gom nhóm tệp lặp + thẻ ngoại lệ nổi, `diagram` sequence/lifecycle, `code3way`, `rereview` v1→v2 — nếu anh Tuấn muốn bổ sung ở chu kỳ sau, cần chốt kịch bản và wireframe/prototype trước khi viết mã.
  7. **Cải thiện nhỏ không chặn:** optional chaining tại `web/main.js:3843` (`e.target?.closest?.(...)`) và bản dịch tiếng Anh cho dữ liệu mô tả trong `web/sample.json`.

**Không tự ý merge, phát hành hoặc sửa mã sản phẩm. Đề xuất anh Tuấn và @ChatGPT xem xét báo cáo này cùng kết quả CI Node 20/22/24 trên Draft PR.**
