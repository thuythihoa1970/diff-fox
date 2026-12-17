# DiffFox 0.4.0 · Kết quả kiểm tra phát hành

Mục tiêu của đợt này là tránh gợi ý đồng ý khi reviewer mới đọc code hoặc AI trích đúng dòng. Bản 0.4 đòi hỏi kết quả đối chiếu cho từng tiêu chí, kiểm tra các lỗi còn mở và xác nhận phạm vi của reviewer. Quyết định cuối cùng thuộc về con người.

## Dùng thử

Chạy từ thư mục gốc với Node.js 20 trở lên.

```sh
npm ci
npm run sample
npm run build
npm test
npm run demo:review
npm start
```

Trong [bản cục bộ](http://127.0.0.1:4173), chọn **Xem test** hoặc **Xem mã** tại hàng **renewPlan**. Quan sát giá trước, sau và kỳ vọng, sau đó chọn **Thử khi thiếu test** và **Khôi phục test**. Bản HTML ở `release/DiffFox.html` có bộ phân tích nhúng. Xem [hướng dẫn nhập bằng chứng](../README.vi.md) và [mẫu JSON](../evidence.example.json).

`npm run demo:review` chạy lần lượt A05, A06, A04, A10 và A15. Lệnh kiểm tra kết luận, Markdown và vấn đề sau khi nhập lại. Test gia hạn dùng số đo từ mã mẫu của dự án. Dữ liệu CI, xác nhận của reviewer và phản hồi AI trong lệnh demo là mô phỏng.

## Kết quả đối chiếu

Bản 0.3.0 có 33 test đạt. `node scripts/baseline.mjs` tái hiện ba ca mà bộ test cũ chưa chặn. Xem [kết quả gốc](../fixtures/baseline-030.json). Cả ba ca đã đánh dấu đủ checklist, xem tệp và xác nhận phạm vi.

| Ca | 0.3.0 | 0.4.0 |
| --- | --- | --- |
| Code giảm sai, thiếu test | Có thể merge | Cần kiểm tra thêm |
| Code giảm sai, chỉ có lint đạt | Có thể merge | Cần kiểm tra thêm |
| Code giảm đúng nhưng chưa có số đo | Có thể merge | Cần kiểm tra thêm |
| 100 còn 90, đã đối chiếu đầy đủ | Chưa có quy tắc theo kịch bản | Đủ bằng chứng để reviewer cân nhắc merge |

Các test cũ kiểm tra riêng cảnh báo cú pháp, ảnh hưởng và nhận xét AI đã được cấp biên bản mô phỏng ở những ca cần kết luận đủ điều kiện. A01 và A02 kiểm tra việc cho qua sai. A04 và A14 kiểm tra việc chặn nhầm. Không dùng mô hình để tạo đáp án kỳ vọng.

## DF-408 · 16 ca chấp nhận

Đối chiếu theo [backlog gốc](DiffFox-v0.4-Backlog.vi.md). Các tên tệp trong cột cuối thuộc thư mục `test/`.

| Ca | Kết quả | Quan sát | Kiểm thử |
| --- | --- | --- | --- |
| A01 | Đạt | Chưa có test hành vi, đánh dấu đủ vẫn chờ | decision.test.mjs |
| A02 | Đạt | Lint đạt không xác minh được giá | decision.test.mjs |
| A03 | Đạt | 80 khác 90, yêu cầu sửa kể cả khi trạng thái test ghi đạt | behavior.test.mjs, decision.test.mjs |
| A04 | Đạt | 100 → 90 đúng kỳ vọng, có thể cân nhắc khi đủ xác nhận | decision.test.mjs |
| A05 | Đạt | Gia hạn 21,59 → 21,5892 là hồi quy, giữ đủ số lẻ | behavior.test.mjs, session.test.mjs |
| A06 | Đạt | Bỏ test, không hiển thị số đo và không kết luận hồi quy | session.test.mjs |
| A07 | Đạt | Test lỗi ở cả hai bản vẫn chặn, ghi nhận lỗi cũ | behavior.test.mjs, decision.test.mjs |
| A08 | Đạt | Sai SHA bị từ chối, giữ phiên và tệp hợp lệ | evidence.test.mjs, git.test.mjs |
| A09 | Đạt | Nguồn chưa xác minh hoặc test đang chờ đều chưa đủ | decision.test.mjs |
| A10 | Đạt | Trích đúng mã nhưng sai phép tính, nội dung chưa xác minh | decision.test.mjs |
| A11 | Đạt | Lần chạy AI sau bỏ sót, lỗi đã xác nhận vẫn chặn | decision.test.mjs |
| A12 | Đạt | Đổi task làm mất hiệu lực xác nhận cũ | decision.test.mjs |
| A13 | Đạt | Tiến độ v0.3 được giữ, HEAD không sinh số đo gốc | session.test.mjs |
| A14 | Đạt | Biên bản đủ dữ liệu dùng được khi tắt AI | decision.test.mjs |
| A15 | Đạt | Cùng trạng thái cho cùng khuyến nghị, không ép duyệt qua Markdown | session.test.mjs, git.test.mjs |
| A16 | Đạt | Khác đầu vào, môi trường, phiên bản test, kiểu hoặc đơn vị thì chưa so sánh được | behavior.test.mjs |

## Phạm vi kiểm chứng

- Đã chạy 56/56 test trên từng phiên bản Node.js 20.20.2, 22.24.0 và 24.24.0 trong môi trường Linux cục bộ. Cài sạch rồi dựng lại cho bản web và HTML khớp từng byte. Kết quả này chưa bao gồm lần chạy trên GitHub Actions.
- Đã thử giao diện trên trình duyệt ở chiều rộng 1.348 px và trong khung 375 px. Từ hàng gia hạn, mở test hoặc dòng 6 của `pricing.ts` bằng một thao tác cho mỗi đích. Enter mở, Esc trả tiêu điểm về đúng hàng. Trong bản HTML nhúng được phục vụ cục bộ, dán hai phiên bản hàm giá, ghi biên bản 100 → 90, xem tệp và xác nhận phạm vi. Trước bước cuối, lựa chọn đồng ý vẫn khóa. Sau bước cuối, Markdown và giao diện cùng kết luận, mặc định vẫn là bình luận.
- Mỗi phiên bản được đo tự động một lần từ khi bấm đến khi đọc trạng thái giao diện. Bản cũ mở ví dụ trong 411 ms, bản mới mở test trong 335 ms. Hai thao tác mở nội dung khác nhau. Số đo chưa phản ánh tốc độ review của con người. Chưa có buổi nghiệm thu độc lập với maintainer.
- Chưa gọi model thật. Các kiểm thử OpenAI, Anthropic, Gemini và Ollama dùng phản hồi mô phỏng. Với 100 hàm gọi, phần ngữ cảnh AI trong fixture chỉ có 8. Hai biến thể xử lý làm tròn ở hàm gọi vẫn tạo cùng đầu vào AI. Cần đối chiếu đường gọi thực tế và xử lý giới hạn này ở đợt sau.
- Việc xác minh nguồn CI dựa vào reviewer. Không kiểm tra chữ ký hoặc tự chạy mã PR. Tất cả tiêu chí đều bắt buộc. Sau khi đổi task cần xác minh lại toàn bộ. Khi mở JSON trên máy khác, các lỗi chưa đóng vẫn được giữ và kết quả tích cực cần được đối chiếu lại.
