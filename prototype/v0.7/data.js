(function (root) {
  'use strict';

  var CANARIES = [
    'CANARY_ISSUE_SECRET_991',
    'CANARY_VAULT_TOKEN_772',
    'src/canary-vault.ts',
    'calculateVaultFee',
    'src/secret-billing.ts',
    'CANARY_OLD_SNAP_883',
  ];

  var I18N = {
    en: {
      simBadge: 'SIMULATION',
      simNote:
        'Offline UX prototype for DF-701 (v0.7) · 0 network · 0 token · 0 real AI/GitHub · No auto-fix / auto-approve',
      grayscaleOn: 'Grayscale: ON',
      grayscaleOff: 'Grayscale: OFF',
      brandTitle: 'DiffFox v0.7 · Risk-First PR Overview',
      brandSub: 'Stage A UX Prototype · Issue #50 · PLAN v2',
      scenarioLabel: 'UX State:',
      groups: {
        main: '1. Main flow (>5 blockers)',
        missing: '2. Missing / conflicting data',
        edge: '3. Errors, HEAD changed & revocation',
      },
      subLabels: {
        'main-large-overflow': 'PR #512 · 7 blockers + 22 low-risk',
        'missing-incomplete': 'PR #518 · Missing CI/Issue & conflict',
        'missing-zero-risks': 'PR #521 · 0 risks, incomplete data',
        'edge-head-changed': 'HEAD changed (9a4c1d2 -> e7b3f80)',
        'edge-partial-revoke': 'Partial revoke (multi-source)',
        'edge-full-revoke': 'Full revoke / lease expired',
      },
      toggles: {
        revokeOldPath: 'Revoke old snapshot path (src/secret-billing.ts)',
        revokeIssue: 'Revoke Issue #410',
        revokeVault: 'Revoke src/canary-vault.ts',
      },
      verdictKicker: 'Manual Review Verdict (assess() unchanged)',
      verdictNeedsReview: 'Needs further review',
      approveBtn: 'Approve (locked)',
      approveLockReasons: {
        blockers: 'Locked: blocking issues remain in this PR.',
        missing: 'Locked: required data or CI evidence is incomplete — PR is NOT verified safe.',
        headChanged: 'Locked: HEAD changed since snapshot loaded — re-verify on latest HEAD.',
        revoked: 'Locked: source access revoked or lease expired — cannot verify PR safety.',
      },
      overviewTitle: 'Risk-first PR overview',
      overviewSub: 'Read high-priority signals first · Deterministic order (EN/VI independent)',
      epLabels: {
        evidence: '■ [EVIDENCE]',
        missing_data: '▲ [MISSING DATA]',
        inference: '◆ [INFERENCE]',
        stale: '[STALE · OLD HEAD]',
      },
      countLabels: {
        evidence: 'Evidence',
        missing: 'Missing data',
        inference: 'Inference',
        stale: 'Stale',
      },
      priorityLabels: {
        0: 'P0 · Blocker',
        1: 'P1 · High',
        2: 'P2 · Missing/Med',
        3: 'P3 · Low',
      },
      tabs: {
        priority: 'Priority (Top 5)',
        blockers: 'Blockers',
        risks: 'Risks',
        missing: 'Missing data',
        remaining: 'Remaining',
        all: 'All',
      },
      overflowTitle: '■ +{m} more blockers outside Top 5',
      overflowSub:
        'Showing {shown} of {total} blocking items in Top 5. Expand in one click to review all blockers.',
      showAllBlockers: 'Show all blockers ({k})',
      zeroRiskBannerTitle: '▲ [MISSING DATA] No risk signals detected yet — data/evidence is incomplete',
      zeroRiskBannerSub:
        'PR is NOT verified safe. Complete missing CI/scope verification before making a review decision. Approve stays locked.',
      headChangedBtn: 'Reload latest',
      headChangedToast:
        'Simulated reload queued for latest HEAD e7b3f80 (offline prototype — no network request made).',
      neutralRevokedTitle: '▲ [MISSING DATA] Access revoked or lease expired — private PR data scrubbed',
      neutralRevokedSub:
        'Protected paths, quotes, titles, and code links have been removed from the overview.',
      neutralRevokedBlockers: '{n} human-confirmed blocker(s) hidden due to revoked scope.',
      cleanReadyTitle: 'No blocking or high-risk signals in verified scope',
      cleanReadySub: 'Final decision remains with the human reviewer.',
      remainingSummary: '{n} additional low-risk items are available outside Top 5.',
      viewRemainingBtn: 'View remaining ({n})',
      viewCode: 'View code',
      viewOldSnapshot: 'View old snapshot',
      viewScope: 'View scope',
      noTargetLabel: 'No permitted code link',
      sourcePrefix: 'Source:',
      whyPrefix: 'Why:',
      inspectorOldWarning:
        'OLD SNAPSHOT ({sha}) — HEAD changed to {newSha}. This code view is NOT the current HEAD.',
      backToOverview: 'Back to overview (Esc)',
      dismissToast: 'Dismiss',
      emptyTab: 'No items in this filter.',
      manualStripLabel: 'Existing manual review tabs remain intact (0 AI, 0 token):',
      manualTabs: ['Checks', 'Files', 'Notes', 'Flow graph'],
    },
    vi: {
      simBadge: 'MÔ PHỎNG',
      simNote:
        'Prototype UX ngoại tuyến cho DF-701 (v0.7) · 0 mạng · 0 token · 0 AI/GitHub thật · Không tự sửa / tự approve',
      grayscaleOn: 'Grayscale: BẬT',
      grayscaleOff: 'Grayscale: TẮT',
      brandTitle: 'DiffFox v0.7 · Tổng quan PR ưu tiên rủi ro',
      brandSub: 'Prototype UX Chặng A · Issue #50 · PLAN v2',
      scenarioLabel: 'Trạng thái UX:',
      groups: {
        main: '1. Luồng chính (>5 blocker)',
        missing: '2. Thiếu / mâu thuẫn dữ liệu',
        edge: '3. Lỗi, HEAD đổi & thu hồi',
      },
      subLabels: {
        'main-large-overflow': 'PR #512 · 7 blocker + 22 ít rủi ro',
        'missing-incomplete': 'PR #518 · Thiếu CI/Issue & mâu thuẫn',
        'missing-zero-risks': 'PR #521 · 0 rủi ro, thiếu dữ liệu',
        'edge-head-changed': 'HEAD đổi (9a4c1d2 -> e7b3f80)',
        'edge-partial-revoke': 'Thu hồi một phần (đa nguồn)',
        'edge-full-revoke': 'Thu hồi toàn phần / hết lease',
      },
      toggles: {
        revokeOldPath: 'Thu hồi mã bản cũ (src/secret-billing.ts)',
        revokeIssue: 'Thu hồi Issue #410',
        revokeVault: 'Thu hồi src/canary-vault.ts',
      },
      verdictKicker: 'Kết luận review thủ công (giữ nguyên assess())',
      verdictNeedsReview: 'Cần xem xét thêm',
      approveBtn: 'Approve (đang khóa)',
      approveLockReasons: {
        blockers: 'Đã khóa: vẫn còn lỗi chặn trong PR này.',
        missing: 'Đã khóa: dữ liệu hoặc bằng chứng CI chưa đủ — chưa thể coi PR an toàn.',
        headChanged: 'Đã khóa: HEAD đã đổi so với snapshot đang nạp — cần kiểm chứng trên HEAD mới.',
        revoked: 'Đã khóa: nguồn bị mất quyền hoặc hết lease — không thể xác minh an toàn PR.',
      },
      overviewTitle: 'Tổng quan PR ưu tiên rủi ro',
      overviewSub: 'Đọc tín hiệu nghiêm trọng trước · Thứ tự ổn định (độc lập EN/VI)',
      epLabels: {
        evidence: '■ [BẰNG CHỨNG]',
        missing_data: '▲ [DỮ LIỆU THIẾU]',
        inference: '◆ [SUY LUẬN]',
        stale: '[CŨ · HEAD ĐÃ ĐỔI]',
      },
      countLabels: {
        evidence: 'Bằng chứng',
        missing: 'Dữ liệu thiếu',
        inference: 'Suy luận',
        stale: 'Bản cũ',
      },
      priorityLabels: {
        0: 'P0 · Chặn',
        1: 'P1 · Cao',
        2: 'P2 · Thiếu/TB',
        3: 'P3 · Thấp',
      },
      tabs: {
        priority: 'Ưu tiên (Top 5)',
        blockers: 'Blocker',
        risks: 'Rủi ro',
        missing: 'Thiếu dữ liệu',
        remaining: 'Còn lại',
        all: 'Tất cả',
      },
      overflowTitle: '■ Còn +{m} lỗi chặn ngoài Top 5',
      overflowSub:
        'Đang hiện {shown}/{total} lỗi chặn trong Top 5. Nhấn 1 chạm để mở toàn bộ danh sách blocker.',
      showAllBlockers: 'Mở tất cả blocker ({k})',
      zeroRiskBannerTitle: '▲ [DỮ LIỆU THIẾU] Chưa ghi nhận tín hiệu rủi ro — dữ liệu/bằng chứng chưa đủ',
      zeroRiskBannerSub:
        'Chưa thể coi PR an toàn. Hãy bổ sung kiểm chứng CI/phạm vi còn thiếu trước khi quyết định. Nút Approve vẫn khóa.',
      headChangedBtn: 'Nạp bản mới nhất',
      headChangedToast:
        'Đã mô phỏng yêu cầu nạp HEAD mới e7b3f80 (prototype ngoại tuyến — không phát sinh kết nối mạng).',
      neutralRevokedTitle: '▲ [DỮ LIỆU THIẾU] Đã thu hồi quyền hoặc hết lease — dữ liệu private đã được xóa sạch',
      neutralRevokedSub:
        'Các đường dẫn, trích dẫn, tiêu đề và liên kết mã thuộc phạm vi bị thu hồi đã bị gỡ khỏi tổng quan.',
      neutralRevokedBlockers: 'Ẩn {n} lỗi chặn do con người xác nhận vì nguồn bị thu hồi quyền.',
      cleanReadyTitle: 'Không có tín hiệu chặn hoặc rủi ro cao trong phạm vi đã xác minh',
      cleanReadySub: 'Quyết định cuối cùng vẫn thuộc reviewer người thật.',
      remainingSummary: 'Còn {n} mục ít rủi ro nằm ngoài Top 5.',
      viewRemainingBtn: 'Xem phần còn lại ({n})',
      viewCode: 'Xem mã',
      viewOldSnapshot: 'Xem mã bản cũ',
      viewScope: 'Xem phạm vi',
      noTargetLabel: 'Không có liên kết còn quyền',
      sourcePrefix: 'Nguồn:',
      whyPrefix: 'Lý do:',
      inspectorOldWarning:
        'MÃ BẢN CŨ ({sha}) — HEAD đã đổi sang {newSha}. Góc nhìn này KHÔNG phải HEAD hiện tại.',
      backToOverview: 'Quay lại tổng quan (Esc)',
      dismissToast: 'Đóng',
      emptyTab: 'Không có mục nào trong bộ lọc này.',
      manualStripLabel: 'Các tab review thủ công hiện có giữ nguyên (0 AI, 0 token):',
      manualTabs: ['Checks', 'Files', 'Ghi chú', 'Sơ đồ luồng'],
    },
  };

  function makeLowRiskItems() {
    var files = [
      ['src/utils/format-date.ts', 12, 'Unused import alias cleaned up'],
      ['src/utils/format-currency.ts', 8, 'JSDoc parameter note updated'],
      ['src/utils/string-pad.ts', 19, 'Local variable renamed for clarity'],
      ['src/components/header-badge.ts', 27, 'Explicit string return annotation added'],
      ['src/components/footer-copy.ts', 5, 'Trailing newline normalized'],
      ['src/components/table-empty.ts', 14, 'Minor label whitespace trimmed'],
      ['src/components/filter-chip.ts', 22, 'Const assertion added on static array'],
      ['src/components/tooltip-pos.ts', 31, 'Comment clarified edge alignment'],
      ['src/helpers/sort-keys.ts', 9, 'Comparator helper exported'],
      ['src/helpers/clamp-num.ts', 17, 'Optional type narrow guard unchanged'],
      ['src/helpers/slug.ts', 11, 'Regex flag ordering normalized'],
      ['src/helpers/parse-flag.ts', 24, 'Boolean cast simplified'],
      ['src/helpers/map-errors.ts', 40, 'Error code comment aligned'],
      ['src/helpers/date-tz.ts', 15, 'Type alias re-exported'],
      ['src/models/invoice-view.ts', 6, 'Readonly modifier added to DTO'],
      ['src/models/customer-view.ts', 18, 'Optional field documentation added'],
      ['src/models/audit-row.ts', 21, 'Interface field order normalized'],
      ['src/models/plan-summary.ts', 10, 'Import grouping adjusted'],
      ['src/routes/health-check.ts', 7, 'Static response header order updated'],
      ['src/routes/version-info.ts', 13, 'Build tag comment updated'],
      ['src/i18n/common-labels.ts', 44, 'Punctuation normalized in helper copy'],
      ['src/i18n/tooltip-copy.ts', 29, 'Typo fixed in secondary tooltip'],
    ];

    var items = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var idx = String(i + 1).padStart(2, '0');
      items.push({
        id: 'low-' + idx,
        path: f[0],
        line: f[1],
        priorityRank: 3,
        categoryRank: 6,
        epistemic: 'inference',
        title: {
          en: 'Low-risk diff · ' + f[0],
          vi: 'Khác biệt ít rủi ro · ' + f[0],
        },
        reason: {
          en: f[2] + ' (no behavioral regression signal detected).',
          vi: f[2] + ' (chưa thấy tín hiệu sai khác hành vi).',
        },
        sources: [
          {
            id: 'src-low-' + idx,
            kind: 'diff',
            scopeKey: 'path:' + f[0],
            path: f[0],
            line: f[1],
            label: {
              en: 'Diff AST · ' + f[0] + ':' + f[1],
              vi: 'Diff AST · ' + f[0] + ':' + f[1],
            },
            actionKind: 'code',
          },
        ],
        snippets: {},
      });
      items[items.length - 1].snippets[f[0]] = {
        path: f[0],
        citedLine: f[1],
        lines: [
          [f[1] - 2, '// Simulated low-risk cleanup hunk'],
          [f[1] - 1, 'export function helper_' + idx + '(value: string): string {'],
          [f[1], '  return value.trim(); // ' + f[2]],
          [f[1] + 1, '}'],
        ],
      };
    }
    return items;
  }

  function makeMainItems() {
    var blockers = [
      {
        id: 'blk-01-ci-unit',
        path: 'src/billing/rounding.ts',
        line: 14,
        priorityRank: 0,
        categoryRank: 1,
        epistemic: 'evidence',
        title: {
          en: 'HEAD CI failed · billing-unit (21.5892 != 21.59)',
          vi: 'CI trên HEAD lỗi · billing-unit (21.5892 != 21.59)',
        },
        reason: {
          en: 'Unit test assertion failed on current HEAD commit 9a4c1d2.',
          vi: 'Assertion kiểm thử đơn vị thất bại trên commit HEAD 9a4c1d2.',
        },
        sources: [
          {
            id: 's-ci-1',
            kind: 'ci',
            scopeKey: 'ci:billing-unit',
            path: 'src/billing/rounding.ts',
            line: 14,
            label: {
              en: 'Check "billing-unit" @ 9a4c1d2 · src/billing/rounding.ts:14',
              vi: 'Check "billing-unit" @ 9a4c1d2 · src/billing/rounding.ts:14',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/billing/rounding.ts': {
            path: 'src/billing/rounding.ts',
            citedLine: 14,
            lines: [
              [12, 'export function renewTotal(amount: number, tax: number): number {'],
              [13, '  const net = amount * 1.07946;'],
              [14, '  return net + tax; // removed roundMoney(net + tax) -> 21.5892 != 21.59'],
              [15, '}'],
            ],
          },
        },
      },
      {
        id: 'blk-02-syntax',
        path: 'src/webhooks/stripe-event.ts',
        line: 52,
        priorityRank: 0,
        categoryRank: 1,
        epistemic: 'evidence',
        title: {
          en: 'New syntax error · unexpected token in switch case',
          vi: 'Lỗi cú pháp mới · token không hợp lệ trong nhánh switch',
        },
        reason: {
          en: 'TypeScript parser reported syntax failure introduced in this PR.',
          vi: 'Bộ phân tích TypeScript báo lỗi cú pháp mới phát sinh trong PR này.',
        },
        sources: [
          {
            id: 's-syn-2',
            kind: 'ast',
            scopeKey: 'path:src/webhooks/stripe-event.ts',
            path: 'src/webhooks/stripe-event.ts',
            line: 52,
            label: {
              en: 'AST syntax check · src/webhooks/stripe-event.ts:52',
              vi: 'Kiểm tra cú pháp AST · src/webhooks/stripe-event.ts:52',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/webhooks/stripe-event.ts': {
            path: 'src/webhooks/stripe-event.ts',
            citedLine: 52,
            lines: [
              [50, '  switch (event.type) {'],
              [51, "    case 'invoice.paid':"],
              [52, '      return handlePaid(event.data // missing closing parenthesis'],
              [53, '  }'],
            ],
          },
        },
      },
      {
        id: 'blk-03-behavior',
        path: 'src/pricing/discount.ts',
        line: 22,
        priorityRank: 0,
        categoryRank: 2,
        epistemic: 'evidence',
        title: {
          en: 'Behavior check failed · coupon cap exceeded (25% vs 10%)',
          vi: 'Sai lệch hành vi · vượt trần giảm giá (25% thay vì 10%)',
        },
        reason: {
          en: 'Expected output from PR verification fixture does not match actual calculation.',
          vi: 'Kết quả kỳ vọng trong fixture kiểm chứng không khớp phép tính hiện tại.',
        },
        sources: [
          {
            id: 's-beh-3',
            kind: 'behavior',
            scopeKey: 'path:src/pricing/discount.ts',
            path: 'src/pricing/discount.ts',
            line: 22,
            label: {
              en: 'Behavior case REQ-DISCOUNT · src/pricing/discount.ts:22',
              vi: 'Ca hành vi REQ-DISCOUNT · src/pricing/discount.ts:22',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/pricing/discount.ts': {
            path: 'src/pricing/discount.ts',
            citedLine: 22,
            lines: [
              [20, 'export function applyDiscount(price: number, pct: number): number {'],
              [21, '  // Previous guard: Math.min(pct, 0.1)'],
              [22, '  return price * (1 - pct); // allows 25% uncapped discount'],
              [23, '}'],
            ],
          },
        },
      },
      {
        id: 'blk-04-reviewer-fail',
        path: 'src/auth/session-guard.ts',
        line: 38,
        priorityRank: 0,
        categoryRank: 2,
        epistemic: 'evidence',
        title: {
          en: 'Reviewer marked FAIL · expired lease still accepted',
          vi: 'Reviewer đánh FAIL · lease hết hạn vẫn được chấp nhận',
        },
        reason: {
          en: 'Human reviewer confirmed lease expiry check is bypassed on retry.',
          vi: 'Reviewer xác nhận kiểm tra hết hạn lease bị bỏ qua khi retry.',
        },
        sources: [
          {
            id: 's-rev-4',
            kind: 'review',
            scopeKey: 'path:src/auth/session-guard.ts',
            path: 'src/auth/session-guard.ts',
            line: 38,
            label: {
              en: 'Reviewer finding #R4 · src/auth/session-guard.ts:38',
              vi: 'Phát hiện reviewer #R4 · src/auth/session-guard.ts:38',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/auth/session-guard.ts': {
            path: 'src/auth/session-guard.ts',
            citedLine: 38,
            lines: [
              [36, 'export function isLeaseValid(lease: Lease, isRetry: boolean): boolean {'],
              [37, '  if (!lease) return false;'],
              [38, '  if (isRetry) return true; // skips lease.expiresAt > Date.now()'],
              [39, '  return lease.expiresAt > Date.now();'],
              [40, '}'],
            ],
          },
        },
      },
      {
        id: 'blk-05-contract',
        path: 'src/payments/charge-client.ts',
        line: 61,
        priorityRank: 0,
        categoryRank: 4,
        epistemic: 'evidence',
        title: {
          en: 'TS contract mismatch · idempotencyKey removed from ChargeRequest',
          vi: 'Lệch hợp đồng TS · xóa idempotencyKey khỏi ChargeRequest',
        },
        reason: {
          en: 'Breaking signature change against public billing client contract.',
          vi: 'Thay đổi chữ ký phá vỡ tương thích hợp đồng client thanh toán.',
        },
        sources: [
          {
            id: 's-con-5',
            kind: 'contract',
            scopeKey: 'path:src/payments/charge-client.ts',
            path: 'src/payments/charge-client.ts',
            line: 61,
            label: {
              en: 'Contract diff · src/payments/charge-client.ts:61',
              vi: 'Khác biệt hợp đồng · src/payments/charge-client.ts:61',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/payments/charge-client.ts': {
            path: 'src/payments/charge-client.ts',
            citedLine: 61,
            lines: [
              [59, 'export async function submitCharge(req: {'],
              [60, '  amount: number;'],
              [61, '  currency: string; // removed required idempotencyKey: string'],
              [62, '}) {'],
            ],
          },
        },
      },
      {
        id: 'blk-06-missing-await',
        path: 'src/orders/checkout-flow.ts',
        line: 88,
        priorityRank: 0,
        categoryRank: 4,
        epistemic: 'inference',
        title: {
          en: 'Removed await on chargeCustomer() before marking order paid',
          vi: 'Bỏ await ở chargeCustomer() trước khi đánh dấu đơn đã thanh toán',
        },
        reason: {
          en: 'AST diff detected async call without await; order status may commit before payment settles.',
          vi: 'Diff AST phát hiện lời gọi bất đồng bộ thiếu await; trạng thái đơn có thể ghi sớm.',
        },
        sources: [
          {
            id: 's-aw-6',
            kind: 'ast',
            scopeKey: 'path:src/orders/checkout-flow.ts',
            path: 'src/orders/checkout-flow.ts',
            line: 88,
            label: {
              en: 'AST await diff · src/orders/checkout-flow.ts:88',
              vi: 'Diff AST await · src/orders/checkout-flow.ts:88',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/orders/checkout-flow.ts': {
            path: 'src/orders/checkout-flow.ts',
            citedLine: 88,
            lines: [
              [86, 'export async function completeCheckout(order: Order) {'],
              [87, '  // Previous: await chargeCustomer(order);'],
              [88, '  chargeCustomer(order); // unawaited promise'],
              [89, '  return markOrderPaid(order.id);'],
              [90, '}'],
            ],
          },
        },
      },
      {
        id: 'blk-07-removed-guard',
        path: 'src/ledger/reconcile.ts',
        line: 44,
        priorityRank: 0,
        categoryRank: 4,
        epistemic: 'inference',
        title: {
          en: 'Null guard removed before accessing ledger.settlementBatch',
          vi: 'Bỏ kiểm tra null trước khi truy cập ledger.settlementBatch',
        },
        reason: {
          en: 'AST guard check flagged unguarded dereference on nullable record.',
          vi: 'Kiểm tra guard AST phát hiện truy cập thuộc tính có thể null.',
        },
        sources: [
          {
            id: 's-grd-7',
            kind: 'ast',
            scopeKey: 'path:src/ledger/reconcile.ts',
            path: 'src/ledger/reconcile.ts',
            line: 44,
            label: {
              en: 'AST guard diff · src/ledger/reconcile.ts:44',
              vi: 'Diff AST guard · src/ledger/reconcile.ts:44',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/ledger/reconcile.ts': {
            path: 'src/ledger/reconcile.ts',
            citedLine: 44,
            lines: [
              [42, 'export function settle(ledger: Ledger | null) {'],
              [43, '  // Removed: if (!ledger) return null;'],
              [44, '  return ledger.settlementBatch.commit();'],
              [45, '}'],
            ],
          },
        },
      },
    ];

    var risks = [
      {
        id: 'rsk-01-conflict',
        path: 'src/billing/feature-flags.ts',
        line: 16,
        priorityRank: 1,
        categoryRank: 2,
        epistemic: 'evidence',
        title: {
          en: 'Issue #410 <-> PR #512 conflict · newDiscountEngine enabled',
          vi: 'Mâu thuẫn Issue #410 <-> PR #512 · bật newDiscountEngine',
        },
        reason: {
          en: 'Issue #410 requires newDiscountEngine=false; PR sets it to true.',
          vi: 'Issue #410 yêu cầu newDiscountEngine=false; PR lại đặt true.',
        },
        sources: [
          {
            id: 's-cf-1',
            kind: 'issue',
            scopeKey: 'issue:410',
            label: { en: 'Issue #410', vi: 'Issue #410' },
          },
          {
            id: 's-cf-2',
            kind: 'code',
            scopeKey: 'path:src/billing/feature-flags.ts',
            path: 'src/billing/feature-flags.ts',
            line: 16,
            label: {
              en: 'src/billing/feature-flags.ts:16',
              vi: 'src/billing/feature-flags.ts:16',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/billing/feature-flags.ts': {
            path: 'src/billing/feature-flags.ts',
            citedLine: 16,
            lines: [
              [14, 'export const flags = {'],
              [15, '  enableRetryV2: true,'],
              [16, '  newDiscountEngine: true, // Issue #410 expects false'],
              [17, '};'],
            ],
          },
        },
      },
      {
        id: 'rsk-02-freq',
        path: 'src/sync/retry-queue.ts',
        line: 29,
        priorityRank: 1,
        categoryRank: 4,
        epistemic: 'inference',
        title: {
          en: 'Call frequency changed · emitMetrics() moved inside loop',
          vi: 'Đổi tần suất gọi · emitMetrics() bị đưa vào trong vòng lặp',
        },
        reason: {
          en: 'AST diff indicates call executes once per item instead of once per batch.',
          vi: 'Diff AST cho thấy hàm chạy mỗi phần tử thay vì mỗi lô.',
        },
        sources: [
          {
            id: 's-frq-1',
            kind: 'ast',
            scopeKey: 'path:src/sync/retry-queue.ts',
            path: 'src/sync/retry-queue.ts',
            line: 29,
            label: {
              en: 'AST frequency · src/sync/retry-queue.ts:29',
              vi: 'AST tần suất · src/sync/retry-queue.ts:29',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/sync/retry-queue.ts': {
            path: 'src/sync/retry-queue.ts',
            citedLine: 29,
            lines: [
              [27, 'for (const job of jobs) {'],
              [28, '  processJob(job);'],
              [29, '  emitMetrics(job.id); // previously outside loop'],
              [30, '}'],
            ],
          },
        },
      },
      {
        id: 'rsk-03-unlinked',
        path: 'src/admin/export-csv.ts',
        line: 19,
        priorityRank: 1,
        categoryRank: 4,
        epistemic: 'inference',
        title: {
          en: 'Unlinked behavior change · CSV column delimiter changed',
          vi: 'Thay đổi chưa gắn yêu cầu · đổi dấu phân cách CSV',
        },
        reason: {
          en: 'No requirement or PR note mentions altering CSV delimiter from comma to semicolon.',
          vi: 'Không có yêu cầu hay mô tả PR nào nhắc tới việc đổi dấu phẩy sang chấm phẩy.',
        },
        sources: [
          {
            id: 's-unl-1',
            kind: 'diff',
            scopeKey: 'path:src/admin/export-csv.ts',
            path: 'src/admin/export-csv.ts',
            line: 19,
            label: {
              en: 'Diff AST · src/admin/export-csv.ts:19',
              vi: 'Diff AST · src/admin/export-csv.ts:19',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/admin/export-csv.ts': {
            path: 'src/admin/export-csv.ts',
            citedLine: 19,
            lines: [
              [17, 'export function formatRow(cols: string[]): string {'],
              [18, "  // Previous: cols.join(',')"],
              [19, "  return cols.join(';');"],
              [20, '}'],
            ],
          },
        },
      },
    ];

    var missing = [
      {
        id: 'mis-01-skipped',
        path: 'infra/db/20261229_billing.sql',
        line: 0,
        priorityRank: 2,
        categoryRank: 3,
        epistemic: 'missing_data',
        title: {
          en: '3 non-JS/TS files outside AST scope (.sql, .tf, .yaml)',
          vi: '3 tệp ngoài JS/TS chưa được phân tích AST (.sql, .tf, .yaml)',
        },
        reason: {
          en: 'Static JS/TS analyzer skips non-code infrastructure files; review manually.',
          vi: 'Bộ phân tích tĩnh JS/TS bỏ qua tệp hạ tầng/SQL; cần review thủ công.',
        },
        sources: [
          {
            id: 's-skp-1',
            kind: 'scope',
            scopeKey: 'scope:skipped',
            label: {
              en: 'Scope metadata (skipped: 3)',
              vi: 'Metadata phạm vi (bỏ qua: 3)',
            },
            actionKind: 'scope',
          },
        ],
        snippets: {},
      },
      {
        id: 'mis-02-coverage',
        path: 'src/billing/rounding.ts',
        line: 14,
        priorityRank: 2,
        categoryRank: 5,
        epistemic: 'missing_data',
        title: {
          en: 'Partial coverage data · negative currency branch untested',
          vi: 'Dữ liệu kiểm thử chưa đủ · nhánh tiền tệ âm chưa có test',
        },
        reason: {
          en: 'Coverage report marks branch as unknown/unverified for this HEAD.',
          vi: 'Báo cáo độ phủ đánh dấu nhánh này chưa xác minh trên HEAD hiện tại.',
        },
        sources: [
          {
            id: 's-cov-1',
            kind: 'coverage',
            scopeKey: 'path:src/billing/rounding.ts',
            path: 'src/billing/rounding.ts',
            line: 14,
            label: {
              en: 'Coverage metadata · src/billing/rounding.ts:14',
              vi: 'Metadata coverage · src/billing/rounding.ts:14',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/billing/rounding.ts': {
            path: 'src/billing/rounding.ts',
            citedLine: 14,
            lines: [
              [12, 'export function renewTotal(amount: number, tax: number): number {'],
              [13, '  const net = amount * 1.07946;'],
              [14, '  return net + tax; // negative currency branch untested'],
              [15, '}'],
            ],
          },
        },
      },
    ];

    return blockers.concat(risks, missing, makeLowRiskItems());
  }

  function makeMissingIncompleteItems() {
    return [
      {
        id: 'm2-ci-pending',
        path: '',
        line: 0,
        priorityRank: 0,
        categoryRank: 1,
        epistemic: 'missing_data',
        title: {
          en: 'HEAD CI missing / pending on a1b2c3d4',
          vi: 'CI trên HEAD đang thiếu / chờ chạy (a1b2c3d4)',
        },
        reason: {
          en: 'No passing check-run proof exists for the current HEAD SHA.',
          vi: 'Chưa có bằng chứng check-run đạt cho đúng SHA HEAD hiện tại.',
        },
        sources: [
          {
            id: 'm2-s-ci',
            kind: 'ci',
            scopeKey: 'ci:head',
            label: { en: 'GitHub CI @ a1b2c3d4 (pending)', vi: 'GitHub CI @ a1b2c3d4 (đang chờ)' },
            actionKind: 'scope',
          },
        ],
        snippets: {},
      },
      {
        id: 'm2-conflict',
        path: 'src/tax.ts',
        line: 18,
        priorityRank: 1,
        categoryRank: 2,
        epistemic: 'evidence',
        title: {
          en: 'Issue #410 <-> PR #518 conflict on VAT rounding rule',
          vi: 'Mâu thuẫn Issue #410 <-> PR #518 về quy tắc làm tròn VAT',
        },
        reason: {
          en: 'Issue #410 mandates round-half-up; PR #518 truncates decimals.',
          vi: 'Issue #410 yêu cầu làm tròn nửa lên; PR #518 lại cắt thập phân.',
        },
        sources: [
          {
            id: 'm2-s-iss',
            kind: 'issue',
            scopeKey: 'issue:410',
            label: { en: 'Issue #410', vi: 'Issue #410' },
          },
          {
            id: 'm2-s-code',
            kind: 'code',
            scopeKey: 'path:src/tax.ts',
            path: 'src/tax.ts',
            line: 18,
            label: { en: 'src/tax.ts:18', vi: 'src/tax.ts:18' },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/tax.ts': {
            path: 'src/tax.ts',
            citedLine: 18,
            lines: [
              [16, 'export function computeVat(total: number): number {'],
              [17, '  // Issue #410: half-up rounding to 2 decimals'],
              [18, '  return Math.trunc(total * 10) / 100;'],
              [19, '}'],
            ],
          },
        },
      },
      {
        id: 'm2-issue-cap',
        path: '',
        line: 0,
        priorityRank: 2,
        categoryRank: 5,
        epistemic: 'missing_data',
        title: {
          en: 'Linked requirements capped (cappedRefs: 2 issues omitted)',
          vi: 'Yêu cầu liên kết bị cắt trần (cappedRefs: bỏ qua 2 issue)',
        },
        reason: {
          en: 'API cap prevented loading all linked issues; acceptance criteria may be incomplete.',
          vi: 'Giới hạn API ngăn nạp hết các issue liên kết; tiêu chí có thể chưa đầy đủ.',
        },
        sources: [
          {
            id: 'm2-s-cap',
            kind: 'context',
            scopeKey: 'context:cappedRefs',
            label: { en: 'GitHub context · cappedRefs', vi: 'Ngữ cảnh GitHub · cappedRefs' },
            actionKind: 'scope',
          },
        ],
        snippets: {},
      },
      {
        id: 'm2-diff-incomplete',
        path: '',
        line: 0,
        priorityRank: 2,
        categoryRank: 3,
        epistemic: 'missing_data',
        title: {
          en: 'Diff scope incomplete (12 changed files unverified, 3 skipped)',
          vi: 'Phạm vi diff chưa đủ (12 tệp chưa xác minh, 3 tệp bỏ qua)',
        },
        reason: {
          en: 'PR hit GitHub file fetch cap and includes non-JS/TS files (.sql, .tf, .yaml).',
          vi: 'PR chạm trần tệp GitHub và có tệp ngoài JS/TS (.sql, .tf, .yaml).',
        },
        sources: [
          {
            id: 'm2-s-sc',
            kind: 'scope',
            scopeKey: 'scope:incomplete',
            label: { en: 'GitHub PR scope (incomplete)', vi: 'Phạm vi PR GitHub (chưa đủ)' },
            actionKind: 'scope',
          },
        ],
        snippets: {},
      },
      {
        id: 'm2-unlinked-ast',
        path: 'src/tax.ts',
        line: 42,
        priorityRank: 2,
        categoryRank: 4,
        epistemic: 'inference',
        title: {
          en: 'Unlinked branch change · exempt region check altered',
          vi: 'Nhánh chưa gắn task · thay đổi kiểm tra khu vực miễn thuế',
        },
        reason: {
          en: 'Static AST detected modified conditional with no matching requirement line.',
          vi: 'AST tĩnh phát hiện điều kiện bị sửa nhưng không có yêu cầu tương ứng.',
        },
        sources: [
          {
            id: 'm2-s-ast',
            kind: 'ast',
            scopeKey: 'path:src/tax.ts',
            path: 'src/tax.ts',
            line: 42,
            label: { en: 'AST diff · src/tax.ts:42', vi: 'Diff AST · src/tax.ts:42' },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/tax.ts': {
            path: 'src/tax.ts',
            citedLine: 42,
            lines: [
              [40, 'export function isTaxExempt(region: string): boolean {'],
              [41, "  // Added 'ZZ' without issue reference"],
              [42, "  return region === 'EX' || region === 'ZZ';"],
              [43, '}'],
            ],
          },
        },
      },
    ];
  }

  function makeZeroRiskMissingItems() {
    return [
      {
        id: 'z-ci-pending',
        path: '',
        line: 0,
        priorityRank: 2,
        categoryRank: 1,
        epistemic: 'missing_data',
        title: {
          en: 'HEAD CI pending · no test proof on c0ffee12',
          vi: 'CI trên HEAD đang chờ · chưa có bằng chứng test (c0ffee12)',
        },
        reason: {
          en: 'Zero risks found so far, but CI has not finished on HEAD.',
          vi: 'Chưa thấy rủi ro, nhưng CI chưa hoàn tất trên HEAD.',
        },
        sources: [
          {
            id: 'z-s-ci',
            kind: 'ci',
            scopeKey: 'ci:pending',
            label: { en: 'GitHub CI @ c0ffee12', vi: 'GitHub CI @ c0ffee12' },
            actionKind: 'scope',
          },
        ],
        snippets: {},
      },
      {
        id: 'z-skipped',
        path: '',
        line: 0,
        priorityRank: 2,
        categoryRank: 3,
        epistemic: 'missing_data',
        title: {
          en: '4 non-JS/TS files skipped · scope incomplete',
          vi: '4 tệp ngoài JS/TS bị bỏ qua · phạm vi chưa đủ',
        },
        reason: {
          en: 'SQL migrations and Terraform configs are outside static analyzer coverage.',
          vi: 'Tệp SQL migration và Terraform nằm ngoài phạm vi phân tích tĩnh.',
        },
        sources: [
          {
            id: 'z-s-skp',
            kind: 'scope',
            scopeKey: 'scope:skipped',
            label: { en: 'Scope metadata (skipped: 4)', vi: 'Metadata phạm vi (bỏ qua: 4)' },
            actionKind: 'scope',
          },
        ],
        snippets: {},
      },
    ];
  }

  function makeHeadChangedItems() {
    return [
      {
        id: 'hc-banner',
        path: '',
        line: 0,
        priorityRank: 0,
        categoryRank: 0,
        epistemic: 'missing_data',
        isHeadChangedCard: true,
        title: {
          en: 'HEAD changed since snapshot loaded (9a4c1d2 -> e7b3f80)',
          vi: 'HEAD đã thay đổi từ khi nạp snapshot (9a4c1d2 -> e7b3f80)',
        },
        reason: {
          en: 'Prior evidence is marked stale and excluded from valid counts until reloaded.',
          vi: 'Bằng chứng cũ được gắn nhãn cũ và tách khỏi số đếm hợp lệ cho tới khi nạp lại.',
        },
        sources: [
          {
            id: 'hc-s-meta',
            kind: 'freshness',
            scopeKey: 'freshness:head',
            label: {
              en: 'Snapshot freshness · old 9a4c1d2 vs HEAD e7b3f80',
              vi: 'Độ mới snapshot · cũ 9a4c1d2 vs HEAD e7b3f80',
            },
            actionKind: 'reload',
          },
        ],
        snippets: {},
      },
      {
        id: 'hc-old-ci',
        path: 'src/billing/rounding.ts',
        line: 14,
        priorityRank: 1,
        categoryRank: 1,
        epistemic: 'evidence',
        fromOldHead: true,
        oldHeadSha: '9a4c1d2',
        newHeadSha: 'e7b3f80',
        title: {
          en: 'Check "billing-unit" failed on old HEAD 9a4c1d2',
          vi: 'Check "billing-unit" lỗi trên HEAD cũ 9a4c1d2',
        },
        reason: {
          en: 'Outdated snapshot — re-verify on latest HEAD e7b3f80.',
          vi: 'Snapshot cũ — cần kiểm chứng lại trên HEAD mới e7b3f80.',
        },
        sources: [
          {
            id: 'hc-s-1',
            kind: 'ci',
            scopeKey: 'path:src/billing/rounding.ts',
            path: 'src/billing/rounding.ts',
            line: 14,
            label: {
              en: 'Old snapshot 9a4c1d2 · src/billing/rounding.ts:14',
              vi: 'Snapshot cũ 9a4c1d2 · src/billing/rounding.ts:14',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/billing/rounding.ts': {
            path: 'src/billing/rounding.ts',
            citedLine: 14,
            lines: [
              [12, '// OLD SNAPSHOT 9a4c1d2 (NOT current HEAD e7b3f80)'],
              [13, 'export function renewTotal(amount: number, tax: number): number {'],
              [14, '  return amount * 1.07946 + tax;'],
              [15, '}'],
            ],
          },
        },
      },
      {
        id: 'hc-old-secret-snap',
        path: 'src/secret-billing.ts',
        line: 27,
        priorityRank: 1,
        categoryRank: 4,
        epistemic: 'inference',
        fromOldHead: true,
        oldHeadSha: '9a4c1d2',
        newHeadSha: 'e7b3f80',
        title: {
          en: 'Removed guard in src/secret-billing.ts (CANARY_OLD_SNAP_883)',
          vi: 'Bỏ guard ở src/secret-billing.ts (CANARY_OLD_SNAP_883)',
        },
        reason: {
          en: 'Outdated snapshot — CANARY_OLD_SNAP_883 must be scrubbed if old path is revoked.',
          vi: 'Snapshot cũ — CANARY_OLD_SNAP_883 phải bị xóa nếu đường dẫn cũ bị thu hồi.',
        },
        sources: [
          {
            id: 'hc-s-oldsec',
            kind: 'ast',
            scopeKey: 'path:src/secret-billing.ts',
            path: 'src/secret-billing.ts',
            line: 27,
            label: {
              en: 'Old snapshot 9a4c1d2 · src/secret-billing.ts:27 (CANARY_OLD_SNAP_883)',
              vi: 'Snapshot cũ 9a4c1d2 · src/secret-billing.ts:27 (CANARY_OLD_SNAP_883)',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/secret-billing.ts': {
            path: 'src/secret-billing.ts',
            citedLine: 27,
            lines: [
              [25, '// OLD SNAPSHOT 9a4c1d2'],
              [26, 'export function secretCharge() {'],
              [27, '  return "CANARY_OLD_SNAP_883";'],
              [28, '}'],
            ],
          },
        },
      },
    ];
  }

  function makePrivateRevokeItems() {
    return [
      {
        id: 'prv-multi-conflict',
        path: 'src/pricing.ts',
        line: 18,
        priorityRank: 1,
        categoryRank: 2,
        epistemic: 'evidence',
        requiresBothSourcesForConflict: true,
        downgradeOnSingleSource: {
          priorityRank: 2,
          categoryRank: 4,
          epistemic: 'inference',
          title: {
            en: 'Tax rounding changed in src/pricing.ts (linked requirement unavailable)',
            vi: 'Đổi cách làm tròn thuế tại src/pricing.ts (không có nguồn yêu cầu)',
          },
          reason: {
            en: 'Single permitted source remains; cross-source conflict cannot be verified.',
            vi: 'Chỉ còn 1 nguồn được phép; không thể xác minh mâu thuẫn chéo giữa 2 nguồn.',
          },
        },
        title: {
          en: 'Issue #410 <-> PR #604 conflict · CANARY_ISSUE_SECRET_991',
          vi: 'Mâu thuẫn Issue #410 <-> PR #604 · CANARY_ISSUE_SECRET_991',
        },
        reason: {
          en: 'Issue #410 (CANARY_ISSUE_SECRET_991) disagrees with src/pricing.ts:18 rounding.',
          vi: 'Issue #410 (CANARY_ISSUE_SECRET_991) trái với làm tròn tại src/pricing.ts:18.',
        },
        sources: [
          {
            id: 'prv-s-issue',
            kind: 'issue',
            scopeKey: 'issue:410',
            label: {
              en: 'Issue #410 · CANARY_ISSUE_SECRET_991',
              vi: 'Issue #410 · CANARY_ISSUE_SECRET_991',
            },
          },
          {
            id: 'prv-s-pricing',
            kind: 'code',
            scopeKey: 'path:src/pricing.ts',
            path: 'src/pricing.ts',
            line: 18,
            label: {
              en: 'PR #604 · src/pricing.ts:18',
              vi: 'PR #604 · src/pricing.ts:18',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/pricing.ts': {
            path: 'src/pricing.ts',
            citedLine: 18,
            lines: [
              [16, 'export function roundTax(value: number): number {'],
              [17, '  // Verify against requirement when access is available'],
              [18, '  return Math.floor(value * 100) / 100;'],
              [19, '}'],
            ],
          },
        },
      },
      {
        id: 'prv-multi-ci-code',
        path: 'src/canary-vault.ts',
        line: 44,
        priorityRank: 0,
        categoryRank: 1,
        epistemic: 'evidence',
        title: {
          en: 'Check "billing-unit" failed · calculateVaultFee in src/canary-vault.ts (CANARY_VAULT_TOKEN_772)',
          vi: 'Check "billing-unit" lỗi · calculateVaultFee tại src/canary-vault.ts (CANARY_VAULT_TOKEN_772)',
        },
        reason: {
          en: 'Failure involves src/canary-vault.ts:44 (CANARY_VAULT_TOKEN_772) and src/pricing.ts:12.',
          vi: 'Lỗi liên quan tới src/canary-vault.ts:44 (CANARY_VAULT_TOKEN_772) và src/pricing.ts:12.',
        },
        rebuiltTitleOnSourceFilter: {
          en: 'Check "billing-unit" failed on permitted source src/pricing.ts:12',
          vi: 'Check "billing-unit" lỗi trên nguồn còn quyền src/pricing.ts:12',
        },
        rebuiltReasonOnSourceFilter: {
          en: 'Recomputed strictly from remaining permitted source(s); revoked sources removed.',
          vi: 'Đã tính lại hoàn toàn từ nguồn còn quyền; nguồn bị thu hồi đã được loại bỏ.',
        },
        sources: [
          {
            id: 'prv-s-vault',
            kind: 'code',
            scopeKey: 'path:src/canary-vault.ts',
            path: 'src/canary-vault.ts',
            line: 44,
            symbol: 'calculateVaultFee',
            label: {
              en: 'src/canary-vault.ts:44 (calculateVaultFee · CANARY_VAULT_TOKEN_772)',
              vi: 'src/canary-vault.ts:44 (calculateVaultFee · CANARY_VAULT_TOKEN_772)',
            },
            actionKind: 'code',
          },
          {
            id: 'prv-s-ci-pricing',
            kind: 'ci_code',
            scopeKey: 'path:src/pricing.ts',
            path: 'src/pricing.ts',
            line: 12,
            label: {
              en: 'Check "billing-unit" @ d4e5f6a · src/pricing.ts:12',
              vi: 'Check "billing-unit" @ d4e5f6a · src/pricing.ts:12',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/canary-vault.ts': {
            path: 'src/canary-vault.ts',
            citedLine: 44,
            lines: [
              [42, 'export function calculateVaultFee() {'],
              [43, '  const token = "CANARY_VAULT_TOKEN_772";'],
              [44, '  return token;'],
              [45, '}'],
            ],
          },
          'src/pricing.ts': {
            path: 'src/pricing.ts',
            citedLine: 12,
            lines: [
              [10, 'export function unitSubtotal(price: number, qty: number): number {'],
              [11, '  // Permitted file target rebound after partial revoke'],
              [12, '  return price * qty;'],
              [13, '}'],
            ],
          },
        },
      },
      {
        id: 'prv-vault-only-blocker',
        path: 'src/canary-vault.ts',
        line: 80,
        priorityRank: 0,
        categoryRank: 2,
        epistemic: 'evidence',
        isHumanConfirmedBlocker: true,
        title: {
          en: 'Confirmed blocker · calculateVaultFee leaks CANARY_VAULT_TOKEN_772',
          vi: 'Lỗi chặn đã xác nhận · calculateVaultFee lộ CANARY_VAULT_TOKEN_772',
        },
        reason: {
          en: 'Human-confirmed blocker in src/canary-vault.ts:80.',
          vi: 'Lỗi chặn được reviewer xác nhận trong src/canary-vault.ts:80.',
        },
        sources: [
          {
            id: 'prv-s-vault-only',
            kind: 'review',
            scopeKey: 'path:src/canary-vault.ts',
            path: 'src/canary-vault.ts',
            line: 80,
            symbol: 'calculateVaultFee',
            label: {
              en: 'src/canary-vault.ts:80 (CANARY_VAULT_TOKEN_772)',
              vi: 'src/canary-vault.ts:80 (CANARY_VAULT_TOKEN_772)',
            },
            actionKind: 'code',
          },
        ],
        snippets: {
          'src/canary-vault.ts': {
            path: 'src/canary-vault.ts',
            citedLine: 80,
            lines: [
              [78, 'function dumpSecret() {'],
              [79, '  return "CANARY_VAULT_TOKEN_772";'],
              [80, '}'],
            ],
          },
        },
      },
      {
        id: 'prv-partial-notice',
        path: '',
        line: 0,
        priorityRank: 0,
        categoryRank: 0,
        epistemic: 'missing_data',
        onlyWhenPartialRevoke: true,
        title: {
          en: 'Partial access revoked — excluded sources scrubbed from overview',
          vi: 'Đã thu hồi một phần quyền — nguồn bị loại đã được xóa sạch khỏi tổng quan',
        },
        reason: {
          en: 'Titles, classifications, reasons, counts, and code links were recomputed from remaining permitted sources.',
          vi: 'Tiêu đề, phân loại, lý do, số đếm và liên kết mã đã được tính lại từ các nguồn còn quyền.',
        },
        sources: [
          {
            id: 'prv-s-notice',
            kind: 'access',
            scopeKey: 'access:notice',
            label: {
              en: 'Private bridge permission state (partial revoke)',
              vi: 'Trạng thái quyền Private bridge (thu hồi một phần)',
            },
            actionKind: 'scope',
          },
        ],
        snippets: {},
      },
    ];
  }

  var SCENARIOS = {
    'main-large-overflow': {
      id: 'main-large-overflow',
      group: 'main',
      prLabel: 'PR #512 · acme/billing-core',
      headSha: '9a4c1d2',
      filesChanged: 42,
      headChanged: false,
      fullRevoke: null,
      adviceStatus: 'ready',
      items: makeMainItems(),
    },
    'missing-incomplete': {
      id: 'missing-incomplete',
      group: 'missing',
      prLabel: 'PR #518 · acme/billing-core',
      headSha: 'a1b2c3d4',
      filesChanged: 19,
      headChanged: false,
      fullRevoke: null,
      adviceStatus: 'partial',
      items: makeMissingIncompleteItems(),
    },
    'missing-zero-risks': {
      id: 'missing-zero-risks',
      group: 'missing',
      prLabel: 'PR #521 · acme/billing-core',
      headSha: 'c0ffee12',
      filesChanged: 4,
      headChanged: false,
      fullRevoke: null,
      adviceStatus: 'partial',
      items: makeZeroRiskMissingItems(),
    },
    'edge-head-changed': {
      id: 'edge-head-changed',
      group: 'edge',
      prLabel: 'PR #512 · acme/billing-core',
      headSha: '9a4c1d2 -> e7b3f80',
      filesChanged: 42,
      headChanged: true,
      oldHeadSha: '9a4c1d2',
      newHeadSha: 'e7b3f80',
      fullRevoke: null,
      adviceStatus: 'stale',
      items: makeHeadChangedItems(),
    },
    'edge-partial-revoke': {
      id: 'edge-partial-revoke',
      group: 'edge',
      prLabel: 'Private PR #604 · acme/vault-service',
      headSha: 'd4e5f6a',
      filesChanged: 9,
      headChanged: false,
      fullRevoke: null,
      adviceStatus: 'partial',
      items: makePrivateRevokeItems(),
    },
    'edge-full-revoke': {
      id: 'edge-full-revoke',
      group: 'edge',
      prLabel: 'Private PR #604 · acme/vault-service',
      headSha: 'd4e5f6a',
      filesChanged: 9,
      headChanged: false,
      fullRevoke: 'lease_expired',
      hiddenConfirmedBlockers: 2,
      adviceStatus: 'revoked',
      items: makePrivateRevokeItems(),
    },
  };

  root.DIFFFOX_V07_DATA = {
    simulated: true,
    canaries: CANARIES,
    i18n: I18N,
    scenarioOrder: [
      'main-large-overflow',
      'missing-incomplete',
      'missing-zero-risks',
      'edge-head-changed',
      'edge-partial-revoke',
      'edge-full-revoke',
    ],
    groupDefaultScenario: {
      main: 'main-large-overflow',
      missing: 'missing-incomplete',
      edge: 'edge-head-changed',
    },
    scenarios: SCENARIOS,
  };
})(typeof window !== 'undefined' ? window : globalThis);
