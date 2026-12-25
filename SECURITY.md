# Security Policy

## Security Model and Trust Boundaries

DiffFox is a local-first pull request review tool designed with strict opt-in boundaries:

- **Static analysis only**: Reads committed Git blobs or local snapshots in memory via the TypeScript compiler. DiffFox does not check out branches, install dependencies of reviewed repositories, or execute reviewed code.
- **Opt-in AI review (CLI)**: Offline `--preview-ai` makes 0 network calls. `--confirm-plan` and `--confirm-execution` bind execution to a specific plan and provider/model target — they do **not** prove you inspected every packet, because `--preview-ai --format text` prints both keys without packet contents (`src/cli.mjs`). To inspect the review `instructions` and scope-filtered JSON `packets[]` on `stdout` before sending, run `--preview-ai --format json` (default) or `--preview-ai --format text --show-packets`.
- **Opt-in AI review (Browser UI)**: Does not use CLI flags. In **AI review**, **Tải danh sách** queries only the provider model catalog (no source code); **Xem trước** renders the scope-filtered per-part prompt/packet payload, `planId`, and `executionKey` offline (0 network calls) before you check confirmation and send through the local loopback service (`bin/serve.mjs`).
- **Manual copy/paste mode (*Dùng thủ công*)**: Uses no CLI confirmation flags and makes 0 network calls from DiffFox. You manually copy the scope-filtered prompt (`instructions` + packet JSON) into an external AI tool of your choice and paste back the JSON response.
- **Packet contents, secret handling, and provider HTTP requests**: Preview shows the review `instructions` and scope-filtered JSON `packets[]` (requirements, selected files, and explicitly approved context snippets). DiffFox does **not** automatically redact secrets embedded in source code or task text; any secrets present in those inputs can still appear in preview output, copied manual prompts, and sent packets, so inspect them before copying or sending. When sending, DiffFox wraps each packet and `instructions` into the provider-specific HTTP API body (`src/providers.mjs`: OpenAI `/responses`, Anthropic `/messages`, Gemini `:generateContent`, or Ollama `/chat`) with model/generation parameters. For cloud providers, the local Node process reads configured API keys and **sends them to the selected cloud provider via HTTP authentication headers** (`Authorization` for OpenAI, `x-api-key` for Anthropic, `x-goog-api-key` for Gemini) to authenticate requests; Node does not insert configured keys into preview output, prompts, or packet JSON, and does not expose them to the browser UI.
- **Scope and exclusion controls**: `--exclude` rules always override inclusions. Repository rules from a pull request's `HEAD` branch are never trusted to expand context scope.
- **Report confidentiality**: Exported HTML and JSON reports embed source code from the reviewed repository. Treat them with the same confidentiality as the repository itself.
- **Local loopback service**: `bin/serve.mjs` binds to `127.0.0.1`. When using `--pair`, treat the temporary pairing code as a secret and stop the server process to revoke it.

## Supported Versions

DiffFox is currently in pre-1.0 development (`package.json` version `0.4.0`; next planned release `0.5.0`, not yet tagged). Security fixes target the `main` development branch and the latest release on a best-effort basis, with no guaranteed response SLA.

## Reporting a Vulnerability (Private Channel)

**Do not open a public GitHub issue, pull request, or discussion to report a security vulnerability.**

Submit vulnerability reports privately via **GitHub Private Vulnerability Reporting** (`https://github.com/thuythihoa1970/diff-fox/security/advisories/new`, or **Security → Advisories → Report a vulnerability** in the repository). Reports are triaged on a **best-effort basis with no fixed response SLA**.

> **Current status (not yet active)**: GitHub Private Vulnerability Reporting is currently **disabled** (`enabled: false`) in `thuythihoa1970/diff-fox` repository settings. The repository owner must enable it before accepting private submissions. While this channel is inactive, **do not post vulnerability details in public issues, pull requests, or discussions**.

When reporting through the private channel (once enabled by the owner), please include:

- DiffFox version or commit SHA
- Affected component or command (CLI, local server, viewer, session export/import, or build artifact)
- Minimal **synthetic** reproduction steps — do not include real API keys, credentials, or private proprietary code

*Lưu ý tiếng Việt*: Không mở Issue, PR hoặc thảo luận công khai cho lỗ hổng bảo mật. Kênh báo lỗi bảo mật riêng được chọn là **GitHub Private Vulnerability Reporting** (**Security → Advisories → Report a vulnerability**), xử lý theo tinh thần best-effort và chưa cam kết SLA cố định. **Trạng thái hiện tại: kênh này chưa được bật (`enabled: false`) và chưa hoạt động trên `thuythihoa1970/diff-fox`.** Chủ dự án cần bật tính năng này trong cài đặt repo trước khi tiếp nhận báo cáo; trong thời gian kênh chưa hoạt động, tuyệt đối không đăng chi tiết lỗ hổng công khai.

## Out of Scope

- Inherent static analysis limitations (dynamic dispatch, reflection, implicit framework wiring, runtime side effects)
- Behavior, availability, data retention, or billing of third-party AI providers selected by the user
- Opening untrusted HTML reports obtained from untrusted sources
