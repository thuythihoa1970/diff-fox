# Security Policy

## Security Model and Trust Boundaries

DiffFox is a local-first pull request review tool designed with strict opt-in boundaries:

- **Static analysis only**: Reads committed Git blobs or local snapshots in memory via the TypeScript compiler. DiffFox does not check out branches, install dependencies of reviewed repositories, or execute reviewed code.
- **AI review is strictly opt-in**: No source code leaves your machine unless you explicitly configure a provider, preview the exact payload (`--preview-ai`), and confirm both the plan and execution target (`--confirm-plan` and `--confirm-execution`).
- **Scope and exclusion controls**: `--exclude` rules always override inclusions. Repository rules from a pull request's `HEAD` branch are never trusted to expand context scope.
- **Report confidentiality**: Exported HTML and JSON reports embed source code from the reviewed repository. Treat them with the same confidentiality as the repository itself.
- **Local loopback service**: `bin/serve.mjs` binds to `127.0.0.1`. When using `--pair`, treat the temporary pairing code as a secret and stop the server process to revoke it.

## Supported Versions

DiffFox is currently in pre-1.0 development (`package.json` version `0.4.0`). Security fixes target the `main` development branch and the latest published release. A formal long-term support policy is pending confirmation by the project owner.

## Reporting a Vulnerability (Private Channel)

**Do not open a public GitHub issue, pull request, or discussion to report a security vulnerability.**

> **Status (pending owner confirmation)**: A dedicated private reporting channel (such as GitHub Private Vulnerability Reporting and/or a private security email address) and response SLA have not yet been finalized for public disclosure. The project owner must confirm and enable a private reporting channel before formal public release announcements.

When reporting through the designated private channel (once enabled by the owner), please include:

- DiffFox version or commit SHA
- Affected component or command (CLI, local server, viewer, session export/import, or build artifact)
- Minimal **synthetic** reproduction steps — do not include real API keys, credentials, or private proprietary code

*Lưu ý tiếng Việt*: Không mở Issue hoặc PR công khai cho lỗ hổng bảo mật. Kênh tiếp nhận báo lỗi bảo mật riêng (GitHub Private Vulnerability Reporting và/hoặc email bảo mật riêng) cùng thời gian phản hồi mục tiêu đang chờ chủ dự án xác nhận và bật trước khi công bố phát hành rộng rãi.

## Out of Scope

- Inherent static analysis limitations (dynamic dispatch, reflection, implicit framework wiring, runtime side effects)
- Behavior, availability, data retention, or billing of third-party AI providers selected by the user
- Opening untrusted HTML reports obtained from untrusted sources
