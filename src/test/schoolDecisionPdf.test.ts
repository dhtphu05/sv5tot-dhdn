import { after, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasDecisionPdfData, readDecisionPdf } from '../pages/school-backoffice/schoolDecisionPdf';

const originalReader = globalThis.FileReader;
class TestFileReader {
  static outcome = 'load';
  result = '';
  onerror?: () => void;
  onabort?: () => void;
  onload?: () => void;
  async readAsDataURL(file: Blob) {
    const bytes = Buffer.from(await file.arrayBuffer());
    this.result = `data:${file.type};base64,${bytes.toString('base64')}`;
    if (TestFileReader.outcome === 'error') this.onerror?.();
    else if (TestFileReader.outcome === 'abort') this.onabort?.();
    else this.onload?.();
  }
}
globalThis.FileReader = TestFileReader as unknown as typeof FileReader;
after(() => { globalThis.FileReader = originalReader; });

it('reads the entire 20 MiB PDF as a durable data URL even when the browser has no MIME type', async () => {
  const bytes = Buffer.alloc(20 * 1024 * 1024, 32);
  bytes.write('%PDF-1.7\n');
  bytes.write('%%EOF\n', bytes.length - 6);
  const url = await readDecisionPdf(new File([bytes], 'CONG-VAN.PDF'));
  assert.ok(url === 'data:application/pdf;base64,' + bytes.toString('base64'));
  assert.equal(hasDecisionPdfData(url, bytes.length), true);
  assert.equal(hasDecisionPdfData(url, bytes.length - 1), false);
});

it('rejects missing or temporary links, renamed files, truncated documents and oversized PDFs', async () => {
  assert.equal(hasDecisionPdfData(undefined, 200), false);
  assert.equal(hasDecisionPdfData('blob:https://sinhvien5tot.udn.vn/test', 200), false);
  await assert.rejects(readDecisionPdf(new File(['%PDF-1.7\n%%EOF'], 'test.docx')));
  await assert.rejects(readDecisionPdf(new File(['not a PDF\n%%EOF'], 'test.pdf')));
  await assert.rejects(readDecisionPdf(new File(['%PDF-1.7\ntruncated'], 'test.pdf')));
  await assert.rejects(readDecisionPdf(new File([], 'test.pdf')));
  await assert.rejects(readDecisionPdf(new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'test.pdf')));
});

it('propagates read errors and aborts and allows retrying the same file', async () => {
  const file = new File(['%PDF-1.4\n1 0 obj\nendobj\n%%EOF\r\n'], 'original.pdf');
  for (const outcome of ['error', 'abort']) {
    TestFileReader.outcome = outcome;
    await assert.rejects(readDecisionPdf(file), /đọc/);
  }
  TestFileReader.outcome = 'load';
  assert.ok(hasDecisionPdfData(await readDecisionPdf(file), file.size));
});
