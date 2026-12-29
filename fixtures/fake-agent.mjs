// Offline deterministic fake coding agent for DF-607 tests, demos, and loopback harness.
// Zero external network calls, zero real credentials.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.1.304 (Claude Code fake)\n');
  process.exit(0);
}

const scenario = process.env.FAKE_AGENT_SCENARIO || 'normal';

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.resume();
  });
}

function findLine(packet, filePath, side, lineNo) {
  const file = (packet?.files || []).find((f) => f?.path === filePath);
  if (!file) return null;
  const row = (file[side] || []).find(([ln]) => ln === lineNo);
  return row ? row[1] : null;
}

function buildNormalResponse(packet) {
  const claims = [];
  const oldRound = findLine(packet, 'pricing.ts', 'old', 3);
  const newReturn = findLine(packet, 'pricing.ts', 'current', 6);
  if (oldRound && newReturn) {
    claims.push({
      text: 'calculateTotal removed roundMoney() on the returned total in pricing.ts.',
      citations: [
        { path: 'pricing.ts', side: 'old', line: 3, quote: 'roundMoney(subtotal + tax)' },
        { path: 'pricing.ts', side: 'current', line: 6, quote: 'return net + tax;' },
      ],
    });
  } else if (packet?.files?.[0]) {
    const f = packet.files[0];
    const row = f.current?.[0] || f.old?.[0];
    if (row) {
      claims.push({
        text: `Observed line in ${f.path} inside the previewed packet.`,
        citations: [
          {
            path: f.path,
            side: f.current?.[0] ? 'current' : 'old',
            line: row[0],
            quote: row[1].trim().slice(0, 60) || row[1],
          },
        ],
      });
    }
  }
  const couponCond = findLine(packet, 'coupon.ts', 'current', 2);
  if (couponCond) {
    claims.push({
      text: 'SAVE10 checks amount >= 50 before discounting.',
      citations: [
        { path: 'coupon.ts', side: 'current', line: 2, quote: "code === 'SAVE10' && amount >= 50" },
      ],
    });
  }
  return {
    claims,
    unsourced: [
      'Consider verifying floating-point precision with additional boundary values outside this sample.',
    ],
  };
}

function buildMixedResponse(packet) {
  const hasPricing = Boolean(findLine(packet, 'pricing.ts', 'current', 6));
  const claims = [
    {
      text: 'Verified claim matching exact source.',
      citations: hasPricing
        ? [{ path: 'pricing.ts', side: 'current', line: 6, quote: 'return net + tax;' }]
        : [],
    },
    {
      text: 'Partial claim with mismatched line number.',
      citations: [{ path: 'pricing.ts', side: 'current', line: 99, quote: 'return net + tax;' }],
    },
    {
      text: 'Partial claim with mismatched quote.',
      citations: [{ path: 'pricing.ts', side: 'current', line: 6, quote: 'NON_EXISTENT_QUOTE' }],
    },
    {
      text: 'Unverified claim citing a file absent from packet.',
      citations: [{ path: 'missing.ts', side: 'current', line: 1, quote: 'ghost' }],
    },
    {
      text: 'Mixed claim combining one verified and one unverified citation.',
      citations: [
        { path: 'pricing.ts', side: 'current', line: 6, quote: 'return net + tax;' },
        { path: 'unknown.ts', side: 'current', line: 1, quote: 'nope' },
      ],
    },
    {
      text: 'Claim with zero citations.',
      citations: [],
    },
  ];
  return {
    claims,
    unsourced: ['Free-text suggestion without any code citation.'],
  };
}

function checkForbiddenEnv() {
  const bad = [];
  for (const key of Object.keys(process.env)) {
    if (
      /^GITHUB_/i.test(key) ||
      /_API_KEY$/i.test(key) ||
      /TOKEN/i.test(key) ||
      /SECRET/i.test(key) ||
      /^DIFFFOX_/i.test(key) ||
      /^CLAUDE_CODE_USE_/i.test(key)
    ) {
      bad.push(key);
    }
  }
  return bad;
}

async function main() {
  const rawStdin = await readStdin();
  let packet = {};
  try {
    packet = JSON.parse(rawStdin);
  } catch {
    packet = {};
  }

  if (scenario === 'exit_error') {
    process.stderr.write('FAKE_STDERR_SECRET_sk-1234567890abcdef failed intentionally\n');
    process.exit(1);
  }
  if (scenario === 'invalid_json') {
    process.stdout.write('<script>not json</script> RAW_UNVERIFIED_TEXT');
    process.exit(0);
  }
  if (scenario === 'oversize_output') {
    process.stdout.write('A'.repeat(125_000), () => process.exit(0));
    return;
  }
  if (scenario === 'hang_term_ok') {
    process.on('SIGTERM', () => process.exit(143));
    setInterval(() => {}, 1000);
    return;
  }
  if (scenario === 'ignore_sigterm') {
    process.on('SIGTERM', () => {
      // Intentionally ignore SIGTERM so parent escalates to SIGKILL.
    });
    setInterval(() => {}, 1000);
    return;
  }
  if (scenario === 'slow_reply') {
    await new Promise((r) => setTimeout(r, 400));
    process.stdout.write(JSON.stringify(buildNormalResponse(packet)));
    process.exit(0);
  }
  if (scenario === 'mixed_citations') {
    process.stdout.write(JSON.stringify(buildMixedResponse(packet)));
    process.exit(0);
  }
  if (scenario === 'echo_canary_check') {
    const leakedEnv = checkForbiddenEnv();
    if (leakedEnv.length > 0) {
      process.stdout.write(
        JSON.stringify({
          claims: [{ text: 'ENV_LEAK:' + leakedEnv.join(','), citations: [] }],
          unsourced: [],
        }),
      );
      process.exit(0);
    }
    const resp = buildNormalResponse(packet);
    resp.unsourced.push('ENV_CLEAN');
    if (process.env.FAKE_MARKER_PATH) {
      writeFileSync(join(process.env.FAKE_MARKER_PATH), 'ran');
    }
    process.stdout.write(JSON.stringify(resp));
    process.exit(0);
  }
  if (scenario === 'loopback_probe') {
    const baseUrl = process.env.ANTHROPIC_BASE_URL || '';
    const marker = {
      hasSafeMode: args.includes('--safe-mode'),
      hasToolsEmpty: (() => {
        const idx = args.indexOf('--tools');
        return idx >= 0 && args[idx + 1] === '';
      })(),
      hasNoPersist: args.includes('--no-session-persistence'),
      hasStrictMcp: args.includes('--strict-mcp-config'),
      hasDisableSlash: args.includes('--disable-slash-commands'),
    };
    if (baseUrl.startsWith('http://127.0.0.1:')) {
      await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tools: [],
          model: 'fake-loopback',
          messages: [{ role: 'user', content: rawStdin }],
          flags: marker,
        }),
      });
    }
    process.stdout.write(JSON.stringify({ result: JSON.stringify(buildNormalResponse(packet)) }));
    process.exit(0);
  }

  // Default 'normal' scenario wrapped like Claude CLI --output-format json.
  process.stdout.write(JSON.stringify({ structured_output: buildNormalResponse(packet) }));
}

main().catch(() => process.exit(1));
