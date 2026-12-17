// Comparisons are deterministic. Decimal money is never rounded to fit an expectation.
const present = (x) => x !== undefined && x !== null;
export const observed = (r) => r?.observedUSD ?? r?.observed;
export const modes = {
  preserve: 'Giữ nguyên',
  change: 'Đổi có chủ đích',
  new: 'Hành vi mới',
  design: 'Đánh giá thiết kế',
};
function decimal(s) {
  if (typeof s !== 'string' || !/^-?\d+(\.\d+)?$/.test(s.trim())) return null;
  const [units, frac = ''] = s.trim().split('.');
  const n = units.replace(/^-?/, '').replace(/^0+(?=\d)/, '');
  const f = frac.replace(/0+$/, '');
  return (units.startsWith('-') && (n !== '0' || f) ? '-' : '') + n + (f ? '.' + f : '');
}
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object')
    return (
      '{' +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canon(v[k]))
        .join(',') +
      '}'
    );
  return JSON.stringify(v);
}
export function compare(s, mode, expected) {
  const a = s.base,
    b = s.head;
  const unknown = (reason) => ({ state: 'unknown', reason }),
    fail = (reason) => ({ state: 'fail', reason }),
    pass = (reason) => ({ state: 'pass', reason });
  if (!['new', 'preserve', 'change'].includes(mode) || !String(expected ?? '').trim())
    return unknown('Cần xác nhận kỳ vọng của task.');
  if (!b) return unknown('Thiếu kết quả HEAD.');
  if (b.status === 'pending') return unknown('Test HEAD đang chờ.');
  const mismatch = [a, b]
    .filter(Boolean)
    .some((r) =>
      ['environment', 'testRevision', 'testId', 'input'].some(
        (k) => Object.hasOwn(r, k) && canon(r[k]) !== canon(s[k]),
      ),
    );
  if (mismatch) return unknown('Điều kiện chạy khác nhau. Đối chiếu input, môi trường và phiên bản test.');
  const x = observed(a),
    y = observed(b);
  const differentUnits = Boolean(a && Object.hasOwn(a, 'observedUSD')) !== Object.hasOwn(b, 'observedUSD');
  if (present(x) && present(y) && (typeof x !== typeof y || differentUnits))
    return unknown('Khác kiểu dữ liệu hoặc đơn vị đo.');
  if (b.status === 'failed') {
    if (a?.status === 'failed') return fail('Test đã lỗi trước PR và vẫn lỗi trên HEAD.');
    return fail(
      a?.status === 'passed'
        ? 'Hồi quy · Test đạt trước PR và lỗi trên HEAD.'
        : 'Test HEAD thất bại. Chưa xác định nguyên nhân từ PR.',
    );
  }
  if (!present(y)) return unknown('Thiếu giá trị đo trên HEAD.');
  const money = 'observedUSD' in b;
  const eq = (u, v) => (money ? decimal(u) === decimal(v) : String(u) === String(v));
  if (money && decimal(expected) === null) return unknown('Kỳ vọng USD cần số thập phân, ví dụ 21.59.');
  const complete = a?.status === 'passed' && present(x);
  if (!eq(y, expected)) {
    if (mode === 'preserve' && complete && eq(x, expected))
      return fail('Hồi quy · HEAD không còn giữ giá trị đã xác nhận.');
    if (mode === 'preserve' && complete) return fail('Sai kỳ vọng ở cả hai phiên bản.');
    return fail('Giá trị HEAD không khớp kỳ vọng của task.');
  }
  if (mode === 'new' && !a) return pass('Hành vi mới đạt kỳ vọng trên HEAD.');
  if (!a) return unknown('Thiếu kết quả trước PR để so sánh.');
  if (a.status === 'pending') return unknown('Test trước PR đang chờ.');
  if (!present(x)) return unknown('Thiếu giá trị đo trước PR.');
  if (mode === 'preserve' && !eq(x, y))
    return unknown('Giá trị đã đổi. Hãy xác minh mục tiêu giữ nguyên hay sửa lỗi cũ.');
  if (mode === 'preserve' && !complete)
    return unknown('Test gốc thất bại. Chưa thể xác nhận hành vi được giữ nguyên.');
  if (a.status === 'failed') return pass('Lỗi cũ đã được sửa theo kỳ vọng.');
  return pass(eq(x, y) ? 'Giữ nguyên kết quả đúng kỳ vọng.' : 'Thay đổi đúng kỳ vọng.');
}
