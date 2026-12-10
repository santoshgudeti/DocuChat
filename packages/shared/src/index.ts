export type HealthStatus = {
  status: 'ok';
  service: string;
  timestamp: string;
  database?: 'ok' | 'error';
};

export type UserDto = {
  id: string;
  email: string;
  name: string | null;
  createdAt: string;
};

export type AuthResponse = {
  user: UserDto;
};

export type ProcessingStatus = 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED';

export type DocumentVersionDto = {
  id: string;
  documentId: string;
  versionNumber: number;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  contentHash: string;
  processingStatus: ProcessingStatus;
  errorMessage: string | null;
  pageCount: number | null;
  summary: string | null;
  attemptCount: number;
  createdAt: string;
  processedAt: string | null;
};

export type DocumentSummaryDto = {
  id: string;
  title: string;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  status: 'ACTIVE' | 'ARCHIVED' | 'DELETED';
  activeVersionId: string | null;
  createdAt: string;
  updatedAt: string;
  activeVersion?: DocumentVersionDto | null;
  latestVersion?: DocumentVersionDto | null;
};

export type DocumentDetailDto = DocumentSummaryDto & {
  versions: DocumentVersionDto[];
};

export type ApiErrorResponse = {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
};
