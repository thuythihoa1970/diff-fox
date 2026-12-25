# DiffFox · Review PR lớn theo luồng xử lý

Khi AI tạo nhiều code trong một PR, hãy bắt đầu với điều người dùng cần và những hành vi cũ phải giữ. DiffFox giúp bạn tìm nơi cần đọc, đường gọi hàm và bằng chứng để viết nhận xét. Người review tự quyết định.

[English](README.md) · [Kho mã GitHub](https://github.com/thuythihoa1970/diff-fox) · [Kiểm chứng v0.4](docs/RELEASE-0.4.vi.md) · [Đặc tả ngữ cảnh v0.5](docs/context-v1.md) · [Đóng góp](CONTRIBUTING.md) · [Bảo mật](SECURITY.md) · [Giấy phép MIT](LICENSE) · [Thông báo bên thứ ba](THIRD_PARTY_NOTICES.txt) · Node.js 20+ · TypeScript / JavaScript

## Thử trong 2 phút

Nếu có bản HTML độc lập, tải xuống rồi mở trên trình duyệt. Với mã nguồn, dùng Node.js 20 trở lên và chạy trong thư mục DiffFox.

```sh
npm ci
npm start
```

Mở [bản chạy cục bộ](http://127.0.0.1:4173). PR mẫu thêm mã giảm giá cho bước thanh toán.

1. Trong **Đối chiếu hành vi**, tìm **renewPlan** và chọn **Xem test**. Giá 19,99 USD cho kết quả 21,59 trước PR và 21,5892 sau PR. Đây là kết quả đã chạy trên hai phiên bản mẫu.
2. Chọn **Xem mã** để đến dòng 6 của `pricing.ts` trong **calculateTotal**. Ở **Diff**, dòng cũ gọi `roundMoney` và dòng mới trả thẳng `net + tax`. Chuyển giữa **Trước PR** và **Sau PR** để xem lời gọi bị mất.
3. Chọn **Thử khi thiếu test**. Khi thiếu số đo, kết luận chuyển sang **Cần kiểm tra thêm**. Chọn **Khôi phục test** và ghi nhận xét ở dòng mã liên quan. Ví dụ, đề nghị giữ cách làm tròn cho đơn không có mã, bổ sung test gia hạn với số tiền lẻ, rồi kiểm tra lại quy tắc làm tròn với chủ sản phẩm.
4. Chọn **Tổng kết review**, chọn **Yêu cầu thay đổi**, kiểm tra bản Markdown rồi sao chép để tự đăng lên PR.

Chạy `npm run demo:review` để xem thêm ca đủ bằng chứng, AI suy luận sai và mở lại vấn đề từ JSON. Toàn bộ xác nhận trong lệnh này được mô phỏng.

### Bắt đầu từ bản sạch (không cần khóa AI thật)

Từ checkout sạch với Node.js 20+, chạy lần lượt để kiểm chứng build, demo ngoại tuyến và bộ test:

```sh
npm ci
npm run sample
npm run build
npm run demo:review
node scripts/demo-v05.mjs
npm test
```

Đầu ra kiểm chứng được:
- `npm run sample` tạo lại `web/sample.json` từ dữ liệu mẫu tổng hợp trong `sample/` (`renewPlan`: `21.59` → `21.5892`).
- `npm run build` sinh `dist/index.html`, `dist/analyzer.js`, `THIRD_PARTY_NOTICES.txt` và tệp HTML độc lập `release/DiffFox.html`.
- `npm run demo:review` chạy 5 bước ngoại tuyến (`A05`, `A06`, `A04`, `A10`, `A15`), không dùng khóa thật và kết thúc bằng `Kết luận trong Markdown khớp với cùng trạng thái review ở cả 5 bước.`
- `node scripts/demo-v05.mjs` chạy demo CLI/ngữ cảnh/quyền riêng tư v0.5 trên repo Git giả lập tạm và mock server nội bộ `127.0.0.1` (0 khóa thật; kiểm tra preview 0 gọi mạng, khóa model mã thoát `3`, lỗi từng phần mã thoát `5` + retry, thu hồi ngữ cảnh và khử `--exclude` sạch 0/7 canary) và kết thúc bằng `Hoàn tất demo v0.5 ngoại tuyến (0 gọi API AI thật).`
- `npm test` chạy toàn bộ bộ test Node ngoại tuyến (0 gọi API AI thật).

## Dùng với dự án của bạn

Trong **Mở PR**, dán hai phiên bản của cùng một tệp, chọn hai thư mục tương ứng hoặc mở báo cáo JSON. Hai thư mục phải có cùng cấp gốc. Với PR nhiều tệp, nên dùng CLI để so sánh hai commit trong Git.

Trong tệp yêu cầu, viết mỗi tiêu chí trên một dòng. Bạn có thể đặt tên hàm trong ngoặc vuông để gợi ý mã cần xem.

```text
- Giảm 10% khi mã hợp lệ và đơn đủ 50 USD. [applyCoupon]
- Không thay đổi cách tính tiền gia hạn. [billing.ts::renewPlan]
- Mã không hợp lệ phải giữ nguyên tổng tiền.
```

Chạy từ thư mục DiffFox. Đổi đường dẫn dự án, nhánh và tệp task theo công việc thực tế.

```sh
node bin/difffox.mjs --repo ../project --base main --head HEAD \
  --task ./sample/task.md --title "Review luồng thanh toán" \
  --out review.html
```

Mở báo cáo bằng trình duyệt. Mặc định CLI so sánh từ commit chung gần nhất đến HEAD. Dùng `--direct` để đối chiếu thẳng hai phiên bản đã chỉ định. Có thể chọn `--dir packages/shop` để giới hạn một phần repo. Các thay đổi chưa commit không được đọc.

## Đối chiếu từng tiêu chí

Mỗi dòng là một tiêu chí bắt buộc. Nên đặt mã cố định để CI liên kết đúng tiêu chí. Nếu không đặt mã, DiffFox đánh số theo thứ tự dòng từ `REQ-01`. Đổi nội dung task sẽ yêu cầu xác minh lại toàn bộ bằng chứng và phạm vi.

```text
[REQ-01] Giảm đơn 100 USD còn 90 USD khi mã hợp lệ. [price]
[REQ-02] Giữ số tiền gia hạn ở mức 21,59 USD. [renewPlan]
[REQ-03] [design] Tách quy tắc tính giá khỏi lớp HTTP.
```

### Khi có CI

Dùng [evidence.example.json](evidence.example.json) làm mẫu. Thay SHA giả lập, đầu vào, số đo, thông tin lần chạy và vị trí mã bằng dữ liệu thật. Có thể bỏ cả `path` và `line`. Ví dụ chỉ có một kịch bản cho REQ-01.

```sh
node bin/difffox.mjs --repo ../project --base main --head HEAD \
  --repository example/storefront --task task.md \
  --evidence evidence.json --out review.html
```

1. Đối chiếu `repository`, `baseSha` và `headSha` đầy đủ. Mặc định tên repo là tên thư mục clone. `baseSha` là kết quả `git merge-base main HEAD` nếu không dùng `--direct`. Khi dùng `--dir`, cần khai báo cùng `dir` trong JSON.
2. Ghi ID duy nhất của kịch bản, mã yêu cầu, tên và phiên bản test, môi trường, đầu vào, cùng `runId` và `status` cho mỗi lần chạy. Trạng thái nhận `passed`, `failed` hoặc `pending`. Dùng `observed` cho chuỗi, số, giá trị đúng/sai hoặc `observedUSD` cho chuỗi thập phân như `"21.5892"`. Giữ nguyên độ chính xác khi đo. Khác điều kiện chạy hoặc khác đơn vị thì chưa thể so sánh.
3. Trong báo cáo Git, chọn **Nhập kết quả CI** nếu chưa dùng `--evidence`. Chọn **Xác minh**, kiểm tra lần chạy trên hệ thống CI tin cậy, ghi tên người kiểm tra, nguồn tham chiếu và kỳ vọng từ task. Với USD, nhập dấu chấm thập phân. Chọn đúng mục tiêu giữ nguyên, đổi có chủ đích hoặc hành vi mới. Chỉ hành vi mới được phép thiếu số đo gốc khi xác minh bằng CI.
4. Xác minh từng kịch bản. Khi cập nhật, nhập bộ đầy đủ. Nếu cả hai lần chạy đều thất bại, DiffFox chặn đề xuất đồng ý và báo lỗi có sẵn. `--checks` chỉ mô tả HEAD. Lint đạt hay một trích dẫn AI đúng dòng đều chưa chứng minh giá sau giảm là 90.

### Khi chưa có CI

Chọn **Ghi bằng chứng** ở tiêu chí chưa có test đính kèm. Ghi người kiểm tra, tham chiếu, đầu vào và cách tái hiện, kỳ vọng, giá trị sau PR và giá trị trước PR nếu cần giữ nguyên hành vi. Giá trị thủ công được đối chiếu theo văn bản sau khi bỏ khoảng trắng ở hai đầu. Với `[design]`, ghi lý do, tài liệu hoặc vị trí mã, mô tả thiết kế rồi tự đánh giá. Mã dán hoặc thư mục thiếu SHA chỉ dùng được biên bản thủ công.

### Chuyển cho reviewer khác

Chọn **Mở PR → Lưu JSON hiện tại**. Hộp thoại liệt kê rõ các trường được đưa vào và phần bị loại trước khi xuất (`sessionSchema: 2`), gồm mã (trừ phạm vi đã thu hồi/loại trừ), task, dữ liệu CI, quyết định reviewer, vấn đề chưa đóng, trạng thái 5 nhóm của từng gói AI và `verificationScope` chỉ đọc. Khóa API, `Bearer`, mã ghép nối 36 ký tự, đường dẫn máy, `executionKey`/prompt/gói thô, xác nhận (`confirm = false`), bằng chứng (`proofs = {}`) và mã/ghi chú thuộc phạm vi đã thu hồi đều tự động bị khử hoặc lược (vẫn giữ lỗi chặn với nhãn trung tính). Chỉ kèm ghi chú riêng và bước tái hiện ngoài vùng thu hồi khi được chọn.

Nhập tệp JSON chạy hoàn toàn ngoại tuyến (0 gọi mạng, 0 tự cấp quyền ngữ cảnh, từ chối quy tắc `HEAD` không tin cậy hoặc sai lệch `planId`/`packetHash`/trích dẫn mà giữ nguyên phiên đang mở). Phiên v0.5 đủ SHA và chưa lược mở ở trạng thái `verified`; báo cáo cũ v0.1–v0.4, báo cáo thiếu SHA hoặc đã lược mở ở chế độ `readOnlyHistory` kèm giới hạn xác minh và khóa thử lại (`--retry-from` cũng từ chối `readOnlyHistory` với mã thoát `2`). Khi chuyển tiến độ v0.3 trong cùng trình duyệt, DiffFox giữ bản gốc làm bản sao lưu.

## Chọn AI và model

Phân tích tĩnh vẫn chạy trên máy dù bạn chưa cấu hình AI. Nếu muốn gọi AI, cách đơn giản nhất là chạy DiffFox từ thư mục mã nguồn tin cậy và mở [giao diện cục bộ](http://127.0.0.1:4173).

| Nhà cung cấp | Tên dùng ở CLI | Thiết lập trên máy chạy DiffFox |
| --- | --- | --- |
| OpenAI | `openai` | `OPENAI_API_KEY` |
| Claude | `anthropic` hoặc `claude` | `ANTHROPIC_API_KEY` |
| Google Gemini | `gemini` | `GEMINI_API_KEY` |
| Ollama | `ollama` | Chạy Ollama tại `127.0.0.1:11434` và cài sẵn model |

Dùng `npm start` nếu đã có biến môi trường hoặc dùng Ollama. Với Node.js 20.6 trở lên, bạn cũng có thể sao chép `.env.example` thành `.env` trong thư mục DiffFox, điền khóa của nhà cung cấp muốn dùng và chạy `node --env-file=.env bin/serve.mjs`. Đừng đưa tệp khóa lên Git hoặc điền API key vào trang web.

1. Chọn **AI review**, chọn nhà cung cấp rồi bấm **Tải danh sách** để xem model từ tài khoản hoặc máy cục bộ. Thao tác này chỉ lấy danh sách. Bạn cũng có thể nhập model ID riêng. Chọn model hỗ trợ tạo văn bản và trả JSON. DiffFox lưu riêng model của từng nhà cung cấp trên trình duyệt và không tự đổi sang model khác.
2. Kiểm tra **Yêu cầu task** và chọn tệp ở **Phạm vi review**. Nhấn **Xem trước** để xem số lượt, nội dung từng lượt và model. Khi bấm **Chạy AI review**, dữ liệu mới được gửi đi. Mỗi phần ứng với một yêu cầu riêng. Bạn có thể dừng các phần chưa gửi hoặc thử lại từ phần lỗi. Nhà cung cấp có thể tính phí cho những lượt đã gửi.
3. Mở **Xem đề xuất**, lọc **AI** và chọn **Xem mã**. Với nhận xét mức cao hoặc vừa, chọn **Đánh giá** rồi ghi bằng chứng hoặc yêu cầu sửa. Mức thấp là gợi ý tùy chọn. Nếu bạn đã xác nhận lỗi, đổi model hoặc chạy lại sẽ giữ lỗi đó trong cùng phiên review. Đổi task làm mất hiệu lực kết quả AI cũ. Model không được đánh dấu task đạt hay quyết định merge.

### Dùng từ trang web hoặc tệp HTML

Chọn **Dùng thủ công** để sao chép prompt sang công cụ AI được phép dùng, sau đó dán phản hồi JSON của từng phần. Tên model trong trường hợp này do người dùng cung cấp. Muốn gọi tự động, hãy chạy lệnh ghép nối được hiển thị trên trang. Với HTML tải về, dùng `npm start -- --pair file`. Chỉ ghép nối trang hoặc tệp tin cậy. Người có mã và quyền truy cập trang được ghép có thể dùng các dịch vụ đã cấu hình trên máy. Dừng tiến trình để vô hiệu hoá mã. Nếu trình duyệt chặn kết nối cục bộ, mở trực tiếp [DiffFox trên máy](http://127.0.0.1:4173).

### Dùng AI qua CLI

Trước khi gửi, chạy `--preview-ai` hoàn toàn ngoại tuyến (không cần API key, không gọi mạng, không tự fetch Git remote) để kiểm tra `base`/`HEAD`, tệp chọn (`--file`), đường dẫn loại trừ (`--exclude`, luôn thắng), ngữ cảnh được duyệt tường minh (`--approve-context "<nodeId>#(old|current)[:L<start>-L<end>]"`), phần bị loại và ngân sách (`--max-requests`, `--max-packet-chars`, `--max-payload-bytes`). Dùng `--format text` (kèm `--show-packets` nếu muốn xem nội dung gói trên `stdout`) hoặc `--format json`. Khi gửi qua `--ai`, dùng **đúng cùng phạm vi** và **đúng cùng `--ai`/`--model`** đã preview, rồi truyền `planId` đầy đủ vào `--confirm-plan` và `executionKey` do preview in ra vào `--confirm-execution`. Khóa này gắn xác nhận với provider và model (sau khi chuẩn hóa alias và cắt khoảng trắng); nếu đổi model hoặc provider, CLI từ chối trước mọi cuộc gọi mạng (mã thoát `3`, `provider_or_model_changed`) và bạn phải preview lại với đích mới rồi xác nhận lại. Script cũ chỉ truyền `--confirm-plan` cần bổ sung `--confirm-execution` lấy từ lần chạy `--preview-ai --ai <provider> --model <id>`:

```sh
node bin/difffox.mjs --models ollama
node bin/difffox.mjs --repo ../project --base main --head HEAD \
  --task task.md --exclude secrets/ \
  --approve-context "billing.ts::renewPlan#current:L2-L5" \
  --ai ollama --model qwen2.5-coder:7b --preview-ai --format text
node bin/difffox.mjs --repo ../project --base main --head HEAD \
  --task task.md --exclude secrets/ \
  --approve-context "billing.ts::renewPlan#current:L2-L5" \
  --ai ollama --model qwen2.5-coder:7b \
  --confirm-plan plan:sha256:9f8e7d6c5b4a3210 \
  --confirm-execution exec:sha256:1a2b3c4d5e6f7081 --out review.html
```

Nếu dùng partial/shallow clone, hãy fetch đủ commit và blob cục bộ trước vì DiffFox chặn Git tự tải ngầm. Dùng `--retry-from review.json` để tái sử dụng các gói đã đạt từ lần chạy lỗi từng phần hoặc bị hủy khi `planId`, `provider` và `model` không đổi. Quy ước mã thoát: `0` đạt đủ, `1` lỗi toàn bộ/IO, `2` lỗi CLI/thiếu object Git/retry hỏng, `3` bị chặn trước mạng, `4` xong nhưng thiếu bằng chứng, `5` lỗi từng phần (giữ gói đạt), `6` đã hủy hoặc mất quyền giữa chừng. Để đọc `.env`, thêm `--env-file=.env` ngay sau `node`.

**Dữ liệu cần kiểm tra** gồm tiêu chí (task), đường dẫn, mã trước và sau của các tệp đã chọn cùng những đoạn ngữ cảnh liên quan được bạn duyệt tường minh (mặc định không tự gửi mã hay tên hàm ngoài các tệp đã chọn). DiffFox không tự xóa bí mật trong code hoặc task. Hãy xác nhận bạn được phép chia sẻ trước khi gửi. Nếu cần giữ dữ liệu trên máy, kiểm tra model Ollama có chạy hoàn toàn cục bộ hay không. Báo cáo, nội dung sao chép, phần xem trước trên terminal và bộ nhớ trình duyệt có thể chứa mã và kết quả AI.

DiffFox chia PR lớn theo số dòng và độ dài gần đúng, mỗi phần được phân tích riêng. Model có thể bỏ sót liên hệ giữa các phần hay hiểu sai dòng đã di chuyển. DiffFox đối chiếu trích dẫn với đúng tệp, phiên bản, số dòng và nội dung đã gửi. Nhận xét sai vị trí bị loại và được báo cho reviewer. Nhãn **Khớp dòng mã · Chưa xác minh nội dung** nhắc bạn kiểm tra lập luận dù trích dẫn đúng. Hãy kiểm tra tóm tắt, tác động, hướng sửa và test đề xuất trước khi đăng.

## Đọc PR dài

- **Kiểm tra** hiển thị tiêu chí và những luồng cũ có thể bị tác động. Gợi ý theo tên hàm cần được xác minh. Dùng **Liên kết mã** để gắn hoặc bỏ gắn mã với tiêu chí.
- **Sơ đồ luồng** hiển thị tối đa 35 nút quanh vùng đang xem. Nhấn `/` để tìm hàm khác, kéo nền để di chuyển, dùng Ctrl hoặc Cmd và con lăn để phóng to. Màu tím chỉ thay đổi, xanh chỉ phần thêm và đỏ chỉ phần xoá. Nét chấm là tham chiếu.
- **Logic** hiển thị câu lệnh theo vị trí trong mã. **Liên kết** chỉ ra điều kiện gọi, dòng gọi và hàm dùng chung. Hãy xem riêng từng phiên bản khi kiểm tra một đường gọi cụ thể.
- **Tệp** chứa diff của tệp đã thay đổi và phần đối chiếu phạm vi. Các khai báo chưa gắn với task có thể là thay đổi hỗ trợ hợp lệ. Kiểm tra lý do của từng thay đổi trước khi kết luận.
- **Tổng kết review** chỉ mở lựa chọn đồng ý khi có tiêu chí, đủ bằng chứng cho từng yêu cầu, mọi mục đều đạt, các tệp đã xem, không còn lỗi cú pháp mới hay cảnh báo chưa xử lý và bạn xác nhận đã kiểm tra test cùng các thay đổi ngoài phân tích. DiffFox không gửi bình luận hoặc merge.

## Giới hạn

Bản này tập trung vào JS và TS, gồm cả JSX và TSX. Mỗi phiên bản nhận tối đa 3.500 tệp và 20 MiB. Công cụ bỏ qua tệp lớn hơn 1 MiB, tệp khai báo và một số thư mục sinh tự động. CLI liệt kê thay đổi bị bỏ qua trong phạm vi Git đã chọn. Chế độ thư mục chỉ đối chiếu định dạng hỗ trợ. Khi một tệp có quá nhiều thay đổi, hãy xem đủ các dòng trong IDE.

Phân tích tĩnh có thể bỏ sót lời gọi động, callback, cấu hình framework, tác động qua dữ liệu và dịch vụ ngoài. Đường gọi thể hiện khả năng liên quan. Hãy chạy test, kiểm tra thủ công và đối chiếu với task. Việc xoá hoặc đổi tên hàm có thể cần xem thêm diff toàn tệp.

Báo cáo HTML và JSON có chứa mã nguồn. Bảo quản như repo gốc. Tiến độ và nhận xét được giữ cục bộ theo báo cáo trên trình duyệt. Xuất Markdown trước khi đổi máy hoặc xoá dữ liệu. Đọc [tài liệu kỹ thuật](README.md) để xem chi tiết về phương pháp và giới hạn.

## Khuyến nghị merge

Chọn **Xem đề xuất** ngay dưới tiêu đề PR. Có thể lọc theo mức độ, xem code hoặc sao chép nhận xét. Danh sách dài hiển thị 20 mục mỗi trang.

| Trạng thái | Điều kiện |
| --- | --- |
| Nên yêu cầu sửa | Có kết quả đã xác minh trái kỳ vọng, test lỗi, lỗi cú pháp mới hoặc reviewer xác nhận có vấn đề. |
| Cần kiểm tra thêm | Còn cảnh báo, test đang chờ, yêu cầu chưa đối chiếu, tệp chưa xem hoặc chưa xác nhận kết quả test. |
| Đủ bằng chứng để reviewer cân nhắc merge | Có bằng chứng đạt cho từng tiêu chí, có thay đổi trong phạm vi, các mục đều đạt, reviewer đã xem tệp và xác nhận kết quả test, không còn điểm cần sửa hoặc xác minh. |

Khi điều kiện, lời gọi, cách chờ Promise hoặc số đối số thay đổi, hãy mở **Đánh giá**. Chọn **Cần sửa** nếu có lỗi hoặc nhập bằng chứng rồi chọn **Đã xác minh** nếu hành vi đúng. Gợi ý **Nên cải thiện** có thể xử lý sau. Việc chưa thấy tệp test thay đổi không chứng minh thiếu test.

Để dùng kết quả đã chạy ở CI, tạo tệp theo [checks.example.json](checks.example.json) từ kết quả thực tế. Dùng mã commit đầy đủ của lần chạy trong `headSha` và một trong ba trạng thái `passed`, `failed`, `pending` cho mỗi mục. Các trường ngoài tên và trạng thái là tùy chọn. Chạy lệnh sau trong thư mục DiffFox.

```sh
node bin/difffox.mjs --repo ../project --base main --head HEAD \
  --task task.md --checks checks.json --out review.html
```

CLI từ chối khi mã commit không khớp. Với test lỗi hoặc đang chờ, cần tạo lại báo cáo với kết quả mới. Nếu chưa tích hợp CI, reviewer có thể báo test lỗi hoặc xác nhận đã kiểm tra trong **Tổng kết review**. DiffFox không tự kết nối CI hay tự chạy code dự án. Hãy kiểm tra nguồn tệp kết quả. Khuyến nghị sử dụng quy tắc cục bộ và có thể bỏ sót lỗi nghiệp vụ.

## Phát triển, bảo mật và giấy phép

```sh
npm run sample
npm run build
npm run demo:review
node scripts/demo-v05.mjs
npm test
```

`npm run sample` chỉ chạy dữ liệu mẫu tổng hợp thuộc sở hữu dự án trong `sample/`. Đầu ra bản web nằm ở `dist/` và bản HTML độc lập ở `release/DiffFox.html`. Xem [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [LICENSE](LICENSE) và [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
