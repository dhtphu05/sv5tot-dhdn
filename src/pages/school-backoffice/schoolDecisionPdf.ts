const PDF_PREFIX = 'data:application/pdf;base64,';
const MAX_PDF_BYTES = 20 * 1024 * 1024;

export function hasDecisionPdfData(url: string | undefined, size: number): boolean {
  if (!url?.startsWith(PDF_PREFIX) || size <= 0 || size > MAX_PDF_BYTES) return false;
  const length = url.length - PDF_PREFIX.length;
  const padding = url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0;
  if (length % 4 || (length / 4) * 3 - padding !== size) return false;

  // Only decode the edges in the browser. The API verifies the complete payload.
  try {
    const header = atob(url.slice(PDF_PREFIX.length, PDF_PREFIX.length + 12));
    const trailer = atob(url.slice(Math.max(PDF_PREFIX.length, url.length - 1368)));
    return /^%PDF-\d\.\d/.test(header) && /%%EOF\s*$/.test(trailer.slice(-1024));
  } catch {
    return false;
  }
}

export async function readDecisionPdf(file: File): Promise<string> {
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    throw new Error('Chỉ chấp nhận tệp văn bản định dạng .PDF');
  }
  if (!file.size || file.size > MAX_PDF_BYTES) {
    throw new Error('Tệp PDF phải có nội dung và dung lượng tối đa 20 MB.');
  }

  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const fail = () => reject(new Error('Không thể đọc công văn. Vui lòng chọn lại tệp PDF gốc.'));
    reader.onerror = reader.onabort = fail;
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : fail();
    reader.readAsDataURL(file.slice(0, file.size, 'application/pdf'));
  });

  if (!hasDecisionPdfData(url, file.size)) {
    throw new Error('Tệp công văn thiếu dữ liệu hoặc không phải PDF hợp lệ. Vui lòng chọn lại tệp PDF gốc.');
  }
  return url;
}
