# DiffFox v0.4 · Backlog triển khai và kiểm thử

> Tài liệu này lưu kế hoạch ban đầu. Xem [kết quả DF-401 đến DF-408](RELEASE-0.4.vi.md) cho từng ca chấp nhận.

**Mục tiêu phát hành** · Mở một PR, chọn một yêu cầu, xem hành vi trước và sau, biết bằng chứng còn thiếu rồi tạo nhận xét có căn cứ. Reviewer có thể hoàn thành quy trình này khi tắt AI.

**Phạm vi** · CLI, báo cáo JSON, web, HTML độc lập và Markdown. Tiếp tục dùng Node.js, JavaScript, TypeScript và các adapter AI hiện có. Tận dụng kết quả từ CI do maintainer kiểm soát. Chưa chạy mã PR tự động, chưa đăng lên GitHub và chưa cần máy chủ lưu trữ chung.

**Dự toán** · 15–20 ngày công cho một kỹ sư đã quen mã nguồn, tương đương 3–4 tuần với 5 ngày làm việc mỗi tuần. Mỗi việc gồm mã, test và hướng dẫn tương ứng. Các đường dẫn bên dưới tính từ thư mục gốc repo. Tên module mới và định dạng v2 là đề xuất để thảo luận trước khi lập trình.

## 1. Thứ tự mở pull request

| Mã | Phạm vi một PR | Ngày công | Phụ thuộc | Phụ trách đề xuất |
| --- | --- | --- | --- | --- |
| DF-401 | Đóng băng ca lỗi và số liệu trước nâng cấp | 2 | Có thể bắt đầu | Maintainer và QA |
| DF-402 | Đọc bằng chứng có phiên bản và nguồn gốc | 2–3 | DF-401 | Core, CLI |
| DF-403 | So sánh hành vi theo từng kịch bản | 2–3 | DF-402 | Core |
| DF-404 | Liên kết tiêu chí, kiểm thử và quyết định | 2–3 | DF-403 | Core và maintainer |
| DF-405 | Tách nhận xét AI khỏi trạng thái kiểm chứng | 2 | DF-404 | AI và core |
| DF-406 | Màn hình quyết định và đường dẫn tới chứng cứ | 2–3 | DF-404, DF-405 | Giao diện |
| DF-407 | Báo cáo nhất quán, nhập lại và chuyển đổi dữ liệu | 1–2 | DF-406 | CLI và giao diện |
| DF-408 | Kiểm tra phát hành và demo với maintainer | 2 | DF-407 | QA và maintainer |

Mỗi dòng là một PR dự kiến. Tên vai trò chỉ thể hiện chuyên môn cần có. Nếu một người thực hiện toàn bộ thì đi theo thứ tự trên. Maintainer chốt quy tắc nghiệp vụ và đánh giá kết quả độc lập khi có thể.

## 2. Tiêu chí hoàn tất cho từng PR

### DF-401 · Tạo bộ ca tái hiện

**Vị trí** · `test/advice.test.mjs`, `test/ai.test.mjs`, `test/analyze.test.mjs`, `test/git.test.mjs` và thư mục fixture mới trong `test/`.

- [ ] Chạy lại 33 test của v0.3.0. Ghi nhận phiên bản và kết quả. Lưu riêng hành vi hiện tại và kỳ vọng mới, tránh biến lỗi cũ thành điều kiện phải giữ.
- [ ] Tạo ca giảm giá sai, mất bước làm tròn, đổi kết quả có chủ đích và nhận xét AI sai lập luận. Thêm biến thể thiếu bằng chứng, sai SHA, test không liên quan và nguồn chưa xác minh.
- [ ] Lưu hai ca làm tròn ở hàm gọi khác nhau và ca 100 hàm cho v0.5–v0.6. Ở v0.4 chỉ yêu cầu không khẳng định đã xem toàn bộ khi chưa đủ dữ liệu.
- [ ] Đo số thao tác và thời gian để tìm bằng chứng của ca gia hạn theo quy trình cũ. Tách số liệu dùng thử khỏi kết quả test tự động.

**Nghiệm thu** · Có thể chỉ ra chính xác khi nào v0.3.0 đề xuất chấp thuận thiếu bằng chứng. Mỗi ca có đầu vào, đáp án và lý do. CI không cần khóa API. Test hồi quy mới phải thành công trước khi phát hành.

### DF-402 · Nhập dữ liệu theo đúng phiên bản

**Vị trí** · `bin/difffox.mjs`, `src/advice.mjs`, `web/main.js` và module mới `src/evidence.mjs`.

- [ ] Thêm tùy chọn CLI dự kiến `--evidence` cùng luồng nhập JSON tương ứng trên giao diện. Duy trì `--checks` hiện tại và kiểm tra HEAD.
- [ ] Đối chiếu mã repo, SHA gốc thực sự được dùng trong phân tích, HEAD, định danh kịch bản, phiên bản test, dữ liệu đầu vào và môi trường. Kiểm tra nhóm tiêu chí và ID trùng. Gắn cờ dữ liệu sai phạm vi.
- [ ] Tách nguồn xác thực khỏi thông tin mà file tự khai báo. Một tệp có chuỗi `ci` hoặc đúng SHA chưa đủ để xác minh nguồn. Giai đoạn cục bộ yêu cầu reviewer đối chiếu nguồn và ghi tham chiếu lần chạy.
- [ ] Với văn bản dán và thư mục thiếu SHA, dùng dấu vân tay nội dung cho biên bản thủ công. Không ghép kết quả CI của repo khác vào ảnh chụp cục bộ chưa đối chiếu được.

**Nghiệm thu** · Sai phiên bản hoặc thiếu nguồn tạo thông báo có lý do và không đóng tiêu chí. Một file nhập lỗi không ghi đè phiên hợp lệ trước đó. Dữ liệu từ PR không tự đặt chính sách kiểm tra bắt buộc.

### DF-403 · So sánh hành vi trước và sau

**Vị trí** · Module mới `src/behavior.mjs`, dữ liệu mẫu trong `scripts/sample.mjs` và test tương ứng.

- [ ] Ghép các lần đo theo ID kịch bản và điều kiện so sánh. Dùng dữ liệu cùng đầu vào, phiên bản test và môi trường tương thích. Nếu thiếu một phía thì ghi rõ phía thiếu.
- [ ] Phân biệt tiêu chí giữ nguyên hành vi, tiêu chí thay đổi có chủ đích và chức năng mới chưa có ở bản gốc. Ưu tiên kỳ vọng do maintainer duyệt.
- [ ] Nếu cả hai phiên bản đều sai, hiển thị lỗi có sẵn. Nếu chỉ HEAD sai trong điều kiện tương đương, hiển thị hồi quy. Chênh lệch có chủ đích đạt kỳ vọng là thay đổi hợp lệ.
- [ ] Dùng so sánh rõ ràng theo kiểu dữ liệu. Với tiền, dùng số nguyên theo đơn vị nhỏ nhất hoặc chuỗi thập phân với quy tắc làm tròn do task quy định. Không tự làm tròn mất sai số trước khi so sánh.

**Nghiệm thu** · Ca gia hạn hiển thị 21,59 so với 21,5892. Ca bổ sung giảm giá đúng 10% trên đầu vào 100 chấp nhận kết quả 90. Thiếu bản gốc không được gọi là hồi quy đã xác nhận.

### DF-404 · Áp dụng cùng một quy tắc khuyến nghị

**Vị trí** · `src/review.mjs`, `src/advice.mjs`, `src/coverage.mjs`.

- [ ] Mỗi tiêu chí có ID ổn định, mô tả, loại kỳ vọng, mức bắt buộc và liên kết đến bằng chứng. Giữ đầu vào task mỗi dòng một tiêu chí. Khi thay đổi nội dung, yêu cầu đánh giá lại phần liên quan.
- [ ] Đưa trạng thái nghiệp vụ về ba nhóm gồm đạt, vi phạm và chưa đủ bằng chứng. Phân biệt liên kết mã với bằng chứng hành vi. Một test lint đạt không chứng minh công thức giá đúng.
- [ ] Với kiểm tra thủ công, lưu người ghi nhận, thời điểm, phiên bản, cách tái hiện, kỳ vọng, kết quả quan sát và tham chiếu. Với tiêu chí thiết kế, ghi lý do và tài liệu hoặc vị trí mã.
- [ ] Sửa `assess()` để trả cả lý do và bước tiếp theo. Lỗi chặn ưu tiên hơn thiếu bằng chứng. Khi không có yêu cầu hoặc chưa có thay đổi thuộc phạm vi hỗ trợ, giữ kết luận chờ kiểm tra.
- [ ] Giữ yêu cầu xác nhận phạm vi của con người. Không dùng số file đã xem hoặc nút đánh dấu chung để chứng minh hành vi.

**Nghiệm thu** · Không thể bật đề xuất đồng ý bằng cách đánh dấu toàn bộ checklist cho ca thiếu test phù hợp. Trường hợp đủ bằng chứng và đủ điều kiện xác nhận vẫn được phép tạo bản nháp đồng ý.

### DF-405 · Phân biệt trích dẫn và nhận định AI

**Vị trí** · `src/ai.mjs`, `web/ai.js`, `web/advice.js` và `test/ai.test.mjs`.

- [ ] Ghi riêng ba thông tin gồm nguồn nhận xét, trích dẫn khớp hay không và tình trạng xác minh lập luận. Nhãn mặc định với nhận xét hợp lệ là **Khớp dòng mã · Chưa xác minh nội dung**.
- [ ] Giữ kiểm tra tên file, phiên bản, dòng và đoạn trích. Ghi số nhận xét bị loại và phần chưa được phân tích. Không đưa kết quả dở dang thành đánh giá hoàn chỉnh.
- [ ] Không cho nhận xét AI thay đổi trạng thái test hoặc tự xác nhận tiêu chí đạt. Khi AI mâu thuẫn với kết quả đo, đưa bằng chứng đo được và nhận xét ra đối chiếu.
- [ ] Giữ lỗi mà reviewer đã xác nhận khi chạy lại hoặc đổi model. Duy trì lựa chọn riêng từng provider, chế độ nhập thủ công và xem trước nội dung gửi đi.

**Nghiệm thu** · Nhận xét trích đúng `total * 0.80` nhưng nói 100 còn 20 được gắn nhãn chưa xác minh. Không tự tuyên bố phát hiện được mọi lỗi toán học trong câu trả lời của model.

### DF-406 · Ưu tiên màn hình ra quyết định

**Vị trí** · `web/main.js`, `web/advice.js`, `web/style.css`. Tái sử dụng `web/graph.js`.

- [ ] Hiển thị trên cùng khuyến nghị, lý do chính, bằng chứng còn thiếu và phiên bản đang review. Bên dưới là bảng kịch bản trước, sau, kỳ vọng, nguồn và hành động.
- [ ] Từ một hàng, cho mở ngay test, diff hoặc hàm liên quan và quay lại đúng ngữ cảnh. Có đường dẫn tới checklist và sơ đồ hiện tại.
- [ ] Hiển thị rõ trường hợp không có CI, chỉ có AI, file bị bỏ qua, sai SHA, chưa xác thực nguồn, test đang chạy và dữ liệu mâu thuẫn. Luôn có chữ mô tả bên cạnh màu sắc.
- [ ] Thử trên laptop và màn hình hẹp. Kiểm tra thao tác bàn phím, đọc đoạn mã dài và khả năng trở về vị trí trước khi mở chi tiết.

**Nghiệm thu** · Từ hàng gia hạn, reviewer mở được dòng mã và bằng chứng bằng tối đa hai thao tác cho mỗi đích. Khi bỏ kết quả test khỏi PR mẫu, lý do chờ xác minh thay thế kết luận đã có hồi quy.

### DF-407 · Giữ nhất quán giữa các đầu ra

**Vị trí** · `bin/difffox.mjs`, `src/review.mjs`, `web/main.js`, `scripts/build.mjs`.

- [ ] Dùng cùng hàm tính kết luận cho CLI, web, HTML độc lập và xuất Markdown. Chỉ so sánh kết luận khi dữ liệu và trạng thái xác nhận của reviewer tương đương.
- [ ] Bản nháp có task, phiên bản, nguyên nhân, vị trí chứng cứ, phần chưa rõ và quyết định của reviewer. Không xuất khóa hoặc ghi chú riêng khi chưa được chọn.
- [ ] Đọc JSON cũ, phân biệt kết quả HEAD với bằng chứng trước và sau. Giữ bản sao tiến độ trước khi chuyển đổi. Không tự chuyển một dấu tích cũ thành bằng chứng mới.
- [ ] Nếu không tìm lại được nguồn hoặc phiên bản sau khi nhập, yêu cầu xác minh lại. Không âm thầm xoá ghi chú và lỗi đã xác nhận.

**Nghiệm thu** · Nhập lại báo cáo sau khi xuất không làm biến mất vấn đề. Báo cáo thiếu bằng chứng không sinh bản nháp approve, kể cả khi gọi trực tiếp hàm xuất Markdown.

### DF-408 · Kiểm tra phát hành

**Vị trí** · `test/`, `README.md`, `README.vi.md`, `CONTRIBUTING.md` và bộ mẫu.

- [ ] Chạy cài đặt sạch, dựng lại mẫu của chính dự án, build, test tự động và kiểm thử thủ công trên bản cục bộ lẫn HTML độc lập. Giữ tương thích với các phiên bản Node trong CI hiện tại.
- [ ] So sánh kết quả mới và cũ. Với test cũ có kỳ vọng thay đổi có chủ đích, ghi rõ lý do và thêm ca đối chứng cho cả hai trường hợp chặn nhầm và cho qua nhầm.
- [ ] Demo ba tình huống cho maintainer gồm sai nghiệp vụ có bằng chứng, thiếu bằng chứng và thay đổi hợp lệ đã xác nhận. Lưu kết quả đạt hoặc chưa đạt cho từng ca bên dưới.
- [ ] Cập nhật hướng dẫn nhập bằng chứng và giới hạn của AI. Nêu rõ model nào đã kiểm tra thực tế và phần nào mới dùng mô phỏng. Nếu phát hiện đề xuất xanh sai, dừng phát hành chức năng đó cho tới khi sửa và có test hồi quy.

**Nghiệm thu** · Tất cả ca bắt buộc đạt. Không có lỗi chặn chưa xử lý, không mất tiến độ cũ, không phát sinh yêu cầu gọi AI mặc định.

## 3. Hợp đồng dữ liệu tối thiểu đề xuất

Ví dụ dưới dùng SHA giả lập và cùng một kịch bản có hai lần chạy. Kỳ vọng và mức bắt buộc lấy từ task đã được maintainer đồng ý. File mô tả quan sát. Xác minh nguồn, quyết định và ghi chú của reviewer được lưu riêng.

```json
{
  "schema": 2,
  "repository": "example/storefront",
  "baseSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "headSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "scenarios": [
    {
      "id": "renewal-no-coupon",
      "requirementId": "REQ-03",
      "testId": "billing.renewal.rounding",
      "testRevision": "fixture-v1",
      "environment": "node-22-fixture",
      "input": { "monthlyPriceUSD": "19.99" },
      "base": { "runId": "sample-base-01", "observedUSD": "21.59", "status": "passed" },
      "head": { "runId": "sample-head-01", "observedUSD": "21.5892", "status": "failed" }
    }
  ]
}
```

Trong ví dụ này, REQ-03 yêu cầu giữ cách làm tròn đến hai chữ số thập phân và giá trị kỳ vọng 21,59 USD. Nếu hai lần chạy được xác minh, kết luận là hồi quy ở luồng gia hạn. Nếu chỉ có tệp JSON tự khai báo, trạng thái nguồn vẫn chờ xác minh.

## 4. Bộ ca chấp nhận bắt buộc

Các ca độc lập. Nếu không nêu ngoại lệ, giả định những tiêu chí khác đã đạt, reviewer đã xác nhận phạm vi, nguồn đáng tin cậy và dữ liệu đúng phiên bản. Khi chưa đủ điều kiện thì kết luận chờ kiểm tra phải nêu chính xác điều còn thiếu.

| ID | Dữ liệu thử | Kết quả bắt buộc |
| --- | --- | --- |
| A01 | Task giảm 10%, code nhân 0,80, không có test, đã đánh dấu đủ ô | Cần kiểm tra thêm, thiếu bằng chứng giá sau giảm |
| A02 | Như A01 nhưng CI chỉ có lint đạt | Vẫn cần kiểm tra thêm |
| A03 | Đầu vào 100, kỳ vọng 90, đo được 80 trên HEAD | Nên yêu cầu sửa, hiện chênh lệch và đúng tiêu chí |
| A04 | Giá từ 100 còn 90 theo yêu cầu mới, test đúng phiên bản | Thay đổi hợp lệ, đủ điều kiện cân nhắc merge |
| A05 | Gia hạn trước 21,59, sau 21,5892, yêu cầu giữ 21,59 | Nên yêu cầu sửa, xác nhận hồi quy |
| A06 | Gỡ kết quả thực thi khỏi A05, chỉ có diff và đường gọi | Cần kiểm tra thêm, không bịa số đo |
| A07 | Một test bắt buộc thất bại ở cả hai phiên bản | Chặn do test bắt buộc, ghi lỗi có sẵn, chưa quy cho PR |
| A08 | File kết quả đúng tên test nhưng sai HEAD | Từ chối gắn vào phiên hiện tại và giữ dữ liệu trước khi nhập |
| A09 | Đúng SHA nhưng chưa xác minh nguồn hoặc test bắt buộc đang chờ | Cần kiểm tra thêm, chỉ rõ trạng thái |
| A10 | AI trích đúng mã, khẳng định sai kết quả tính toán | Khớp vị trí, nội dung chưa xác minh, không cấp trạng thái đạt |
| A11 | AI lần sau bỏ qua lỗi reviewer đã xác nhận | Giữ lỗi chặn tới khi người có trách nhiệm xử lý |
| A12 | Yêu cầu đổi sau khi đã xác nhận, code giữ nguyên | Mở lại tiêu chí bị ảnh hưởng và yêu cầu kiểm tra bằng chứng |
| A13 | Nhập báo cáo v0.3 chỉ có kết quả HEAD | Đọc được báo cáo, không dựng kết quả trước PR |
| A14 | Tắt AI và có biên bản tái hiện đầy đủ, đạt kỳ vọng | Cho phép cân nhắc merge nếu chính sách chấp nhận biên bản |
| A15 | Cùng dữ liệu và cùng trạng thái reviewer trên các đầu ra | Cùng mức khuyến nghị và cùng lý do cốt lõi |
| A16 | Hai lần chạy dùng đầu vào hoặc môi trường không tương thích | Đánh dấu không so sánh được, không kết luận hồi quy từ chênh lệch |

## 5. Thứ tự demo cuối đợt

1. Mở ca A05, đi từ kết luận tới dòng mã và kết quả test.
2. Gỡ bằng chứng, xác nhận giao diện chuyển sang A06 và cho biết cần chạy gì.
3. Chuyển sang A04, xem lý do chấp nhận thay đổi có chủ đích.
4. Mở A10, xác nhận lời giải thích sai vẫn cần con người kiểm tra.
5. Xuất Markdown và nhập lại JSON, đối chiếu với A15.

**Quyết định sau demo** · Nếu A01, A02 hoặc A09 có thể chuyển xanh chỉ bằng thao tác đánh dấu, giữ v0.4 ở trạng thái thử nghiệm. Sau khi tất cả tiêu chí đạt, chuyển sang v0.5 với hai fixture khác hành vi nhưng từng tạo cùng dữ liệu gửi AI.
