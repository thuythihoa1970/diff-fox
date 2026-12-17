import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { server } from '../src/server.mjs';

const port = Number(process.env.PORT || 4173);
const { values } = parseArgs({ options: { pair: { type: 'string' } } });
let allowedOrigin, pair;
if (values.pair) {
  if (values.pair === 'file') allowedOrigin = 'null';
  else {
    const url = new URL(values.pair);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error('Use a trusted HTTPS origin or file for --pair.');
    allowedOrigin = url.origin;
  }
  pair = randomBytes(18).toString('hex');
}
server({ allowedOrigin, pair }).listen(port, '127.0.0.1', () => {
  console.log('DiffFox · http://127.0.0.1:' + port);
  if (pair) console.log('Pair only with ' + values.pair + ' · this session only\n' + pair);
});
