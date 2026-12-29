# Kịch bản & Wireframe · DF-607 · Thử tích hợp Coding Agent cục bộ (DiffFox v0.6)

- **Issue theo dõi:** [thuythihoa1970/diff-fox#46](https://github.com/thuythihoa1970/diff-fox/issues/46)
- **Kế hoạch duyệt:** `PLAN v4` (`v4-26db819a7a`, nền `2330a29ad57537ee1c15e61f006f8325a4267e6e`)
- **Agent đề xuất:** Claude Code `2.1.304` (`claude -p`, argv cố định, tắt toàn bộ tool `--tools ""`, không qua shell)
- **Chế độ mặc định:** Mô phỏng ngoại tuyến bằng `fixtures/fake-agent.mjs` + harness loopback. Đường gửi `claude` thật **khóa cứng mặc định** (`403 real_agent_disabled`, 0 spawn).
- **Ghi chú quy trình:** Bridge chuyển trực tiếp từ `PLAN v4` sang `IMPLEMENTING`, nên tài liệu kịch bản/wireframe này được gửi kèm Draft PR để anh Tuấn và @ChatGPT đối chiếu cùng bản thử, demo và test hồi quy.

---

## 1. Luồng chính (Happy Path · Offline simulation · Fixture `sample-v06`)

![Xem trước stdin và xác nhận từng lần](screenshots/19-agent-preview-confirm.png)

![Kết quả agent kèm nhãn trích dẫn và khối Chưa có nguồn](screenshots/20-agent-result-citations.png)

![Nhảy 1 chạm từ trích dẫn tới đúng dòng code tô sáng](screenshots/21-agent-citation-to-code.png)

```text
+-----------------------------------------------------------------------+
| Local Coding Agent Trial (DF-607)                                [X]  |
+-----------------------------------------------------------------------+
| [Offline simulation (fake agent) - 0 external network]                |
| Local CLI tool (Claude Code 2.1.304) may send data to a remote model. |
| Zero tools enabled; never executes repo or agent commands.            |
| Agent version: 2.1.304  |  Effective destination: fixtures/fake-agent |
+-----------------------------------------------------------------------+
| Preset review question:                                               |
| [ Check rounding behavior without a coupon                      v ]   |
|                                                                       |
| Included fixture files:                                               |
|   [x] billing.ts     [ ] Permanently exclude (content & filename)     |
|   [x] cart.ts        [ ] Permanently exclude                          |
|   [x] checkout.ts    [ ] Permanently exclude                          |
|   [x] coupon.ts      [ ] Permanently exclude                          |
|   [x] pricing.ts     [ ] Permanently exclude                          |
+-----------------------------------------------------------------------+
| Exact stdin payload preview (0 spawn)                                 |
| 5 file(s) · 0 snippet(s) · 3 req(s) · ~1800 chars · TTL 120s          |
| +-------------------------------------------------------------------+ |
| | { "fixtureId": "sample-v06", "questionId": "q-rounding-..." ... } | |
| +-------------------------------------------------------------------+ |
| [x] I reviewed the exact stdin payload and destination above...       |
+-----------------------------------------------------------------------+
| Agent response (RAM only)   Source matched: 3/3 citations | Unsrc: 1  |
| * Citation exists in the sent packet; the claim itself is not verified|
|                                                                       |
| [Source matched] calculateTotal removed roundMoney() in pricing.ts.   |
|   - [Source matched] pricing.ts:3 (old) "roundMoney(subtotal + tax)"  |
|   - [Source matched] pricing.ts:6 (current) "return net + tax;"       |
|                                                [View code (1 click)]  |
|                                                                       |
| +- - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -+ |
| | Unsourced (Unverified)                                            | |
| | Free-text notes without exact packet citations.                   | |
| | - Consider verifying floating-point precision...                  | |
| +- - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -+ |
|                                                                       |
| [ Use as draft note ]  [ Dismiss ]                                    |
+-----------------------------------------------------------------------+
| [ Check agent (--version) ] [ Preview packet (0 spawn) ] [ Run once ] |
+-----------------------------------------------------------------------+
```

**Hành vi chính:**
- `Check agent (--version)` chỉ chạy `--version` với 0 byte stdin (0 kết nối mạng).
- `Preview packet (0 spawn)` dựng gói ngay trên server từ `sample/` bất biến (0 spawn, 0 kết nối mạng).
- `Run once` bắt buộc tick xác nhận gắn với đúng `agentSessionId`, `contextEpoch`, `contextFingerprint`, `bundleHash` (token sống 120s, dùng 1 lần, xóa ngay trước khi gửi).
- `Use as draft note` chỉ điền sẵn ô ghi chú hiện có kèm tiền tố `[Agent suggestion · unverified]` / `[Gợi ý từ agent · chưa kiểm chứng]`, **không tự lưu**.

---

## 2. Luồng thiếu dữ liệu, loại trừ & nguồn không hỗ trợ

### 2a. Loại trừ tệp (canary)
- Khi reviewer tick `Permanently exclude` cho `coupon.ts`:
  - **Lớp 1 (UI/client):** xóa ngay `activeConfirmToken`, bỏ tick xác nhận, khóa nút `Run once`, gắn `[STALE]` lên kết quả cũ.
  - **Lớp 2 (Server):** loại cả nội dung, tên tệp và yêu cầu gắn với symbol độc quyền của `coupon.ts` (`applyCoupon`) khỏi `stdin` và `context`.

### 2b. Nguồn không phải fixture (PR public / Git cục bộ)
```text
+-----------------------------------------------------------------------+
| [i] Coding agent trial only supports the bundled sample fixture.      |
|     Continue manual review for this source.                           |
| [ Check agent (--version) ]                         [ Run once (off) ]|
+-----------------------------------------------------------------------+
```
- Gọi trực tiếp `/api/agent/preview` với nguồn lạ hoặc trường thô (`files`, `task`, `requirements`, `context`, `metadata`, `question`) ⇒ `403`, **0 spawn**.

### 2c. Phiên GitHub private (DF-606)
- Ẩn nút `Coding Agent` ở thanh đầu trang khi `isPrivateGitHubModel(model)`.
- Server duy trì `blockedPrivateHashes` vĩnh viễn suốt vòng đời tiến trình + cờ `privateTainted` (độc lập trạng thái grant: sống / hết hạn / thu hồi) ⇒ `403 private_content_blocked`, **0 spawn**.

---

## 3. Luồng lỗi & trạng thái khóa gửi thật (AC5, AC7, AC8, AC26–AC27)

### 3a. Khóa gửi thật mặc định / đích chưa xác minh

![Trạng thái khóa gửi thật và giữ nguyên review thủ công](screenshots/18-agent-locked.png)

```text
+-----------------------------------------------------------------------+
| [!] Offline simulation (fake agent) - real agent sends locked         |
| [!] Effective destination not verified on real OAuth/HOME config.     |
|     Real sends stay locked; manual review remains available.          |
| [ Preview packet (0 spawn) ]                        [ Run once (off) ]|
+-----------------------------------------------------------------------+
```
- Đường gửi `claude` thật **đã được gỡ hoàn toàn khỏi PR/runtime sản phẩm** (`bin/serve.mjs` chỉ có cờ `--agent-fake`; `src/agent.mjs` chỉ tồn tại hai chế độ `'fake'` và `'live_locked'`, mọi giá trị khác đều khóa cứng `403 real_agent_disabled`, **0 spawn**).
- Kiểm chứng cô lập đối với binary `claude` thật chỉ nằm ở harness độc lập `scripts/agent-isolation-harness.mjs` (dùng `HOME` dùng một lần chứa canary, khóa giả và server loopback).

### 3b. Lỗi tiến trình & đổi ngữ cảnh
| Tình huống | Phản hồi / Trạng thái UI | Hành vi an toàn |
| --- | --- | --- |
| Thiếu binary `claude` | `agent_not_found` | Review thủ công vẫn dùng bình thường |
| Thoát lỗi khác 0 | `agent_exit_error` | Không lộ `stderr` thô hay bí mật |
| JSON sai định dạng | `agent_invalid_output` | Không hiển thị văn bản thô như kết quả |
| Quá hạn / bỏ qua `SIGTERM` | `agent_timeout` | `SIGTERM` → `SIGKILL` sau thời gian ân hạn, xóa `cwd` tạm |
| Đầu ra > 120.000 ký tự | `agent_output_too_large` | Cắt và dừng tiến trình |
| Người dùng bấm `Cancel run` | `user_cancelled` | Loại bỏ kết quả đến muộn ở server & UI, khóa nút nháp |
| Đổi ngữ cảnh khi `/context` lỗi/500/timeout | UI khóa cứng nút gửi, gắn `[STALE]` | **0** request `POST /api/agent/run` (AC25a) |
| Server nhận `/context` mới hoặc `expected*` lệch | `409 context_changed` | Hủy token, **0 spawn** (AC25b) |

---

## 4. Bảng chỉ số đo & phần chưa đo (AC21–AC23)

| Tiêu chí | Ngưỡng mục tiêu | Kết quả đo / Trạng thái | Ghi chú trung thực |
| --- | --- | --- | --- |
| Thiết lập (offline fake mode) | `< 5 phút` | **Chưa đo thời gian thực** (chỉ có lệnh cục bộ) | `npm ci && npm run build && npm start -- --agent-fake`; chưa đo trên máy reviewer mới |
| Bắt đầu review sau kết nối (mở sample → Coding Agent → Preview) | `≤ 3 thao tác` | **Đạt — `3` thao tác** | Đo trực tiếp trên Google Chrome headless (`dist/index.html`) **và** walkthrough DOM tự động trong `test/agent.test.mjs` (`1` mở sample + `1` mở Coding Agent + `1` Preview) |
| Từ trích dẫn đã khớp → dòng code tô sáng | `≤ 2 thao tác` | **Đạt — `1` thao tác** | Đo trực tiếp trên Chrome headless: bấm `View code` tại `pricing.ts:3 (old)` hiển thị ngay `.line.cited` (`return roundMoney(subtotal + tax);`); test DOM tự động kiểm `1` click |
| Hiểu tổng quan | `1–3 phút` | **Chưa đo** | Cần reviewer người thật trên đồng hồ |
| Giảm thời gian mà không tăng bỏ sót nghiêm trọng | `50–70%` | **Chưa đo** | Không ngoại suy từ fixture `sample/` |
| Chạy thật OAuth + `HOME` thật | Không có trong PR này | **Đã gỡ đường gửi thật** | Khóa cứng `403 real_agent_disabled`, 0 spawn |

**Ghi nhận thực tế `scripts/agent-isolation-harness.mjs --mode=claude` (trong sandbox, khóa giả, `127.0.0.1`):** `version: 2.1.304`, `versionCheckConnections: 0`, `previewSpawns: 0`, `a_hooksAndMcpBlocked: true`, nhưng `newHomeFilesCount: 3` (`d_noSessionFilesWritten: false`) và `runErrorCode: agent_timeout`. Vì vậy đường gửi thật được gỡ khỏi PR này và giữ khóa cứng hoàn toàn.
