import { analyze } from '../src/analyze.mjs';
import { includeFile, MAX_FILE, checkSize } from '../src/input.mjs';
self.onmessage = async ({ data }) => {
  try {
    const skipped = new Set();
    async function snapshot(list) {
      const map = new Map();
      let total = 0;
      for (const file of list) {
        const path = file.webkitRelativePath.split('/').slice(1).join('/') || file.name;
        if (!includeFile(path)) continue;
        if (file.size > MAX_FILE) {
          skipped.add(path);
          continue;
        }
        checkSize(map.size + 1, (total += file.size));
        map.set(path, await file.text());
      }
      if (!map.size) throw new Error('Không có tệp JS hoặc TS phù hợp trong thư mục.');
      return map;
    }
    let before;
    let after;
    if (data.entries) {
      before = new Map(data.entries.before || []);
      after = new Map(data.entries.after || []);
      const result = analyze(before, after, data.metadata);
      self.postMessage({ result });
      return;
    }
    before = data.paste ? new Map([['review.tsx', data.before]]) : await snapshot(data.before);
    after = data.paste ? new Map([['review.tsx', data.after]]) : await snapshot(data.after);
    for (const path of skipped) {
      before.delete(path);
      after.delete(path);
    }
    const result = analyze(before, after, { ...data.metadata, skipped: [...skipped] });
    self.postMessage({ result });
  } catch (e) {
    self.postMessage({ error: e.message });
  }
};
