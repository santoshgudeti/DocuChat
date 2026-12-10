import type { ApiErrorResponse, AuthResponse, DocumentSummaryDto, UserDto } from '@docuchat/shared';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:4000';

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

  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('X-CSRF-Protection', '1');
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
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
