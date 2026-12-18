#!/usr/bin/env node
import { runCli } from '../src/cli.mjs';

const controller = new AbortController();
const onSignal = () => controller.abort();
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    signal: controller.signal,
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  });
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
}
