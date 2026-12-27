# Hồ sơ chuẩn bị Codex for Open Source — DiffFox v0.5.0 (DF-516)

> **Trạng thái: TÀI LIỆU CHUẨN BỊ NỘI BỘ — CHƯA ĐĂNG LỜI MỜI, CHƯA LIÊN HỆ BÊN NGOÀI, CHƯA NỘP ĐƠN.**
> Tài liệu này tổng hợp bằng chứng thật tính đến **`2026-12-27`** (UTC) để chủ sở hữu tự rà soát và tự quyết định việc nộp hồ sơ **Codex for Open Source**. **Không** đặt ngưỡng số stars hay mốc thời gian bắt buộc, **không** tạo tương tác giả, **không** đánh đồng thử nghiệm nội bộ với người dùng thật.

## 1. Tóm tắt hiện trạng xác thực (`2026-12-27`)

- **Kho công khai:** [thuythihoa1970/diff-fox](https://github.com/thuythihoa1970/diff-fox) · Giấy phép **MIT** · tạo ngày `2026-12-16` (UTC).
- **Bản phát hành mới nhất:** [`v0.5.0`](https://github.com/thuythihoa1970/diff-fox/releases/tag/v0.5.0) tại SHA [`7432aead7e54da278050c505c97ff2c631630fa0`](https://github.com/thuythihoa1970/diff-fox/commit/7432aead7e54da278050c505c97ff2c631630fa0) (PR [#31](https://github.com/thuythihoa1970/diff-fox/pull/31), HEAD [`1e830a2ef5af222f6bfcfb231f11ff7b2f73c027`](https://github.com/thuythihoa1970/diff-fox/commit/1e830a2ef5af222f6bfcfb231f11ff7b2f73c027), phát hành `2026-12-27T10:35:04Z`), đính kèm bản chạy trình duyệt [`DiffFox.html`](https://github.com/thuythihoa1970/diff-fox/releases/download/v0.5.0/DiffFox.html) (`5.426.579` bytes).
- **Tín hiệu cộng đồng & sử dụng bên ngoài:** `0` stars, `0` forks, `0` PR/Issue từ contributor bên ngoài, `0` review comment bên thứ ba, `0` phản hồi người dùng thật đã xác minh.
- **Lịch sử kỹ thuật & bảo trì:** `74` commits trên `main` (từ `2026-12-17` đến `2026-12-27`), `16` PR đã merge (`#1`–`#31`), `15` Issue đã đóng + `1` Issue đang mở ([Issue #32](https://github.com/thuythihoa1970/diff-fox/issues/32)), CI GitHub Actions xanh `3/3` trên Node 20/22/24 ([run 52095683157](https://github.com/thuythihoa1970/diff-fox/actions/runs/52095683157)).
- **Kênh bảo mật riêng:** GitHub Private Vulnerability Reporting đã bật (`enabled: true`) theo [`SECURITY.md`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/SECURITY.md).
- **Lưu ý nhỏ về tài liệu hiện có:** Tại tag `v0.5.0`, [`SECURITY.md`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/SECURITY.md) vẫn còn câu *"chưa gắn tag / not yet tagged"* từ trước khi xuất bản release (nên cập nhật ở PR tài liệu riêng sau này, không nằm trong phạm vi DF-516).

## 2. Bảng tổng hợp bằng chứng (nguồn, ngày, vai trò maintainer, phần còn thiếu)

### 2.1. Mảng sử dụng (Usage)

| Hạng mục | Trạng thái thực tế | Nguồn (URL / SHA) | Ngày (UTC) | Vai trò maintainer / Nguồn | Phân loại | Phần còn thiếu |
| --- | --- | --- | --- | --- | --- | --- |
| Stars / Forks trên GitHub | `0` stars, `0` forks | [diff-fox](https://github.com/thuythihoa1970/diff-fox) | `2026-12-27` | Dữ liệu GitHub công khai | Người dùng ngoài | Chưa có lượt quan tâm công khai từ bên ngoài. |
| Lượt tải asset `DiffFox.html` | `downloadCount: 1` | [Release v0.5.0](https://github.com/thuythihoa1970/diff-fox/releases/tag/v0.5.0) | `2026-12-27` | Số đếm GitHub Releases (không rõ danh tính) | **Không thể quy kết** người dùng ngoài | Có thể là lượt tải kiểm tra của maintainer/tự động hóa; không tính là bằng chứng người dùng thật. |
| Đánh giá nội bộ trên 3 PR | Hoàn tất 3 ca (#17, #21, #25), chạy ngoại tuyến | [`docs/eval-v0.5-3prs.vi.md`](eval-v0.5-3prs.vi.md) | `2026-12-27` | Maintainer / dogfooding | **Demo nội bộ / Dogfooding** | Chưa có thử nghiệm trên PR của kho mã bên ngoài do bên thứ ba kiểm chứng. |
| Demo ngoại tuyến tổng hợp | `npm run demo:review` & `node scripts/demo-v05.mjs` | [`scripts/demo-v05.mjs`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/scripts/demo-v05.mjs) | `2026-12-25`–`27` | Maintainer xây dựng fixture giả lập | **Demo nội bộ** | Chỉ dùng mã nguồn giả lập tổng hợp, không thay thế phiên review thật. |
| Người dùng thật độc lập | `0` trường hợp xác thực | Chưa có nguồn | `2026-12-27` | — | Người dùng thật | Chưa có phiên dùng thử tự nguyện từ reviewer bên ngoài. |

### 2.2. Mảng phản hồi thực tế (Feedback)

| Hạng mục | Trạng thái thực tế | Nguồn (URL / SHA) | Ngày (UTC) | Vai trò maintainer / Nguồn | Phân loại | Phần còn thiếu |
| --- | --- | --- | --- | --- | --- | --- |
| Review comment trên 16 PR đã merge | `0` comment từ bên thứ ba | [PRs #1–#31](https://github.com/thuythihoa1970/diff-fox/pulls?q=is%3Apr+is%3Amerged) | `2026-12-17`–`27` | Maintainer (`phanngoctuan1990`, `thuythihoa1970`) | **Nội bộ** | Thiếu phản biện kỹ thuật/UX từ reviewer độc lập bên ngoài. |
| Issue báo lỗi từ người dùng ngoài | `0` Issue bên ngoài (16/16 Issue đều do `phanngoctuan1990` tạo) | [Issues](https://github.com/thuythihoa1970/diff-fox/issues?q=is%3Aissue) | `2026-12-18`–`27` | Maintainer nội bộ | **Nội bộ** | Chưa có báo cáo lỗi/đề xuất tính năng thực tế từ cộng đồng. |
| Phản hồi theo mẫu đồng ý ẩn danh | `0` phiếu thu thập | Mục 5 tài liệu này (mới ở dạng bản nháp) | `2026-12-27` | Chưa phát hành | Người dùng thật | Chưa được chủ sở hữu gửi lời mời hoặc thu thập phản hồi thật. |
| Báo cáo bảo mật riêng | `0` thông báo công khai (kênh riêng đã bật) | [Security Advisories](https://github.com/thuythihoa1970/diff-fox/security/advisories/new) | `2026-12-25`–`27` | Maintainer cấu hình | Hạ tầng bảo trì | Chưa có báo cáo thực tế (bình thường ở dự án mới). |

### 2.3. Mảng bảo trì & kỹ thuật (Maintenance)

| Hạng mục | Trạng thái thực tế | Nguồn (URL / SHA) | Ngày (UTC) | Vai trò maintainer | Phân loại | Phần còn thiếu |
| --- | --- | --- | --- | --- | --- | --- |
| Lịch sử commit & PR | `74` commits, `16` PR đã merge (3 định danh Git author thuộc cùng đội/maintainer) | [`7432aead`](https://github.com/thuythihoa1970/diff-fox/commit/7432aead7e54da278050c505c97ff2c631630fa0) | `2026-12-16`–`27` | Chủ sở hữu & maintainer (`thuythihoa1970`, `phanngoctuan1990`) | Bảo trì nội bộ | Thời gian hoạt động mới ~11 ngày; chưa có contributor bên ngoài. |
| CI tự động | Node 20 / 22 / 24 đều xanh `3/3` | [run 52095683157](https://github.com/thuythihoa1970/diff-fox/actions/runs/52095683157) | `2026-12-27` | GitHub Actions | Bằng chứng kỹ thuật nội bộ | Chưa có CI trên macOS/Windows runner. |
| Phát hành & artifact | Asset phát hành duy nhất là [`DiffFox.html`](https://github.com/thuythihoa1970/diff-fox/releases/download/v0.5.0/DiffFox.html) trên [Release `v0.5.0`](https://github.com/thuythihoa1970/diff-fox/releases/tag/v0.5.0); tệp thông báo bản quyền [`THIRD_PARTY_NOTICES.txt`](https://github.com/thuythihoa1970/diff-fox/blob/v0.5.0/THIRD_PARTY_NOTICES.txt) nằm trong cây mã nguồn tại tag `v0.5.0` (không phải asset phát hành) | [Release v0.5.0](https://github.com/thuythihoa1970/diff-fox/releases/tag/v0.5.0), [`THIRD_PARTY_NOTICES.txt`](https://github.com/thuythihoa1970/diff-fox/blob/v0.5.0/THIRD_PARTY_NOTICES.txt) | `2026-12-27` | Maintainer (`phanngoctuan1990`) | Bảo trì nội bộ | Chưa publish lên npm registry; `SECURITY.md` còn dòng "chưa gắn tag". |
| Tài liệu đóng góp & bảo mật | `README.md`, `README.vi.md`, `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE` (MIT) | [`CONTRIBUTING.md`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/CONTRIBUTING.md), [`SECURITY.md`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/SECURITY.md) | `2026-12-25`–`27` | Maintainer | Hạ tầng OSS | UI hiện chỉ có tiếng Việt — rào cản lớn với reviewer không đọc tiếng Việt. |
| Nghiệm thu hồi quy & báo cáo độc lập | `docs/RELEASE-0.4.vi.md`, `docs/RELEASE-0.5.vi.md`, PR #17/#19/#21/#23/#25/#27 | [`docs/RELEASE-0.5.vi.md`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/docs/RELEASE-0.5.vi.md) | `2026-12-17`–`27` | Maintainer + review nội bộ | Bảo trì nội bộ | Chưa có buổi nghiệm thu với maintainer bên ngoài; chưa kiểm chứng với AI provider thật. |

## 3. Tách biệt Demo nội bộ / Dogfooding và Người dùng thật

| Nhóm bằng chứng | Được phép nêu trong hồ sơ là gì? | **Không** được suy diễn thành gì? |
| --- | --- | --- |
| **Demo nội bộ / Dogfooding** (PR #17/#21/#25, `demo-v05.mjs`, `demo:review`, `RELEASE-0.5.vi.md`, CI 3/3) | Bằng chứng về độ chín kỹ thuật, kiểm thử tự động, ranh giới riêng tư/opt-in và năng lực tái lập ngoại tuyến của `v0.5.0`. | Không phải bằng chứng chấp nhận cộng đồng (adoption), số người dùng hoạt động, hay độ chính xác tổng quát trên mọi repo. |
| **Lượt tải asset `DiffFox.html` (`1`)** | Một lượt tải do GitHub ghi nhận tại thời điểm kiểm tra `2026-12-27`. | Không được gọi là "1 người dùng thật". |
| **Người dùng thật bên ngoài** | Hiện là **`0` trường hợp đã xác minh**. | Không được che giấu hoặc điền bằng dữ liệu mô phỏng. |

## 4. Bản nháp lời mời dùng thử (`[BẢN NHÁP — CHƯA ĐĂNG]`)

> **Lưu ý:** Chỉ là bản nháp để chủ sở hữu xem xét và tự chỉnh sửa nếu muốn đăng trong tương lai. Chưa đăng lên bất kỳ kênh nào.

### 4.1. Phiên bản tiếng Việt

> **[BẢN NHÁP — CHƯA ĐĂNG] Mời dùng thử DiffFox v0.5.0 (công cụ hỗ trợ review PR JS/TS cục bộ, miễn phí MIT)**
>
> Mình đang tìm vài anh/chị developer hoặc reviewer quan tâm tới việc **review PR JavaScript/TypeScript an toàn ngay trên máy cục bộ** để dùng thử bản `v0.5.0` ([github.com/thuythihoa1970/diff-fox](https://github.com/thuythihoa1970/diff-fox)).
>
> **DiffFox v0.5.0 làm được gì (và chưa làm được gì):**
> - Đọc Git blob cục bộ bằng TypeScript compiler (`noLib: true`), **không checkout nhánh, không cài dependency và không chạy mã của PR**.
> - Có chế độ xem trước ngoại tuyến (`--preview-ai`) và tách riêng bước xác nhận khi bật AI; **không bắt buộc dùng AI hay API key**.
> - **Giới hạn hiện tại (pre-1.0):** Giao diện và bản nháp review hiện đang là **tiếng Việt**; phân tích tĩnh chưa bao quát tốt hàm/tệp thêm mới hoàn toàn, DOM/CSS runtime hay dynamic dispatch; chưa có SLA hỗ trợ cố định (best-effort).
>
> **Cách dùng thử an toàn (0 API key, ~2 phút):**
> ```sh
> git clone https://github.com/thuythihoa1970/diff-fox.git
> cd diff-fox && git checkout v0.5.0
> npm ci && npm run build && npm run demo:review && node scripts/demo-v05.mjs
> ```
> *Lưu ý về mạng:* `npm ci` mặc định **có thể kết nối mạng để tải gói từ npm registry** nếu máy chưa có cache cục bộ (chỉ bước cài ngoại tuyến hoàn toàn khi dùng `npm ci --offline` với cache sẵn có). Sau khi cài xong, các lệnh `npm run build`, `npm run demo:review`, `node scripts/demo-v05.mjs` và CLI DiffFox chạy ngoại tuyến 100%, không cần API key.
>
> **Lưu ý riêng tư:** Không cần dùng với repo kín của công ty. Vui lòng chỉ thử trên repo công khai/mã giả lập và **không gửi kèm mã kín, token, API key, đường dẫn cục bộ hay thông tin cá nhân** nếu bạn chọn góp ý tự nguyện.

### 4.2. Phiên bản tiếng Anh ngắn

> **[DRAFT — NOT POSTED] Looking for early feedback on DiffFox v0.5.0 (local-first JS/TS PR review map, MIT)**
>
> DiffFox is a pre-1.0 local-first tool that maps pull request changes and unchanged caller paths for JavaScript/TypeScript using committed Git blobs and the TypeScript compiler — **no branch checkout, no PR code execution, and no AI key required**. Repository: https://github.com/thuythihoa1970/diff-fox (tag `v0.5.0`).
>
> **Honest limitations:** The web UI and generated review text are currently **Vietnamese-only**; static analysis can miss runtime/dynamic dispatch and new-file logic, and can flag refactor noise; maintained on a **best-effort** basis with no SLA.
>
> **Quickstart (no API key):** `npm ci && npm run build && npm run demo:review && node scripts/demo-v05.mjs` (*note:* `npm ci` may access the npm registry over the network unless packages are already cached and run with `npm ci --offline`; after install, the build, demos, and DiffFox CLI run offline with 0 API keys).
>
> Please only test with public or synthetic repos, and do not share private source code, credentials, local paths, or personal data if you choose to send optional feedback.

## 5. Mẫu thu thập phản hồi tự nguyện (có đồng ý & ẩn danh) (`[MẪU NỘI BỘ — CHƯA PHÁT HÀNH]`)

### 5.1. Cảnh báo dữ liệu cấm gửi

Vui lòng **KHÔNG** dán vào phản hồi bất kỳ nội dung nào sau đây:
- Mã nguồn kín/độc quyền hoặc đoạn diff nhạy cảm chưa được phép công khai.
- API key, token, mật khẩu, cookie, pairing code hay tệp `.env`.
- Đường dẫn thư mục cá nhân trên máy cục bộ (ví dụ thư mục người dùng hệ điều hành).
- Tên thật, email, số điện thoại hoặc thông tin định danh cá nhân (PII) của bạn hay đồng nghiệp.

### 5.2. Đồng ý tường minh (Opt-in Consent — mặc định chưa chọn)

- [ ] Tôi xác nhận phản hồi này do tôi **tự nguyện** gửi và **không chứa** mã kín, bí mật, đường dẫn cục bộ hay PII.
- [ ] Tôi đồng ý cho phép lưu giữ và tổng hợp phản hồi này ở **dạng ẩn danh** để cải thiện DiffFox.
- [ ] *(Tùy chọn)* Tôi đồng ý để maintainer trích dẫn **ý chính ẩn danh** (không kèm tên/tài khoản/repo kín) khi mô tả bằng chứng phản hồi trong hồ sơ chương trình mã nguồn mở.

*(Cơ chế rút lại: người gửi có thể yêu cầu xóa phản hồi bất kỳ lúc nào qua cùng kênh đã gửi mà không cần nêu lý do.)*

### 5.3. Câu hỏi có cấu trúc (ngắn gọn, ẩn danh)

1. **Loại dự án thử nghiệm** (chỉ chọn chung, không cần nêu tên repo kín):
   - [ ] Fixture/demo đi kèm (`npm run demo:review`, `scripts/demo-v05.mjs`)
   - [ ] Repo OSS công khai (JS / TS) · Ngôn ngữ chính: `___`
   - [ ] Repo nội bộ được phép thử cục bộ *(không mô tả mã hay tên)*
2. **Môi trường & chế độ sử dụng:**
   - Hệ điều hành (chỉ ghi Windows / macOS / Linux): `___` · Phiên bản Node.js (`20`/`22`/`24`): `___`
   - Chế độ: [ ] CLI `--out` · [ ] CLI `--preview-ai` · [ ] UI cục bộ (`npm start`) · [ ] `DiffFox.html` · [ ] Chế độ AI (tùy chọn, không nêu key)
3. **Điểm hữu ích nhất (nếu có):** `___`
4. **Tín hiệu báo nhầm (`FP`) hoặc điểm bỏ sót (`FN`) bạn gặp (mô tả khái quát, không dán mã kín):** `___`
5. **Trở ngại lớn nhất khi dùng (cài đặt, tốc độ, đọc hiểu, giao diện tiếng Việt, `--preview-ai`, ...):** `___`
6. **1 cải tiến bạn ưu tiên nhất cho bản tiếp theo:** `___`

## 6. Checklist tự rà soát cho chủ sở hữu trước khi quyết định nộp

- [ ] Rà lại [`docs/eval-v0.5-3prs.vi.md`](eval-v0.5-3prs.vi.md) và xác nhận muốn giữ nguyên 3 ca nội bộ hay bổ sung thêm ca PR công khai bên ngoài.
- [ ] Quyết định xem có cập nhật câu *"chưa gắn tag / not yet tagged"* trong [`SECURITY.md`](https://github.com/thuythihoa1970/diff-fox/blob/7432aead7e54da278050c505c97ff2c631630fa0/SECURITY.md) trước khi chia sẻ repo rộng rãi hơn hay không.
- [ ] Quyết định có tự đăng lời mời dùng thử ở mục 4 hay không (chưa có bất kỳ liên hệ bên ngoài nào được thực hiện).
- [ ] Nếu nộp hồ sơ trước khi có người dùng thật, ghi trung thực hiện trạng: `0` stars, `0` forks, `0` phản hồi ngoài, kèm bằng chứng bảo trì thật và báo cáo đánh giá nội bộ 3 PR.
- [ ] **Không** đặt ngưỡng stars hay mốc thời gian cứng để tự gây áp lực; tự quyết theo mục tiêu thật của dự án.
