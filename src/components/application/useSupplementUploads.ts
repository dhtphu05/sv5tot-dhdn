import { useEffect, useRef, useState } from 'react';
import type { ApplicationEvidence } from '../../entities/application/studentApplicationTypes';
import { saveEvidenceFile } from '../../staff/demoEvidenceStorage';

// Keep failed uploads retryable and never upload a successfully indexed file twice.
export function useSupplementUploads(isOpen: boolean, applicationId?: string, reqId?: string) {
  const pending = useRef(new Map<string, File>());
  const [isSaving, setSaving] = useState(false);
  useEffect(() => {
    if (!isOpen) pending.current.clear();
  }, [isOpen]);

  const save = async (
    files: ApplicationEvidence[],
    commit: () => void | Promise<void>,
    showError: (message: string) => void
  ) => {
    if (isSaving) return;
    setSaving(true);
    try {
      for (const file of files) {
        const raw = pending.current.get(file.id);
        if (!raw) continue;
        await saveEvidenceFile(file.id, raw, file.name, file.fileType, {
          size: file.size, reqId, applicationId, requireConfirmation: true,
        });
        pending.current.delete(file.id);
      }
      await commit();
    } catch {
      showError('Chưa lưu được thay đổi. Vui lòng kiểm tra tệp và kết nối rồi thử lại.');
    } finally {
      setSaving(false);
    }
  };

  return { pending, isSaving, save };
}
