import { parseUdiWorkbook } from './udi-workbook.js';

self.onmessage = async ({ data: file }) => {
  try {
    const rows = parseUdiWorkbook(new Uint8Array(await file.arrayBuffer()));
    self.postMessage({ rows });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
