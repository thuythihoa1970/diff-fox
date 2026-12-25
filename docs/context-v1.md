# DiffFox · Hợp đồng dữ liệu ngữ cảnh `context-v1` (DF-501)

> **Trạng thái tài liệu & ranh giới kiểm chứng.** Đây là đặc tả hợp đồng dữ liệu chuẩn v1 cho các đầu việc `DF-502` đến `DF-508`. Mọi ví dụ JSON dưới đây là **ví dụ đặc tả** đã được kiểm chứng cú pháp, khóa định danh, công thức đếm và đối chiếu khớp từng dòng mã nguồn với `fixtures/context.mjs` (không dùng chứng minh cho hành vi runtime của `DF-503`/`DF-504`). Các ca nghiệm thu runtime `B02`, `B03` và `B06` hiện có trạng thái **chưa chạy** (chờ triển khai ở `DF-503` và `DF-504`).

---

## 1. Giao diện hàm chuẩn cho v0.5

| Hàm | Trách nhiệm | Mạng / AI |
| --- | --- | --- |
| `collectContext(report, selection)` | Thu thập ứng viên ngữ cảnh cục bộ từ `report` (không đọc thêm tệp ngoài `report` và nguồn được cấp quyền), gắn lý do liên quan, khóa `snippetId`, phạm vi dòng `1-based inclusive` và tham chiếu luồng `entryId`. | Chỉ chạy trên máy (`localOnly: true`) |
| `planReview(report, task, selection, limits)` | Áp lọc quyền và ngân sách theo 2 pha; trả về `packets[]` chỉ chứa phần mã được duyệt kèm `manifest` và `summary` đầy đủ. Dừng trước mạng (`packets: []`) nếu vượt ngân sách hoặc không hợp lệ. | Chỉ lập kế hoạch (`0` lượt gọi mạng) |

### Cấu trúc chuẩn các đối tượng vào / ra

- **`selection`**:
  - `changedPaths: string[]` — Danh sách tệp thay đổi được reviewer chọn gửi.
  - `excludedPaths: string[]` — Đường dẫn bị loại vĩnh viễn bởi reviewer; **luôn thắng** mọi lựa chọn chồng chéo.
  - `approvedContexts: ApprovedContext[]` — Mặc định `[]`. Mỗi phần tử phải khóa đủ `{ id, nodeId, path, side, span, sourceVersion, contentHash }`.
  - `taskVersion: string` — Dấu vân tay/phiên bản task hiện tại (đổi task làm mất hiệu lực phê duyệt cũ).
  - `trustedRulesSource: string | null` — Chỉ nhận quy tắc từ nguồn được maintainer tin cậy, **không** nhận quy tắc lấy từ nhánh PR (`HEAD`).
- **`limits`**:
  - `maxPacketChars: number` (mặc định `20000` UTF-16 code units), `maxPayloadBytes: number` (mặc định `44000` UTF-8 bytes), `maxRequests: number`.
  - `tokenEstimate`: bắt buộc gắn `isEstimate: true`; nếu thiếu bảng giá model bắt buộc đặt `costUSD: null` và `costStatus: "unknown"`.
- **`packets[]`**: Chỉ chứa `task`, `part`, `total`, `files` (tệp thay đổi được duyệt) và `context` (đoạn ngữ cảnh đã duyệt, kèm `id`, `nodeId`, `path`, `side`, `span`, `sourceRefs`, `lines`). **Không bao giờ** chứa `manifest`, ghi chú riêng, khóa bí mật, đường dẫn bị loại hay tên/thân hàm chưa duyệt.
- **`manifest`**: Bảng nội bộ theo phiên bản (`localOnly: true`), giữ mọi ứng viên đã phát hiện (cả `planned`, `omitted` và `blocked`) để reviewer kiểm tra phần bị loại và lý do.
- **`result`**: Gắn với `repo`, `baseSha`/`headSha` (hoặc `localFingerprint`), `taskVersion`, `selection`, `limits`, `plannerVersion: "context-v1"`, `provider`, `model`, `planStatus`, `deliveryStatus`, và neo trích dẫn từng phát hiện vào đúng `part`, `side`, `line` có thật trong gói.

---

## 2. Khóa định danh, chuẩn dòng & quy tắc lấy nguồn từ `reportNode[side]`

1. **Định danh điểm vào (`entryId`)**: Luôn lấy trực tiếp `impact.id` (hoặc `node.id` từ `src/analyze.mjs`, ví dụ `billing.ts::A.price` và `billing.ts::A.price@2`). **Không** dựng khóa từ `node.name` vì getter và setter cùng lớp có cùng `name` (`A.price`) và cùng số dòng.
2. **Khóa đoạn đầy đủ (`snippetId`)**: Bắt buộc gồm đủ 3 thành phần **`(nodeId, side, span)`** theo định dạng:
   - `<nodeId>#<side>:L<startLine>-L<endLine>` (bổ sung `:C<startCol>-C<endCol>` khi có tọa độ cột).
   - **Không rút gọn** khóa đoạn thành `(entryId, side)` vì cùng một `(nodeId, side)` có thể có nhiều khoảng dòng khác nhau.
   - Khi đọc trực tiếp từ `report.nodes` chưa lưu `startCol`/`endCol` (`src/analyze.mjs#L106-L117`), đặt `span.startCol = null`, `span.endCol = null`, `span.excerptMode = "node_code"`.
3. **Chuẩn số dòng**: `1-based inclusive` (`startLine >= 1`, `endLine >= startLine`). Với `reportNode[side]`, `endLine = line + code.replace(/\r\n/g, '\n').split('\n').length - 1`.
4. **Đọc đúng phía từ `reportNode[side]` (`src/analyze.mjs#L348-L354`)**:
   - Mỗi phần tử trong `report.nodes` chỉ có `{ id, name, path, kind, test, old, current, state }`; không có `reportNode.code`.
   - Phải đọc `sideNode = reportNode?.[side]` (`side` thuộc `"old" | "current"`), lấy `sideNode?.code` và `sideNode?.line` của đúng phía đó; tuyệt đối **không** đọc `reportNode.code`.
5. **Khóa phê duyệt fail-closed**:
   - Một đoạn chỉ hợp lệ để đóng gói khi khớp đủ 7 trường với `approvedContexts`: `id` (`snippetId`), `nodeId`, `path`, `side`, `span`, `sourceVersion` (`baseSha` cho `old`, `headSha` cho `current`, hoặc `snapshotHash` nếu thiếu SHA) và `contentHash` (`sha256` của `sideNode.code` hoặc nội dung đúng `span`).
   - Đổi nội dung trên cùng số dòng (lệch `contentHash`) hoặc đổi phía (`current` ↔ `old`) đều làm mất hiệu lực quyền duyệt cũ (`planStatus: "omitted"`, `reason: "not_approved"`).
6. **Quy tắc thiếu nguồn (`missing_source`) & cấm fallback**:
   - Nếu thiếu `reportNode`, thiếu `sideNode`, `code` rỗng, thiếu `line`, hoặc hai khai báo cùng dòng không tách riêng được đoạn đã duyệt → đặt `planStatus: "omitted"`, `reason: "missing_source"` kèm `missingDetail`.
   - **Cấm** lấy sang phía kia (`old` ↔ `current`), **cấm** cắt nguyên dòng từ `report.files` (tránh rò khai báo chưa duyệt cùng dòng như setter), và **cấm** tự đọc thêm tệp ngoài `report` (ví dụ `types.ts::Money` khi `renewPlan(x: Money)` vắng mặt khỏi `report.nodes`).
7. **Gộp hiển thị hai phía không đổi**: Hai phía `old` và `current` của cùng `nodeId` chỉ được dùng chung một khối nội dung trong `packet.context` khi khớp đủ 4 điều kiện: (a) cùng `contentHash`, (b) cùng `span`, (c) `rewired !== true`, và (d) **cả hai phía đều được duyệt**. Khi gộp, `sourceRefs` vẫn phải liệt kê tường minh cả hai `{ snippetId, side, sourceVersion, contentHash }`, và `entryId` luôn chỉ đếm `1` lần.

---

## 3. Quy ước đếm 2 cấp & quy tắc B08 (2 pha)

### 3.1. Tách riêng đơn vị đếm và bất biến

- **`summary.entries`**: Đếm theo `entryId` duy nhất, tách riêng `product` (`test: false`) và `test` (`test: true`). Cùng một hàm có hai phía hoặc nhiều khoảng dòng vẫn chỉ là `1` điểm vào.
- **`summary.snippets`**: Đếm theo khóa đoạn đầy đủ `snippetId` (`(nodeId, side, span)`).
- **`summary.requests`**: Đếm số lượt gửi thực tế (`required`, `planned`, `maxAllowed`, `byDeliveryStatus`).
- Cả `entries.product`, `entries.test` và `snippets` đều phải thỏa độc lập bất biến loại trừ nhau:

```text
discovered = planned + omitted + blocked
```

### 3.2. Quy tắc nhóm theo `entryId` trước

Khi tổng hợp `summary.entries` từ danh sách đoạn của từng `entryId`:
1. Nếu kế hoạch sẵn sàng (`planStatus === "ready"`) và `entryId` có **ít nhất 1 đoạn `planned`** → tính **`1 planned`** cho `entryId` đó, đồng thời ghi rõ các phía/khoảng chưa gửi vào `omittedSides` / `omittedSnippets` (Pha 1) và `blockedSnippets` (`budget_exceeded`, Pha 2 B08.b) nếu có.
2. Nếu không có đoạn `planned` nào và có **ít nhất 1 đoạn `blocked`** → tính **`1 blocked`** (vẫn ghi rõ phía/khoảng `omitted` nếu có).
3. Nếu mọi đoạn của `entryId` đều `omitted` → tính **`1 omitted`**.

> *Ví dụ chuẩn (2 `entryId`, getter và setter đều có cả 2 phía)*: `(getter, current)` là `planned`, `(getter, old)` là `omitted`, `(setter, current)` là `omitted`, `(setter, old)` là `omitted` → **`entries.product`**: `2` phát hiện, **`1 planned`**, **`1 omitted`**, `0 blocked`; **`snippets`**: `4` đoạn (`1 planned`, `3 omitted`, `0 blocked`).

### 3.3. Quy tắc B08 (2 pha: phân biệt chặn ngân sách với loại do quyền)

- **Pha 1 — Lọc quyền và nguồn**: Mọi đoạn chưa được duyệt (`not_approved`), sai phía/phiên bản/hash, nằm trong `excludedPaths` (`excluded_path`), hoặc `missing_source` đều bị chốt ngay **`omitted`**. Chỉ các đoạn hợp lệ qua Pha 1 mới đi tiếp vào tập ứng viên đóng gói.
- **Pha 2 — Kiểm tra ngân sách (B07 & B08.a/B08.b, giữ nguyên enum đóng §4)**:
  - **Chặn cứng kích thước gói (`B07`)**: Nếu vỏ gói hoặc bất kỳ 1 dòng không tách được (trong tệp thay đổi chính hoặc ngữ cảnh phụ đã duyệt) vượt `maxPacketChars` / `maxPayloadBytes` → `planStatus: "blocked"`, `blockedBeforeNetwork: true`, `blockReason: "packet_budget_exceeded"`, `packets: []`, CLI exit `3`, `0` mạng. Không tự lược ngữ cảnh phụ để che lỗi vượt cỡ gói.
  - **B08.a — Thay đổi chính vượt giới hạn lượt (`primaryRequests > maxRequests`)**: Đóng gói riêng các tệp thay đổi chính để đo `limits.primaryRequests`. Nếu `primaryRequests > maxRequests` → `planStatus: "blocked"`, `blockedBeforeNetwork: true`, `blockReason: "max_requests_exceeded"`, `packets: []`, CLI exit `3`, `0` mạng. Báo rõ `primaryRequests`, `requiredRequests`, `maxRequests` và hướng dẫn thu hẹp bằng cờ CLI hợp lệ (`--file`, `--dir`, `--exclude`, `--selection`; chỉ nhắc `--max-requests` như lựa chọn chủ động, không tự bỏ thay đổi chính hay tự tăng giới hạn).
    - Chỉ các đoạn đã qua Pha 1 chuyển sang **`blocked`** (`reason: "budget_exceeded"`).
    - Mọi đoạn đã loại ở Pha 1 **giữ nguyên `omitted`** (tuyệt đối không chuyển thành `blocked`).
  - **B08.b — Thay đổi chính vừa lượt, chỉ ngữ cảnh phụ gây vượt (`primaryRequests <= maxRequests < requiredRequests`)**: Giữ nguyên 100% tệp thay đổi chính (`planned`) và chọn **tiền tố dài nhất** của `contextUnits` theo đúng thứ tự ưu tiên ổn định (gồm ngoại lệ B05.a) bằng tìm kiếm nhị phân sao cho gói `<= maxRequests` (không greedy-skip). Đóng gói lại và đo lại `plannedRequests`, ký tự UTF-16, byte UTF-8, `tokenEstimate` và `crossPacketDependencies` trực tiếp từ `packets[]` cuối.
    - Các đoạn ngữ cảnh phụ nằm ngoài tiền tố được giữ ghi **`blocked`** (`reason: "budget_exceeded"`, `packetParts: []`).
    - Mọi đoạn đã loại ở Pha 1 **giữ nguyên `omitted`** (kể cả khi tăng `maxRequests`).
    - Kế hoạch trả `planStatus: "ready"`, `blockedBeforeNetwork: false`, `blockReason: null` (`hasPartialScope: true`, lượt chạy mang `complete: false`). Không tự gửi; mọi thay đổi ngân sách, phạm vi lược hoặc thu hồi đều đổi `planId`/`executionKey` làm xác nhận cũ và retry cũ hết hiệu lực (`0` gọi mạng).
  - Khi tăng `maxRequests`, chỉ các mục `blocked` được mở khóa; các mục `omitted` do quyền/nguồn vẫn bị giữ nguyên ở máy.

---

## 4. Từ điển đóng (`Enums`)

- **`ExclusionReason`** (chỉ dùng cho đoạn `omitted` hoặc `blocked`):
  - `not_approved` (chưa duyệt hoặc sai phiên bản/`contentHash`/`side`)
  - `excluded_path` (nằm trong `excludedPaths` hoặc `ignored()`)
  - `missing_source` (thiếu nguồn hợp lệ)
  - `budget_exceeded` (chỉ áp dụng khi qua Pha 1 nhưng bị chặn ở Pha 2)
  - `outside_selection` (nằm ngoài phạm vi `changedPaths`/luồng đang xem xét)
- **`MissingSourceDetail`** (bắt buộc khi `reason === "missing_source"`):
  - `not_in_report_nodes` | `deleted_in_side` | `inseparable_same_line` | `skipped_by_analyzer` | `invalid_side` | `span_out_of_bounds`
- **`PlanStatus`**: `ready` | `blocked`
- **`SnippetPlanStatus`**: `planned` | `omitted` | `blocked`
- **`DeliveryStatus`**:
  - `not_sent` (chưa gửi trước khi gọi mạng)
  - `cancelled_before_send` (người dùng hủy sau preview trước khi gửi)
  - `aborted_in_flight` (ngắt kết nối giữa chừng khi đang truyền)
  - `transport_unknown` (lỗi truyền tải không rõ phía dịch vụ đã nhận hay chưa)
  - `sent_no_valid_result` (đã gửi nhưng phản hồi lỗi/không đạt kiểm tra trích dẫn)
  - `completed_valid` (đã nhận đủ phần và qua kiểm tra trích dẫn)
  - `copied_manual` (reviewer sao chép prompt thủ công)
  - `imported_manual` (reviewer dán phản hồi thủ công, không tuyên bố đã gửi qua dịch vụ)
  - `unknown_legacy` (báo cáo nhập từ phiên bản v0.1–v0.4 không có thông tin truyền)

---

## 5. Ranh giới dữ liệu chỉ ở máy vs dữ liệu gửi ra ngoài

| Thành phần | Chỉ ở máy (`localOnly`) | Có thể vào `packets[]` | Ghi chú bảo mật |
| --- | --- | --- | --- |
| `manifest`, `omitted` / `blocked` items | Có | **Không** | Không lộ tên tệp, tên hàm hay thân hàm bị loại |
| `excludedPaths`, `ignored()` files | Có | **Không** | Luật `excludedPaths` thắng lựa chọn chồng chéo |
| `privateNotes`, API keys, `.env` | Có | **Không** | Không nhúng vào payload hoặc prompt thủ công |
| Quy tắc trong nhánh PR (`HEAD`) | Có (chưa tin cậy) | **Không** | Không tự nới quyền chọn ngữ cảnh |
| `task`, `files` & `context` đã duyệt | Có (preview trước) | **Có** | Chỉ chứa mã đúng phía, đúng dòng đã duyệt |

---

## 6. Bảy ví dụ JSON đặc tả hợp lệ (khớp `fixtures/context.mjs`)

### Ví dụ 1 · `collectContext` + `selection` + `limits`

```json
{
  "contextSchema": 1,
  "plannerVersion": "context-v1",
  "localOnly": true,
  "selection": {
    "changedPaths": ["pricing.ts"],
    "excludedPaths": ["secrets/internal.ts", "vendor/thirdparty.ts"],
    "approvedContexts": [
      {
        "id": "billing.ts::renewPlan#current:L2-L5",
        "nodeId": "billing.ts::renewPlan",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 2, "endLine": 5, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "contentHash": "sha256:69b55d52b6d6af8c"
      }
    ],
    "taskVersion": "task:v1:rounding",
    "trustedRulesSource": "local-config"
  },
  "limits": {
    "maxPacketChars": 20000,
    "maxPayloadBytes": 44000,
    "maxRequests": 5,
    "tokenEstimate": {
      "method": "heuristic_chars_div_4",
      "estimatedInputTokens": 420,
      "isEstimate": true,
      "costUSD": null,
      "costStatus": "unknown"
    }
  }
}
```

### Ví dụ 2 · Đặc tả `B02`: Cặp gói `direct` và `rounded` khi duyệt `billing.ts::renewPlan`

```json
{
  "specCase": "B02",
  "runtimeStatus": "not_executed_pending_df503_df504",
  "directPacket": {
    "part": 1,
    "total": 1,
    "requirements": ["Giữ làm tròn hai chữ số khi gia hạn gói."],
    "files": [
      {
        "path": "pricing.ts",
        "old": [
          [1, "export function calculateTotal(x: number): number {"],
          [2, "  const taxed = x * 1.08;"],
          [3, "  return Math.round(taxed * 100) / 100;"],
          [4, "}"]
        ],
        "current": [
          [1, "export function calculateTotal(x: number): number {"],
          [2, "  const taxed = x * 1.08;"],
          [3, "  return taxed;"],
          [4, "}"]
        ]
      }
    ],
    "context": [
      {
        "id": "billing.ts::renewPlan#current:L2-L5",
        "nodeId": "billing.ts::renewPlan",
        "kind": "caller",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 2, "endLine": 5, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceRefs": [
          {
            "snippetId": "billing.ts::renewPlan#current:L2-L5",
            "side": "current",
            "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "contentHash": "sha256:69b55d52b6d6af8c"
          }
        ],
        "lines": [
          [2, "export function renewPlan(x: number): number {"],
          [3, "  const raw = calculateTotal(x);"],
          [4, "  return raw;"],
          [5, "}"]
        ]
      }
    ]
  },
  "roundedPacket": {
    "part": 1,
    "total": 1,
    "requirements": ["Giữ làm tròn hai chữ số khi gia hạn gói."],
    "files": [
      {
        "path": "pricing.ts",
        "old": [
          [1, "export function calculateTotal(x: number): number {"],
          [2, "  const taxed = x * 1.08;"],
          [3, "  return Math.round(taxed * 100) / 100;"],
          [4, "}"]
        ],
        "current": [
          [1, "export function calculateTotal(x: number): number {"],
          [2, "  const taxed = x * 1.08;"],
          [3, "  return taxed;"],
          [4, "}"]
        ]
      }
    ],
    "context": [
      {
        "id": "billing.ts::renewPlan#current:L2-L5",
        "nodeId": "billing.ts::renewPlan",
        "kind": "caller",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 2, "endLine": 5, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceRefs": [
          {
            "snippetId": "billing.ts::renewPlan#current:L2-L5",
            "side": "current",
            "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "contentHash": "sha256:1adedfa1296c5188"
          }
        ],
        "lines": [
          [2, "export function renewPlan(x: number): number {"],
          [3, "  const raw = calculateTotal(x);"],
          [4, "  return Math.round(raw * 100) / 100;"],
          [5, "}"]
        ]
      }
    ]
  }
}
```

### Ví dụ 3 · Đặc tả `B03`: Từ chối hàm gọi (vắng mặt trong gói gửi, chỉ rõ ở `manifest`)

```json
{
  "specCase": "B03",
  "runtimeStatus": "not_executed_pending_df503_df504",
  "planStatus": "ready",
  "packet": {
    "part": 1,
    "total": 1,
    "requirements": ["Giữ làm tròn hai chữ số khi gia hạn gói."],
    "files": [
      {
        "path": "pricing.ts",
        "old": [
          [1, "export function calculateTotal(x: number): number {"],
          [2, "  const taxed = x * 1.08;"],
          [3, "  return Math.round(taxed * 100) / 100;"],
          [4, "}"]
        ],
        "current": [
          [1, "export function calculateTotal(x: number): number {"],
          [2, "  const taxed = x * 1.08;"],
          [3, "  return taxed;"],
          [4, "}"]
        ]
      }
    ],
    "context": []
  },
  "localManifest": {
    "localOnly": true,
    "items": [
      {
        "id": "billing.ts::renewPlan#current:L2-L5",
        "entryId": "billing.ts::renewPlan",
        "nodeId": "billing.ts::renewPlan",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 2, "endLine": 5, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "planStatus": "omitted",
        "reason": "not_approved",
        "packetParts": [],
        "deliveryStatus": "not_sent"
      }
    ]
  }
}
```

### Ví dụ 4 · P1 + P2: Getter/setter cùng dòng (đủ 2 `entryId`, 4 đoạn; chỉ duyệt getter `current`)

```json
{
  "contextSchema": 1,
  "plannerVersion": "context-v1",
  "planStatus": "ready",
  "selection": {
    "changedPaths": ["pricing.ts"],
    "excludedPaths": [],
    "approvedContexts": [
      {
        "id": "billing.ts::A.price#current:L2-L2",
        "nodeId": "billing.ts::A.price",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 2, "endLine": 2, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "contentHash": "sha256:f71f286859044874"
      }
    ]
  },
  "packetExcerptExample": {
    "part": 1,
    "total": 1,
    "context": [
      {
        "id": "billing.ts::A.price#current:L2-L2",
        "nodeId": "billing.ts::A.price",
        "kind": "caller",
        "path": "billing.ts",
        "side": "current",
        "symbol": "A.price",
        "span": { "startLine": 2, "endLine": 2, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceRefs": [
          {
            "snippetId": "billing.ts::A.price#current:L2-L2",
            "side": "current",
            "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "contentHash": "sha256:f71f286859044874"
          }
        ],
        "lines": [[2, "get price() { return calc(12); }"]]
      }
    ]
  },
  "localManifest": {
    "localOnly": true,
    "entries": [
      {
        "entryId": "billing.ts::A.price",
        "kind": "product",
        "planStatus": "planned",
        "plannedSnippets": ["billing.ts::A.price#current:L2-L2"],
        "omittedSides": [{ "side": "old", "snippetId": "billing.ts::A.price#old:L2-L2", "reason": "not_approved" }]
      },
      {
        "entryId": "billing.ts::A.price@2",
        "kind": "product",
        "planStatus": "omitted",
        "plannedSnippets": [],
        "omittedSides": [
          { "side": "current", "snippetId": "billing.ts::A.price@2#current:L2-L2", "reason": "not_approved" },
          { "side": "old", "snippetId": "billing.ts::A.price@2#old:L2-L2", "reason": "not_approved" }
        ]
      }
    ],
    "items": [
      {
        "id": "billing.ts::A.price#current:L2-L2",
        "entryId": "billing.ts::A.price",
        "nodeId": "billing.ts::A.price",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 2, "endLine": 2, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "contentHash": "sha256:f71f286859044874",
        "planStatus": "planned",
        "packetParts": [1],
        "deliveryStatus": "not_sent"
      },
      {
        "id": "billing.ts::A.price#old:L2-L2",
        "entryId": "billing.ts::A.price",
        "nodeId": "billing.ts::A.price",
        "path": "billing.ts",
        "side": "old",
        "span": { "startLine": 2, "endLine": 2, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceVersion": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "contentHash": "sha256:f71f286859044874",
        "planStatus": "omitted",
        "reason": "not_approved",
        "packetParts": [],
        "deliveryStatus": "not_sent"
      },
      {
        "id": "billing.ts::A.price@2#current:L2-L2",
        "entryId": "billing.ts::A.price@2",
        "nodeId": "billing.ts::A.price@2",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 2, "endLine": 2, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "contentHash": "sha256:93344a75d991566c",
        "planStatus": "omitted",
        "reason": "not_approved",
        "packetParts": [],
        "deliveryStatus": "not_sent"
      },
      {
        "id": "billing.ts::A.price@2#old:L2-L2",
        "entryId": "billing.ts::A.price@2",
        "nodeId": "billing.ts::A.price@2",
        "path": "billing.ts",
        "side": "old",
        "span": { "startLine": 2, "endLine": 2, "startCol": null, "endCol": null, "excerptMode": "node_code" },
        "sourceVersion": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "contentHash": "sha256:93344a75d991566c",
        "planStatus": "omitted",
        "reason": "not_approved",
        "packetParts": [],
        "deliveryStatus": "not_sent"
      }
    ]
  },
  "summary": {
    "entries": {
      "unit": "unique_entry_id",
      "product": { "discovered": 2, "planned": 1, "omitted": 1, "blocked": 0 },
      "test": { "discovered": 0, "planned": 0, "omitted": 0, "blocked": 0 }
    },
    "snippets": {
      "unit": "node_side_span_snippet_id",
      "discovered": 4,
      "planned": 1,
      "omitted": 3,
      "blocked": 0,
      "omittedByReason": { "not_approved": 3 },
      "blockedByReason": {}
    },
    "requests": {
      "unit": "provider_request_packet",
      "required": 1,
      "planned": 1,
      "maxAllowed": 5,
      "byDeliveryStatus": { "not_sent": 1 }
    }
  }
}
```

### Ví dụ 5 · Nhiều khoảng dòng trên cùng một nút phía `current` (`(nodeId, side, span)`)

```json
{
  "contextSchema": 1,
  "plannerVersion": "context-v1",
  "planStatus": "ready",
  "selection": {
    "changedPaths": ["pricing.ts"],
    "excludedPaths": [],
    "approvedContexts": [
      {
        "id": "billing.ts::renewPlan#current:L3-L4",
        "nodeId": "billing.ts::renewPlan",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 3, "endLine": 4, "startCol": null, "endCol": null, "excerptMode": "span_lines" },
        "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "contentHash": "sha256:505e9b070cb172a9"
      }
    ]
  },
  "localManifest": {
    "localOnly": true,
    "entries": [
      {
        "entryId": "billing.ts::renewPlan",
        "kind": "product",
        "planStatus": "planned",
        "plannedSnippets": ["billing.ts::renewPlan#current:L3-L4"],
        "omittedSnippets": [{ "snippetId": "billing.ts::renewPlan#current:L5-L7", "reason": "not_approved" }]
      }
    ],
    "items": [
      {
        "id": "billing.ts::renewPlan#current:L3-L4",
        "entryId": "billing.ts::renewPlan",
        "nodeId": "billing.ts::renewPlan",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 3, "endLine": 4, "startCol": null, "endCol": null, "excerptMode": "span_lines" },
        "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "contentHash": "sha256:505e9b070cb172a9",
        "planStatus": "planned",
        "packetParts": [1],
        "deliveryStatus": "not_sent"
      },
      {
        "id": "billing.ts::renewPlan#current:L5-L7",
        "entryId": "billing.ts::renewPlan",
        "nodeId": "billing.ts::renewPlan",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 5, "endLine": 7, "startCol": null, "endCol": null, "excerptMode": "span_lines" },
        "sourceVersion": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "contentHash": "sha256:374ddea0ff3b3eac",
        "planStatus": "omitted",
        "reason": "not_approved",
        "packetParts": [],
        "deliveryStatus": "not_sent"
      }
    ]
  },
  "summary": {
    "entries": {
      "unit": "unique_entry_id",
      "product": { "discovered": 1, "planned": 1, "omitted": 0, "blocked": 0 },
      "test": { "discovered": 0, "planned": 0, "omitted": 0, "blocked": 0 }
    },
    "snippets": {
      "unit": "node_side_span_snippet_id",
      "discovered": 2,
      "planned": 1,
      "omitted": 1,
      "blocked": 0,
      "omittedByReason": { "not_approved": 1 },
      "blockedByReason": {}
    }
  }
}
```

### Ví dụ 6 · Trạng thái chặn ngân sách `B08.a` (thay đổi chính cần 6 lượt > giới hạn 5; giữ nguyên `omitted` do quyền)

```json
{
  "contextSchema": 1,
  "plannerVersion": "context-v1",
  "localOnly": true,
  "planStatus": "blocked",
  "blockedBeforeNetwork": true,
  "blockReason": "max_requests_exceeded",
  "limits": {
    "maxPacketChars": 20000,
    "maxPayloadBytes": 44000,
    "maxRequests": 5,
    "primaryRequests": 6,
    "requiredRequests": 6,
    "plannedRequests": 0,
    "tokenEstimate": {
      "method": "heuristic_chars_div_4",
      "estimatedInputTokens": 28400,
      "isEstimate": true,
      "costUSD": null,
      "costStatus": "unknown"
    }
  },
  "packets": [],
  "summary": {
    "entries": {
      "unit": "unique_entry_id",
      "product": { "discovered": 10, "planned": 0, "omitted": 8, "blocked": 2 },
      "test": { "discovered": 2, "planned": 0, "omitted": 2, "blocked": 0 }
    },
    "snippets": {
      "unit": "node_side_span_snippet_id",
      "discovered": 18,
      "planned": 0,
      "omitted": 10,
      "blocked": 8,
      "omittedByReason": { "not_approved": 8, "excluded_path": 2 },
      "blockedByReason": { "budget_exceeded": 8 }
    },
    "requests": {
      "unit": "provider_request_packet",
      "required": 6,
      "planned": 0,
      "maxAllowed": 5,
      "byDeliveryStatus": {
        "not_sent": 0,
        "cancelled_before_send": 0,
        "aborted_in_flight": 0,
        "transport_unknown": 0,
        "sent_no_valid_result": 0,
        "completed_valid": 0,
        "copied_manual": 0,
        "imported_manual": 0,
        "unknown_legacy": 0
      }
    }
  }
}
```

### Ví dụ 7 · Trạng thái lược ngữ cảnh phụ `B08.b` (chính cần 1 lượt, đủ bộ cần 6 > giới hạn 5; giữ đủ chính và tiền tố ưu tiên)

```json
{
  "contextSchema": 1,
  "plannerVersion": "context-v1",
  "localOnly": true,
  "planStatus": "ready",
  "blockedBeforeNetwork": false,
  "blockReason": null,
  "limits": {
    "maxPacketChars": 1200,
    "maxPayloadBytes": 1200,
    "maxRequests": 5,
    "primaryRequests": 1,
    "requiredRequests": 6,
    "plannedRequests": 5,
    "tokenEstimate": {
      "method": "heuristic_chars_div_4",
      "estimatedInputTokens": 1950,
      "isEstimate": true,
      "costUSD": null,
      "costStatus": "unknown"
    }
  },
  "localManifest": {
    "localOnly": true,
    "entries": [
      {
        "entryId": "billing.ts::renewPlan",
        "kind": "product",
        "planStatus": "planned",
        "plannedSnippets": ["billing.ts::renewPlan#current:L2-L5"],
        "omittedSides": [{ "side": "old", "snippetId": "billing.ts::renewPlan#old:L2-L5", "reason": "not_approved" }],
        "omittedSnippets": [{ "snippetId": "billing.ts::renewPlan#old:L2-L5", "reason": "not_approved" }],
        "blockedSnippets": [{ "snippetId": "billing.ts::renewPlan#current:L6-L10", "reason": "budget_exceeded" }]
      }
    ],
    "items": [
      {
        "id": "billing.ts::renewPlan#current:L2-L5",
        "entryId": "billing.ts::renewPlan",
        "nodeId": "billing.ts::renewPlan",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 2, "endLine": 5, "startCol": null, "endCol": null, "excerptMode": "span_lines" },
        "planStatus": "planned",
        "packetParts": [2],
        "deliveryStatus": "not_sent"
      },
      {
        "id": "billing.ts::renewPlan#current:L6-L10",
        "entryId": "billing.ts::renewPlan",
        "nodeId": "billing.ts::renewPlan",
        "path": "billing.ts",
        "side": "current",
        "span": { "startLine": 6, "endLine": 10, "startCol": null, "endCol": null, "excerptMode": "span_lines" },
        "planStatus": "blocked",
        "reason": "budget_exceeded",
        "packetParts": [],
        "deliveryStatus": "not_sent"
      },
      {
        "id": "billing.ts::renewPlan#old:L2-L5",
        "entryId": "billing.ts::renewPlan",
        "nodeId": "billing.ts::renewPlan",
        "path": "billing.ts",
        "side": "old",
        "span": { "startLine": 2, "endLine": 5, "startCol": null, "endCol": null, "excerptMode": "span_lines" },
        "planStatus": "omitted",
        "reason": "not_approved",
        "packetParts": [],
        "deliveryStatus": "not_sent"
      }
    ]
  },
  "summary": {
    "entries": {
      "unit": "unique_entry_id",
      "product": { "discovered": 6, "planned": 5, "omitted": 1, "blocked": 0 },
      "test": { "discovered": 0, "planned": 0, "omitted": 0, "blocked": 0 }
    },
    "snippets": {
      "unit": "node_side_span_snippet_id",
      "discovered": 10,
      "planned": 5,
      "omitted": 3,
      "blocked": 2,
      "omittedByReason": { "not_approved": 2, "excluded_path": 1 },
      "blockedByReason": { "budget_exceeded": 2 }
    },
    "requests": {
      "unit": "provider_request_packet",
      "required": 6,
      "planned": 5,
      "maxAllowed": 5,
      "byDeliveryStatus": {
        "not_sent": 5,
        "cancelled_before_send": 0,
        "aborted_in_flight": 0,
        "transport_unknown": 0,
        "sent_no_valid_result": 0,
        "completed_valid": 0,
        "copied_manual": 0,
        "imported_manual": 0,
        "unknown_legacy": 0
      }
    }
  }
}
```

---

## 7. Bảng trước / sau dự kiến (`v0.4.0` → `v0.5`)

| Khía cạnh | Hiện trạng `v0.4.0` (`76bf6ff`) | Kỳ vọng `v0.5` (từ `DF-502..DF-508`) |
| --- | --- | --- |
| **Hai hàm gọi làm tròn khác nhau** | `packets()` chỉ mang 16 nhãn tên tối đa mỗi gói, không mang thân hàm → 2 gói giống hệt (`indistinguishable: true`). | Khi được duyệt hàm gọi và đủ ngân sách (`B02`), gói mang đúng đoạn mã khác nhau từ `reportNode[side]`. |
| **100 điểm vào & ca 99+1** | Chỉ giữ 8 tên duy nhất qua `.slice(0, 16)`, âm thầm bỏ 92 điểm vào; ngoại lệ thứ 100 biến mất (`outlierPresentInPacket: false`). | Kiểm kê đủ 100 điểm vào trong `manifest`; phân biệt rõ `planned`, `omitted` và `blocked` theo từng lý do. |
| **Quyền chia sẻ & rò rỉ tên** | Đẩy tên hàm ở tệp chưa chọn vào `packet.callers` (`leakUnapprovedCallerNameV04: true`). | Mặc định không chia sẻ; mọi tên, đường dẫn, thân hàm ngoài quyền và 7 canary vắng mặt khỏi gói gửi. |
| **Khóa đoạn & nguồn `reportNode`** | Chưa khóa đoạn theo `(nodeId, side, span)` + `contentHash`. | Khóa đủ 7 trường; đổi nội dung cùng dòng hay đổi phía làm mất hiệu lực quyền cũ; thiếu nguồn báo `missing_source`. |
| **Ngân sách & đơn vị đo** | Chỉ cắt theo `.length` UTF-16 và ném lỗi khi quá 1 dòng dài. | Tách UTF-16 chars, UTF-8 bytes và `tokenEstimate` (`isEstimate: true`); vượt giới hạn lượt dừng trước mạng (`B08`). |

---

## 8. Hướng dẫn kiểm tra 1 lệnh cho reviewer (không cần API key)

```sh
node scripts/baseline.mjs
```

- Lệnh trên chạy hoàn toàn cục bộ, không gọi mạng và không đọc `fixtures/baseline-040.json`.
- Để đối chiếu kết quả hiện tại với ảnh chụp lịch sử v0.4.0 (chỉ đọc):

```sh
node scripts/baseline.mjs --compare-040
```

- Để chạy toàn bộ 56 test gốc cùng bộ kiểm chứng DF-501:

```sh
npm test
```
