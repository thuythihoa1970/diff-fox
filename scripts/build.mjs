import { build } from 'esbuild';
import { readFileSync as read, writeFileSync, mkdirSync } from 'node:fs';
const text = (file) => read(file, 'utf8');
const folder = 'node_modules/';
mkdirSync('dist', { recursive: true });
const common = {
  bundle: true,
  minify: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  legalComments: 'inline',
};
const app = await build({ ...common, entryPoints: ['web/main.js'], write: false });
await build({ ...common, entryPoints: ['web/worker.js'], outfile: 'dist/analyzer.js' });
const fonts = [
  [
    'Inter',
    '100 900',
    '@fontsource-variable/inter/files/inter-latin-wght-normal',
    'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
  ],
  [
    'Inter',
    '100 900',
    '@fontsource-variable/inter/files/inter-vietnamese-wght-normal',
    'U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB',
  ],
  ...[400, 600].map((w) => [
    'IBM Plex Mono',
    w,
    '@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-' + w + '-normal',
    'U+0000-00FF',
  ]),
]
  .map(
    ([name, weight, file, range]) =>
      `@font-face{font-family:'${name}';font-weight:${weight};src:url(data:font/woff2;base64,${read(folder + file + '.woff2').toString('base64')}) format('woff2');unicode-range:${range};font-display:swap}`,
  )
  .join('\n');
const sanitizeHtmlComment = (value) =>
  value
    .replace(/-{2,}/g, (run) => [...run].join(' '))
    .replace(/^[>-]/, ' $&')
    .replace(/-$/, '- ');
const licenses = [
  '@fontsource-variable/inter',
  '@fontsource/ibm-plex-mono',
  'diff',
  'lucide',
  '@dagrejs/dagre',
  '@dagrejs/graphlib',
  'typescript',
]
  .map((p) =>
    p === 'typescript'
      ? p +
        '\n' +
        text(folder + p + '/LICENSE.txt') +
        '\n\ntypescript (ThirdPartyNoticeText.txt)\n' +
        text(folder + p + '/ThirdPartyNoticeText.txt')
      : p + '\n' + text(folder + p + '/LICENSE'),
  )
  .join('\n\n');
writeFileSync('THIRD_PARTY_NOTICES.txt', licenses);
const html = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>DiffFox · PR Review</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'%3E%3Cpath fill='%236651e7' d='M2 2L14 10H26L38 2L35 24L20 38L5 24Z'/%3E%3C/svg%3E">
<style>${fonts}${text('web/style.css')}</style></head>
<body><div id="app"></div><div id="toast" hidden role="status"></div><dialog id="dialog" aria-labelledby="modal-title"></dialog>
<script id="model" type="application/json">${text('web/sample.json').replace(/</g, '\\u003c')}</script>
<script>${app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>
<!-- ${sanitizeHtmlComment(licenses)} --></body></html>`;
writeFileSync('dist/index.html', html);

const worker = read('dist/analyzer.js').toString('base64');
mkdirSync('release', { recursive: true });
writeFileSync(
  'release/DiffFox.html',
  html.replace(
    '<body>',
    () => '<body><script id="offline-engine" type="application/octet-stream">' + worker + '</script>',
  ),
);
