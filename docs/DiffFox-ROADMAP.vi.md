# DiffFox · Kế hoạch nâng cấp v0.3.0 → v1.0

**Trạng thái** · Đây là kế hoạch ban đầu. Xem [kết quả kiểm tra v0.4](RELEASE-0.4.vi.md) để biết phần đã triển khai và giới hạn còn lại.
**Mục tiêu** · Rút ngắn thời gian để reviewer tìm đúng thay đổi cần đọc, phát hiện hành vi sai và đưa ra quyết định có căn cứ. Quyết định đăng bình luận, yêu cầu sửa hay chấp thuận luôn thuộc về con người.

## 1. Trải nghiệm cần đạt

Khi mở PR lớn, reviewer có thể trả lời nhanh năm câu hỏi sau.

1. Hành vi nào thay đổi và thay đổi đó có chủ đích không?
2. Tiêu chí nào của task đã có bằng chứng, bị vi phạm hoặc còn bỏ ngỏ?
3. Luồng cũ nào có thể bị ảnh hưởng và ai đang sử dụng chúng?
4. Điều gì đã được kiểm chứng, điều gì do AI suy luận, phần nào chưa được phân tích?
5. Tôi cần đọc hoặc kiểm thử gì tiếp theo để quyết định?

**Màn hình mặc định** hiển thị lý do của khuyến nghị, tối đa 5 nhóm việc ưu tiên và tổng số việc còn lại. Luôn cho mở toàn bộ mục chặn. Mỗi nhóm nối được tới yêu cầu, luồng liên quan, diff đúng phiên bản, bằng chứng và thao tác xác nhận hoặc soạn nhận xét. Sơ đồ và toàn bộ file vẫn truy cập được khi cần kiểm tra sâu.

### Ví dụ màn hình đích cho PR thêm mã giảm giá

Ví dụ này mô tả cách trình bày dự kiến. Dữ liệu gia hạn lấy từ PR mẫu của DiffFox. Các hàng khác minh hoạ cách xử lý bằng chứng thiếu hoặc chỉ có suy luận.

| Câu hỏi cần quyết định | Trước PR | Sau PR | Kỳ vọng | Nguồn và kết luận | Việc tiếp theo |
| --- | --- | --- | --- | --- | --- |
| Gia hạn 19,99 USD có giữ cách làm tròn? | 21,59 | 21,5892 | 21,59 | Test mẫu cho thấy hồi quy | Mở `pricing.ts`, xem nhánh làm tròn và yêu cầu sửa |
| Đơn 100 USD có mã hợp lệ được giảm đúng 10% trước thuế? | Chưa có phép đo | Chưa có phép đo | 90 USD | Đã tìm thấy đoạn mã liên quan | Chạy hoặc đính kèm test kiểm tra giá trị |
| Mã hết hạn có bị từ chối? | Chưa rõ | Chưa rõ | Giữ nguyên giá | AI nghi ngờ thiếu bước kiểm tra | Đọc hàm xác thực và kiểm tra ca hết hạn |

Khuyến nghị cho ví dụ trên là **Nên yêu cầu sửa** vì ca gia hạn có bằng chứng cụ thể. Nếu gỡ kết quả đó và không còn lỗi đã xác nhận, trạng thái phải trở về **Cần kiểm tra thêm**. Tên hàm hoặc nhận xét của model không thay thế được kết quả thực thi.

## 2. Những vấn đề quyết định thứ tự phát triển

| Quan sát đã kiểm tra trên v0.3.0 | Hệ quả cho reviewer | Thay đổi ưu tiên |
| --- | --- | --- |
| Yêu cầu giảm 10%, mã trả `total * 0.80`. Sau khi mô phỏng đánh dấu đủ các ô, hệ thống cho phép trạng thái xanh dù không có test liên quan | Dễ nhầm hoàn tất thao tác với đáp ứng nghiệp vụ | v0.4 yêu cầu bằng chứng theo từng tiêu chí |
| Nhận xét trích đúng dòng trên nhưng khẳng định 100 còn 20 vẫn qua kiểm tra trích dẫn | Reviewer có thể tin nhầm một giải thích sai | v0.4 tách xác minh vị trí và xác minh nội dung |
| Hai phiên bản hàm gia hạn xử lý làm tròn khác nhau cho cùng dữ liệu gửi AI | Model thiếu thông tin để phân biệt tác động | v0.5 bổ sung mã hàm gọi liên quan theo phạm vi được duyệt |
| 100 hàm gọi chung một hàm bị sửa tạo 101 mục với một task. Một gói AI chỉ mang tên 8 hàm gọi khác nhau | Người đọc phải kiểm tra quá nhiều mục trong khi AI chỉ thấy một phần | v0.5 hiện rõ phạm vi và v0.6 nhóm theo nguyên nhân, hành vi và mức rủi ro |
| Tiến độ hiện gắn với dấu vân tay của cả báo cáo | Khó tiếp tục review sau một lần push | v0.7 lưu tiến độ theo PR, phiên bản và bằng chứng |

Bộ 33 test hiện có là mốc kiểm tra tương thích. Các tình huống trên là ca tái hiện kỹ thuật, chưa phải số liệu đánh giá năng lực các model hoặc hiệu suất của reviewer ngoài thực tế.

## 3. Lộ trình triển khai

Dự toán theo một kỹ sư làm toàn thời gian, có maintainer phản biện và có thể dùng dữ liệu kiểm thử từ CI. Tuần là tuần làm việc, không phải lịch phát hành cam kết. Giữ phạm vi JavaScript và TypeScript, CLI, giao diện cục bộ, HTML độc lập và bốn nhà cung cấp AI hiện tại trong giai đoạn đầu.

| Mốc | Thời gian dự kiến | Sản phẩm sử dụng được sau mốc này | Điều kiện để chuyển tiếp |
| --- | --- | --- | --- |
| **v0.4 · Bằng chứng và hành vi** | 3–4 tuần | Đọc kết quả trước và sau từ nguồn tin cậy. Đối chiếu theo task. Giải thích vì sao bị chặn và còn thiếu gì | Không có trạng thái xanh giả trong bộ ca bắt buộc. Bản web, CLI và Markdown cùng một kết luận khi nhận cùng dữ liệu và trạng thái review |
| **v0.5 · Ngữ cảnh dự án** | 2–3 tuần | Tìm hàm gọi, hàm được gọi, test liên quan và quy tắc dự án. Xem trước phần gửi AI và phần bị bỏ qua | Hai dự án làm tròn khác nhau tạo ngữ cảnh phân biệt được khi được cấp quyền. Có báo thiếu ngữ cảnh khi bị giới hạn |
| **v0.6 · Ưu tiên theo rủi ro** | 2–3 tuần | Bảng quyết định theo luồng, nhóm nguyên nhân trùng, thay đổi ngoài task và lối đi tới bằng chứng | Ca 100 hàm đồng nhất được gom nhóm. Nhánh có hành vi riêng và mọi lỗi chặn vẫn nhìn thấy được |
| **v0.7 · Review qua nhiều commit** | 2–3 tuần | So sánh với lần đã review, giữ ghi chú, hiện nội dung mới và bằng chứng đã cũ | Kịch bản A → B → C giữ kết luận còn hợp lệ, mở lại phần bị ảnh hưởng và không tự đóng lỗi đã xác nhận |
| **Thử nghiệm có đối chứng** | 1–2 tuần | So sánh thời gian, lỗi bỏ sót, cảnh báo sai và chi phí với quy trình hiện tại | Chỉ mở rộng khi đạt tiêu chí ở mục 6. Nếu chưa đạt, quay lại sửa nguyên nhân cụ thể |
| **v0.8 · GitHub và CI** | Ước lượng sau thử nghiệm | Nhập PR, test và trạng thái CI đúng commit. Tạo bản nháp tại đúng dòng. Đồng bộ người phụ trách | Phát hiện thay đổi HEAD trước khi đăng. Gửi nhận xét cần thao tác xác nhận của reviewer. Tránh tạo bình luận trùng |
| **v0.9 · Luồng nghiệp vụ** | Sau v0.8 | Sơ đồ trước và sau theo kịch bản, điều kiện, đầu ra, tác động phụ. Cho truy ngược xuống call graph | Mỗi bước có nguồn. Đường chạy đo được, đường gọi tĩnh và nhánh suy luận được phân biệt rõ |
| **v1.0 · Sẵn sàng cho nhóm** | Theo kết quả pilot | Chính sách theo repo, vai trò và quyền, lịch sử quyết định, giới hạn chi phí, quy tắc lưu và xoá dữ liệu, tài liệu triển khai | Kiểm thử nâng cấp và phục hồi, quy trình phát hành mã nguồn mở, kết quả benchmark và giới hạn đã công bố |

**Tổng dự kiến** · 9–13 tuần tới v0.7 và 1–2 tuần thử nghiệm, tức 10–15 tuần tới quyết định mở rộng. Chưa tính thời gian tuyển reviewer, chờ quyền truy cập CI hay chuẩn bị dữ liệu ngoài repo. Ghi nhận số liệu ban đầu ngay từ tuần đầu tiên.

### Cách cắt phạm vi khi thiếu người

Ưu tiên phát hành v0.4 ở chế độ cục bộ với một định dạng kết quả CI và v0.5 với ngữ cảnh được chọn thủ công. Giữ các kiểm tra về nguồn bằng chứng, phiên bản và quyền chia sẻ. Hoãn tích hợp GitLab, ngôn ngữ mới, chạy nhiều model cùng lúc, tự động đăng comment và báo cáo quản trị. Duy trì chọn model riêng theo provider trong phần thiết lập.

## 4. Những quyết định kỹ thuật cần thống nhất

### v0.4 · Thay đổi ý nghĩa của trạng thái

| Trạng thái | Điều kiện | Hành động |
| --- | --- | --- |
| **Nên yêu cầu sửa** | Có lỗi đã được reviewer xác nhận, test bắt buộc thất bại đáng tin cậy trên HEAD, vi phạm kỳ vọng đã xác minh hoặc lỗi cú pháp mới | Nêu nguyên nhân, bằng chứng, phạm vi và cách tái hiện. Tách lỗi đã có từ trước khỏi lỗi phát sinh do PR |
| **Cần kiểm tra thêm** | Thiếu hoặc mâu thuẫn bằng chứng, sai phiên bản, còn yêu cầu bắt buộc chưa rõ, phát hiện đáng kể chưa xử lý hay phạm vi quan trọng chưa kiểm tra | Nêu chính xác dữ liệu hoặc quyết định còn thiếu. Cho phép ghi nhận đã xem nhưng giữ trạng thái mở |
| **Đủ bằng chứng để reviewer cân nhắc merge** | Mọi tiêu chí bắt buộc có bằng chứng phù hợp, kiểm tra bắt buộc đạt, không còn lỗi chặn, reviewer xác nhận phạm vi và tác động | Mở lựa chọn tạo bản nháp đồng ý. Luôn hiển thị phiên bản và giới hạn của kết luận |

Thứ tự ưu tiên từ trên xuống. Độ nghiêm trọng AI gán chỉ ảnh hưởng thứ tự đọc. AI không tự đánh dấu tiêu chí đạt, tự bác bỏ phát hiện hay tự ký duyệt. Với tiêu chí có thể kiểm thử, dùng kết quả đo được hoặc biên bản tái hiện có đầu vào, kỳ vọng, kết quả và phiên bản. Tiêu chí thiết kế cần lý do cụ thể và tham chiếu tới mã hoặc tài liệu. Ô xác nhận chung luôn thiếu giá trị chứng minh cho một tiêu chí riêng.

### v0.5 · Mở rộng ngữ cảnh có kiểm soát

- Dùng đồ thị và chỉ mục ký hiệu hiện có để lấy luồng vào, đoạn triển khai của hàm gọi, điều kiện, kiểu dữ liệu, test và quy tắc có liên quan. Bắt đầu bằng một phạm vi cục bộ, mở rộng nếu cần.
- Sắp xếp theo tiêu chí, mức ảnh hưởng và tính khác biệt của nhánh. Gom các đoạn cùng luồng vào cùng lượt nếu đủ chỗ. Đánh dấu phụ thuộc xuyên lượt chưa được kiểm tra.
- Liệt kê ba tập riêng biệt gồm phần phát hiện được, phần đã phân tích và phần còn thiếu. Thể hiện giới hạn token, số lượt, file bị loại, lý do và lựa chọn mở rộng phạm vi.
- Mặc định giữ code trên máy. Phần mở rộng sang file chưa chọn cần được duyệt trước khi gửi. Tôn trọng đường dẫn bị loại, không gửi khóa hay ghi chú riêng. Đọc quy tắc repo từ phiên bản được maintainer tin cậy.
- Giữ bộ kiểm tra trích dẫn, lưu nguồn và model của nhận xét. Nếu dữ liệu chỉ đủ cho giả thuyết, hiển thị câu hỏi cần xác minh cùng ca kiểm thử đề xuất.

### v0.6 · Giảm số quyết định lặp lại

- Xếp trước các lỗi có bằng chứng, kế đến là hành vi quan trọng chưa được kiểm chứng, thay đổi ngoài task và cuối cùng là cải thiện tùy chọn. Hiện lý do xếp hạng.
- Nhóm theo nguyên nhân gốc, điều kiện và kỳ vọng chung. Chỉ xác nhận theo nhóm khi bằng chứng bao phủ cả nhóm. Tách ngoại lệ, cho phép mở mọi luồng con. Duy trì khả năng xem từng file.
- Tách phạm vi đã xem khỏi bằng chứng nghiệp vụ. Số file đã mở và phần trăm checklist chỉ dùng để điều hướng. Cho reviewer quyết định từng việc quan trọng và ghi lý do cho ngoại lệ.
- Giữ một đường đi ngắn từ tóm tắt đến dòng mã, test, luồng cũ và bản nháp comment. Đưa cấu hình provider ra khỏi luồng đọc chính.

### v0.7 · Tiếp tục từ lần review gần nhất

- Nhận diện phiên bằng repo và PR. Gắn quyết định với task, ký hiệu, đoạn mã, phụ thuộc, kết quả test và cặp phiên bản. Hỗ trợ xuất và nhập phiên cục bộ.
- Khi có commit mới, phân loại thành mới, còn tồn tại, cần xác minh lại, đã có bằng chứng sửa và đã đóng bởi người review. Kết luận cũ có thể được giữ làm lịch sử.
- Khi hàm dùng chung, yêu cầu, phiên bản gốc hay quy tắc thay đổi, tính lại các mục phụ thuộc. Không tái sử dụng kết quả CI của HEAD cũ như bằng chứng cho HEAD mới. Khi không xác định được liên hệ, đưa mục về chờ xem lại.
- Theo dõi riêng ghi chú và quyết định. Nếu đổi tên file hoặc rebase làm mất vị trí bình luận, giữ nội dung và cho gắn lại thủ công.

## 5. Phát hành an toàn cho người dùng hiện tại

1. Tách dữ liệu phân tích, bằng chứng và trạng thái reviewer. Dùng chung một bộ quy tắc kết luận cho CLI, web và Markdown. Lưu phiên bản schema cùng báo cáo.
2. Mở báo cáo v0.1–v0.3 ở chế độ tương thích. Giữ lại ghi chú và các lỗi đã xác nhận. Trường bằng chứng thiếu được ghi là chưa rõ. Cho xuất bản sao trước khi chuyển đổi dữ liệu cục bộ.
3. Thử nghiệm trên bộ PR mẫu do dự án kiểm soát. Không tự thực thi code từ PR của người đóng góp. Nhập kết quả từ CI độc lập, lưu nguồn và độ tin cậy của nguồn.
4. Chạy song song bộ quy tắc cũ và mới trên fixture, giải thích mọi chênh lệch. Nếu phát hiện trạng thái xanh sai, vô hiệu hóa đề xuất chấp thuận cho phạm vi bị lỗi và vẫn cho xem diff, ghi chú, xuất nhận xét.
5. Mỗi phiên bản phải chạy được khi tắt AI. Giữ tùy chọn model riêng của OpenAI, Claude, Gemini và Ollama. Không phụ thuộc vào một API trả phí để chạy test của dự án.

## 6. Đo xem công cụ có thật sự giảm tải hay không

Các ngưỡng sau là **mục tiêu thử nghiệm đề xuất**, chưa phải kết quả đo được. Chốt trước khi chạy thử và dùng cùng một bộ tiêu chí cho các phiên bản.

| Chỉ số | Cách đo | Điều kiện đề xuất |
| --- | --- | --- |
| Trạng thái xanh sai | Số ca được gợi ý chấp thuận dù còn lỗi chặn đã biết, thiếu bằng chứng bắt buộc hoặc sai SHA | 0 trong bộ ca bắt buộc, báo cả mẫu số |
| Thời gian tới quyết định có lý do | Trung vị thời gian chủ động từ mở PR tới bản nháp có dẫn chứng, tính cả thời gian đọc nhận xét AI | Giảm ít nhất 25% so với quy trình thường dùng |
| Bỏ sót lỗi nghiêm trọng | Số lỗi quan trọng trong đáp án chuẩn mà reviewer bỏ sót trên tổng số lỗi quan trọng | Không tăng so với nhóm đối chứng. Xem lại riêng từng ca bỏ sót |
| Cảnh báo sai cần xử lý | Số nhận xét bắt buộc bị hai người đánh giá độc lập kết luận sai trên tổng số nhận xét bắt buộc đã phân xử | Không quá 20%. Tách các ca chưa phân xử |
| Review sau lần push | Thời gian xem lại cùng loại thay đổi, phần đánh giá còn hiệu lực bị yêu cầu làm lại và số lỗi còn tồn tại bị đóng nhầm | Giảm ít nhất 30% thời gian. Không đóng nhầm lỗi đã xác nhận trong bộ ca bắt buộc |
| Phạm vi và chi phí AI | Luồng đã phát hiện, luồng đã gửi, phần bị lược, lượt gọi và chi phí đo được theo model | Hiển thị mọi phần bị lược. Không vượt giới hạn đã duyệt. Thiếu dữ liệu giá phải ghi chưa biết |

**Thiết kế pilot** · Chọn tối thiểu 12 PR đã có đáp án do maintainer chốt, gồm thay đổi đúng, hồi quy, đổi hành vi có chủ đích và nhiều lần push. Mời ít nhất 4 reviewer. Phân luân phiên mỗi PR cho hai người khác nhau với hai quy trình. Mỗi người xem một PR tối đa một lần để tránh nhớ đáp án. Cân bằng độ khó và kinh nghiệm, ghi cả thời gian chờ riêng. Chạy bộ ca kỹ thuật trên v0.3.0 làm mốc và đánh giá riêng khi bật hoặc tắt AI. Dùng dự án được phép chia sẻ cho thử nghiệm model thật.

Pilot nhỏ giúp quyết định có nên đầu tư tiếp. Công bố cả số ca, phiên bản model, giới hạn và trường hợp thất bại. Không ngoại suy tỷ lệ từ vài PR mẫu sang mọi dự án.

## 7. Ba việc bắt đầu ngay trong tuần đầu

- [ ] Maintainer chốt các hành vi bắt buộc, ca có chủ đích và tiêu chí chấp thuận thủ công cho PR mẫu.
- [ ] Contributor viết test tái hiện trạng thái xanh thiếu bằng chứng, nhận xét AI trích đúng nhưng giải thích sai và ca gia hạn mất làm tròn. Lưu số liệu chạy trên v0.3.0.
- [ ] Nhóm thống nhất định dạng dữ liệu, viết bộ đọc tương thích và dựng một màn hình từ ca gia hạn. Kiểm tra xem reviewer có thể đi từ khuyến nghị tới dòng mã và bằng chứng hay không.

Chi tiết công việc, phụ thuộc, dữ liệu mẫu và kiểm thử của đợt đầu nằm trong [backlog v0.4](DiffFox-v0.4-Backlog.vi.md).
