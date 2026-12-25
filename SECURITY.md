# Security Policy

## Security Model and Trust Boundaries

DiffFox is a local-first pull request review tool designed with strict opt-in boundaries:

- **Static analysis only**: Reads committed Git blobs or local snapshots in memory via the TypeScript compiler. DiffFox does not check out branches, install dependencies of reviewed repositories, or execute reviewed code.
- **AI review is strictly opt-in**: No source code leaves your machine unless you explicitly configure a provider, preview the exact payload (`--preview-ai`), and confirm both the plan and execution target (`--confirm-plan` and `--confirm-execution`).
- **Scope and exclusion controls**: `--exclude` rules always override inclusions. Repository rules from a pull request's `HEAD` branch are never trusted to expand context scope.
- **Report confidentiality**: Exported HTML and JSON reports embed source code from the reviewed repository. Treat them with the same confidentiality as the repository itself.
- **Local loopback service**: `bin/serve.mjs` binds to `127.0.0.1`. When using `--pair`, treat the temporary pairing code as a secret and stop the server process to revoke it.

## Supported Versions

DiffFox is currently in pre-1.0 development (`package.json` version `0.4.0`; next planned release `0.5.0`, not yet tagged). Security fixes target the `main` development branch and the latest release on a best-effort basis, with no guaranteed response SLA.

## Reporting a Vulnerability (Private Channel)

**Do not open a public GitHub issue, pull request, or discussion to report a security vulnerability.**

Submit vulnerability reports privately via **GitHub Private Vulnerability Reporting** (`https://github.com/thuythihoa1970/diff-fox/security/advisories/new`, or **Security → Advisories → Report a vulnerability** in the repository). Reports are triaged on a **best-effort basis with no fixed response SLA**.

> **Setup note**: If the Private Vulnerability Reporting form is not yet active in repository settings, the repository owner must enable it before accepting public submissions.

When reporting through the private channel, please include:

- DiffFox version or commit SHA
- Affected component or command (CLI, local server, viewer, session export/import, or build artifact)
- Minimal **synthetic** reproduction steps — do not include real API keys, credentials, or private proprietary code

*Lưu ý tiếng Việt*: Không mở Issue hoặc PR công khai cho lỗ hổng bảo mật. Gửi báo lỗi bảo mật riêng qua GitHub Private Vulnerability Reporting (**Security → Advisories → Report a vulnerability**); dự án xử lý theo tinh thần best-effort, chưa cam kết SLA cố định. Nếu biểu mẫu chưa hiển thị, chủ dự án cần bật tính năng Private Vulnerability Reporting trong cài đặt repo trước khi tiếp nhận báo cáo công khai.

## Out of Scope

- Inherent static analysis limitations (dynamic dispatch, reflection, implicit framework wiring, runtime side effects)
- Behavior, availability, data retention, or billing of third-party AI providers selected by the user
- Opening untrusted HTML reports obtained from untrusted sources
