import type {
  ApiErrorResponse,
  AskQuestionResponse,
  AuthResponse,
  ConversationDetailDto,
  ConversationSummaryDto,
  DocumentDetailDto,
  DocumentSummaryDto,
  DocumentVersionDto,
  UserDto,
} from '@docuchat/shared';
import { buildApiUrl, resolveApiBaseUrl } from './proxy-config';

const API_BASE_URL = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_BASE_URL);

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);

  if (
    init.body !== undefined &&
    !(init.body instanceof FormData) &&
    !headers.has('Content-Type')
  ) {
    headers.set('Content-Type', 'application/json');
  }

  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('X-CSRF-Protection', '1');
  }

  const response = await fetch(buildApiUrl(path, API_BASE_URL), {
    ...init,
    method,
    headers,
    credentials: 'include',
  });

  if (!response.ok) {
    let errorBody: ApiErrorResponse | null = null;
    try {
      errorBody = (await response.json()) as ApiErrorResponse;
    } catch {
      // Ignore JSON parse errors for non-JSON responses.
    }

    throw new ApiClientError(
      response.status,
      errorBody?.error?.code ?? 'REQUEST_FAILED',
      errorBody?.error?.message ?? `Request failed with status ${response.status}.`,
    );
  }

  return (await response.json()) as T;
}

export async function registerUser(input: {
  email: string;
  password: string;
  name?: string;
}): Promise<UserDto> {
  const body = {
    email: input.email,
    password: input.password,
    ...(input.name && input.name.trim().length > 0 ? { name: input.name.trim() } : {}),
  };
  const data = await requestJson<AuthResponse>('/auth/register', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return data.user;
}

export async function loginUser(input: { email: string; password: string }): Promise<UserDto> {
  const data = await requestJson<AuthResponse>('/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.user;
}

export async function logoutUser(): Promise<void> {
  await requestJson<{ ok: boolean }>('/auth/logout', {
    method: 'POST',
  });
}

export async function getCurrentUser(): Promise<UserDto | null> {
  try {
    const data = await requestJson<AuthResponse>('/auth/me', {
      method: 'GET',
      cache: 'no-store',
    });
    return data.user;
  } catch (err) {
    if (err instanceof ApiClientError && err.status === 401) {
      return null;
    }
    throw err;
  }
}

export async function listDocuments(): Promise<DocumentSummaryDto[]> {
  const data = await requestJson<{ documents: DocumentSummaryDto[] }>('/documents', {
    method: 'GET',
    cache: 'no-store',
  });
  return data.documents;
}

export async function getDocumentDetail(documentId: string): Promise<DocumentDetailDto> {
  const data = await requestJson<{ document: DocumentDetailDto }>(`/documents/${documentId}`, {
    method: 'GET',
    cache: 'no-store',
  });
  return data.document;
}

export async function uploadDocument(
  file: File,
  title?: string,
): Promise<{ document: DocumentDetailDto; version: DocumentVersionDto }> {
  const formData = new FormData();
  formData.append('file', file);
  if (title && title.trim().length > 0) {
    formData.append('title', title.trim());
  }

  return requestJson<{ document: DocumentDetailDto; version: DocumentVersionDto }>('/documents', {
    method: 'POST',
    body: formData,
  });
}

export async function replaceDocumentVersion(
  documentId: string,
  file: File,
): Promise<{ document: DocumentDetailDto; version: DocumentVersionDto }> {
  const formData = new FormData();
  formData.append('file', file);

  return requestJson<{ document: DocumentDetailDto; version: DocumentVersionDto }>(
    `/documents/${documentId}/versions`,
    {
      method: 'POST',
      body: formData,
    },
  );
}

function parseFilenameFromContentDisposition(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/filename="([^"]+)"/i);
  return match?.[1] ?? null;
}

export async function downloadDocumentVersion(
  documentId: string,
  versionId: string,
  fallbackFilename = 'document.pdf',
): Promise<void> {
  const response = await fetch(
    buildApiUrl(`/documents/${documentId}/versions/${versionId}/file`, API_BASE_URL),
    {
      method: 'GET',
      credentials: 'include',
    },
  );

  if (!response.ok) {
    let errorBody: ApiErrorResponse | null = null;
    try {
      errorBody = (await response.json()) as ApiErrorResponse;
    } catch {
      // Ignore non-JSON error bodies.
    }
    throw new ApiClientError(
      response.status,
      errorBody?.error?.code ?? 'DOWNLOAD_FAILED',
      errorBody?.error?.message ?? `Download failed with status ${response.status}.`,
    );
  }

  const blob = await response.blob();
  const filename =
    parseFilenameFromContentDisposition(response.headers.get('Content-Disposition')) ??
    fallbackFilename;

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function deleteDocument(documentId: string): Promise<{ deleted: true; id: string }> {
  return requestJson<{ deleted: true; id: string }>(`/documents/${documentId}`, {
    method: 'DELETE',
  });
}

export async function listConversations(): Promise<ConversationSummaryDto[]> {
  const data = await requestJson<{ conversations: ConversationSummaryDto[] }>('/conversations', {
    method: 'GET',
    cache: 'no-store',
  });
  return data.conversations;
}

export async function createConversation(title?: string): Promise<ConversationSummaryDto> {
  const body =
    title && title.trim().length > 0 ? { title: title.trim() } : {};
  const data = await requestJson<{ conversation: ConversationSummaryDto }>('/conversations', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return data.conversation;
}

export async function getConversationDetail(
  conversationId: string,
): Promise<ConversationDetailDto> {
  const data = await requestJson<{ conversation: ConversationDetailDto }>(
    `/conversations/${conversationId}`,
    {
      method: 'GET',
      cache: 'no-store',
    },
  );
  return data.conversation;
}

export async function deleteConversation(
  conversationId: string,
): Promise<{ deleted: true; id: string }> {
  return requestJson<{ deleted: true; id: string }>(`/conversations/${conversationId}`, {
    method: 'DELETE',
  });
}

export async function askConversationQuestion(
  conversationId: string,
  input: { content: string; documentIds?: string[] },
): Promise<AskQuestionResponse> {
  return requestJson<AskQuestionResponse>(`/conversations/${conversationId}/messages`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}
