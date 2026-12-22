export type RecognitionRow = {
  fullName: string;
  studentCode: string;
  className: string;
  school: string;
};

export type RecognitionCandidate = RecognitionRow & {
  applicationId: string;
  token: string;
  state: 'ready' | 'waiting' | 'conflict' | 'already' | 'protected' | 'excluded';
  pending: boolean;
  canUndo?: boolean;
  canCancel?: boolean;
  reasons: string[];
  requests: Array<{ id: string; message: string; returned: boolean; latestResponse: string }>;
};

export type RecognitionPreview = {
  season: string;
  candidates: RecognitionCandidate[];
  matches: Array<{ selectedId?: string; suggestedId?: string; candidateIds: string[]; reason?: string; warning?: string }>;
};

export type RecognitionResult = {
  applicationId: string;
  status: 'recognized' | 'waiting' | 'cancelled' | 'undone' | 'skipped' | 'error';
  message: string;
};
