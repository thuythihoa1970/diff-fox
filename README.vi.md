# DiffFox · Review PR lớn theo luồng xử lý

Khi AI tạo nhiều code trong một PR, hãy bắt đầu với điều người dùng cần và những hành vi cũ phải giữ. DiffFox giúp bạn tìm nơi cần đọc, đường gọi hàm và bằng chứng để viết nhận xét. Người review tự quyết định.

## Thử trong 2 phút

Nếu có bản HTML độc lập, tải xuống rồi mở trên trình duyệt. Với mã nguồn, dùng Node.js 20 trở lên và chạy trong thư mục DiffFox.

```sh
npm ci
npm start
```

Mở [bản chạy cục bộ](http://127.0.0.1:4173). PR mẫu thêm mã giảm giá cho bước thanh toán.

1. Vào **Luồng có thể bị ảnh hưởng** và chọn **renewPlan**. Giá 19,99 USD cho kết quả 21,59 trước PR và 21,5892 sau PR. Đây là kết quả đã chạy trên hai phiên bản mẫu.
2. Chọn **calculateTotal** ngay trong đường gọi. Ở **Diff**, dòng cũ gọi `roundMoney` và dòng mới trả thẳng `net + tax`. Chuyển giữa **Trước PR** và **Sau PR** để xem lời gọi bị mất.
3. Nhấn vào dòng bị xoá, viết nhận xét và chọn **Có vấn đề**. Ví dụ, đề nghị giữ cách làm tròn cho đơn không có mã, bổ sung test gia hạn với số tiền lẻ, rồi kiểm tra lại quy tắc làm tròn với chủ sản phẩm.
4. Chọn **Tổng kết review**, chọn **Yêu cầu thay đổi**, kiểm tra bản Markdown rồi sao chép để tự đăng lên PR.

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

## Chọn AI và model trong bản 0.3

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

Thay đường dẫn, nhánh, task và model theo dự án. Lệnh dưới chỉ hiển thị nội dung dự kiến. Bỏ `--preview-ai` để gửi và tạo báo cáo. CLI dùng mọi tệp thay đổi thuộc phạm vi phân tích. Mặc định tối đa 5 lượt. Nếu cần, giới hạn bằng `--dir` hoặc đổi `--max-requests N`. Để đọc `.env`, thêm `--env-file=.env` ngay sau `node`.

```sh
node bin/difffox.mjs --models ollama
node bin/difffox.mjs --repo ../project --base main --head HEAD \
  --task task.md --ai ollama --model qwen2.5-coder:7b \
  --preview-ai --out review.html
```

**Dữ liệu cần kiểm tra** gồm task, đường dẫn, mã trước và sau của các tệp đã chọn cùng tên một số hàm gọi liên quan, kể cả tên hàm ngoài các tệp đã chọn. DiffFox không tự xóa bí mật trong code hoặc task. Hãy xác nhận bạn được phép chia sẻ trước khi gửi. Nếu cần giữ dữ liệu trên máy, kiểm tra model Ollama có chạy hoàn toàn cục bộ hay không. Báo cáo, nội dung sao chép, phần xem trước trên terminal và bộ nhớ trình duyệt có thể chứa mã và kết quả AI.

DiffFox chia PR lớn theo số dòng và độ dài gần đúng, mỗi phần được phân tích riêng. Model có thể bỏ sót liên hệ giữa các phần hay hiểu sai dòng đã di chuyển. DiffFox đối chiếu trích dẫn với đúng tệp, phiên bản, số dòng và nội dung đã gửi. Nhận xét sai vị trí bị loại và được báo cho reviewer. Trích dẫn đúng vẫn có thể đi kèm kết luận sai. Hãy kiểm tra tóm tắt, tác động, hướng sửa và test đề xuất trước khi đăng.

## Đọc PR dài

- **Kiểm tra** hiển thị tiêu chí và những luồng cũ có thể bị tác động. Gợi ý theo tên hàm cần được xác minh. Dùng **Liên kết mã** để gắn hoặc bỏ gắn mã với tiêu chí.
- **Sơ đồ luồng** hiển thị tối đa 35 nút quanh vùng đang xem. Nhấn `/` để tìm hàm khác, kéo nền để di chuyển, dùng Ctrl hoặc Cmd và con lăn để phóng to. Màu tím chỉ thay đổi, xanh chỉ phần thêm và đỏ chỉ phần xoá. Nét chấm là tham chiếu.
- **Logic** hiển thị câu lệnh theo vị trí trong mã. **Liên kết** chỉ ra điều kiện gọi, dòng gọi và hàm dùng chung. Hãy xem riêng từng phiên bản khi kiểm tra một đường gọi cụ thể.
- **Tệp** chứa diff của tệp đã thay đổi và phần đối chiếu phạm vi. Các khai báo chưa gắn với task có thể là thay đổi hỗ trợ hợp lệ. Kiểm tra lý do của từng thay đổi trước khi kết luận.
- **Tổng kết review** chỉ mở lựa chọn đồng ý khi có tiêu chí, mọi mục đều đạt, các tệp đã xem, không còn lỗi cú pháp mới hay cảnh báo chưa xử lý và bạn xác nhận đã kiểm tra test cùng các thay đổi ngoài phân tích. DiffFox không gửi bình luận hoặc merge.

## Giới hạn

Bản này tập trung vào JS và TS, gồm cả JSX và TSX. Mỗi phiên bản nhận tối đa 3.500 tệp và 20 MiB. Công cụ bỏ qua tệp lớn hơn 1 MiB, tệp khai báo và một số thư mục sinh tự động. CLI liệt kê thay đổi bị bỏ qua trong phạm vi Git đã chọn. Chế độ thư mục chỉ đối chiếu định dạng hỗ trợ. Khi một tệp có quá nhiều thay đổi, hãy xem đủ các dòng trong IDE.

Phân tích tĩnh có thể bỏ sót lời gọi động, callback, cấu hình framework, tác động qua dữ liệu và dịch vụ ngoài. Đường gọi thể hiện khả năng liên quan. Hãy chạy test, kiểm tra thủ công và đối chiếu với task. Việc xoá hoặc đổi tên hàm có thể cần xem thêm diff toàn tệp.

Báo cáo HTML và JSON có chứa mã nguồn. Bảo quản như repo gốc. Tiến độ và nhận xét được giữ cục bộ theo báo cáo trên trình duyệt. Xuất Markdown trước khi đổi máy hoặc xoá dữ liệu. Đọc [tài liệu kỹ thuật](README.md) để xem chi tiết về phương pháp và giới hạn.

## Khuyến nghị merge

Chọn **Xem đề xuất** ngay dưới tiêu đề PR. Có thể lọc theo mức độ, xem code hoặc sao chép nhận xét. Danh sách dài hiển thị 20 mục mỗi trang.

| Trạng thái | Điều kiện |
| --- | --- |
| Nên yêu cầu sửa | Có test lỗi, lỗi cú pháp mới hoặc reviewer xác nhận có vấn đề. |
| Cần kiểm tra thêm | Còn cảnh báo, test đang chờ, yêu cầu chưa đối chiếu, tệp chưa xem hoặc chưa xác nhận kết quả test. |
| Có thể merge | Có task và thay đổi trong phạm vi, các mục đều đạt, reviewer đã xem tệp và xác nhận kết quả test, không còn điểm cần sửa hoặc xác minh. |

Khi điều kiện, lời gọi, cách chờ Promise hoặc số đối số thay đổi, hãy mở **Đánh giá**. Chọn **Cần sửa** nếu có lỗi hoặc nhập bằng chứng rồi chọn **Đã xác minh** nếu hành vi đúng. Gợi ý **Nên cải thiện** có thể xử lý sau. Việc chưa thấy tệp test thay đổi không chứng minh thiếu test.

Để dùng kết quả đã chạy ở CI, tạo tệp theo [checks.example.json](checks.example.json) từ kết quả thực tế. Dùng mã commit đầy đủ của lần chạy trong `headSha` và một trong ba trạng thái `passed`, `failed`, `pending` cho mỗi mục. Các trường ngoài tên và trạng thái là tùy chọn. Chạy lệnh sau trong thư mục DiffFox.

```sh
node bin/difffox.mjs --repo ../project --base main --head HEAD \
  --task task.md --checks checks.json --out review.html
```

CLI từ chối khi mã commit không khớp. Với test lỗi hoặc đang chờ, cần tạo lại báo cáo với kết quả mới. Nếu chưa tích hợp CI, reviewer có thể báo test lỗi hoặc xác nhận đã kiểm tra trong **Tổng kết review**. DiffFox không tự kết nối CI hay tự chạy code dự án. Hãy kiểm tra nguồn tệp kết quả. Khuyến nghị sử dụng quy tắc cục bộ và có thể bỏ sót lỗi nghiệp vụ.
