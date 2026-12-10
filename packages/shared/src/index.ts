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
};

export type ApiErrorResponse = {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
};
