import { ignored, isSource } from './analyze.mjs';
export const MAX_FILE = 1024 * 1024,
  MAX_BYTES = 20 * MAX_FILE,
  MAX_FILES = 3500;
export const includeFile = (path) => !ignored(path) && (isSource(path) || path === 'tsconfig.json');

export function checkSize(count, bytes) {
  if (count > MAX_FILES || bytes > MAX_BYTES)
    throw new Error('Vượt giới hạn 3.500 tệp hoặc 20 MiB mỗi phiên bản. Hãy chọn một thư mục con.');
}
