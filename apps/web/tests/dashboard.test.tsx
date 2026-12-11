import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  AskQuestionResponse,
  ConversationDetailDto,
  ConversationSummaryDto,
  DocumentSummaryDto,
  DocumentVersionDto,
  UserDto,
} from '@docuchat/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerMock = {
  push: vi.fn(),
  replace: vi.fn(),
};

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
}));

const apiMocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  loginUser: vi.fn(),
  registerUser: vi.fn(),
  logoutUser: vi.fn(),
  listDocuments: vi.fn(),
  uploadDocument: vi.fn(),
  replaceDocumentVersion: vi.fn(),
  downloadDocumentVersion: vi.fn(),
  deleteDocument: vi.fn(),
  listConversations: vi.fn(),
  createConversation: vi.fn(),
  getConversationDetail: vi.fn(),
  deleteConversation: vi.fn(),
  askConversationQuestion: vi.fn(),
}));

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return {
    ApiClientError: actual.ApiClientError,
    ...apiMocks,
  };
});

import DashboardPage from '@/app/dashboard/page';
import HomePage from '@/app/page';
import LoginPage from '@/app/login/page';
import RegisterPage from '@/app/register/page';
import { ApiClientError } from '@/lib/api';

function makeUser(): UserDto {
  return {
    id: 'user-1',
    email: 'alice@example.com',
    name: 'Alice',
    createdAt: '2026-12-11T00:00:00.000Z',
  };
}

function makeVersion(
  docId: string,
  versionNumber: number,
  status: DocumentVersionDto['processingStatus'],
  errorMessage: string | null = null,
): DocumentVersionDto {
  return {
    id: `ver-${docId}-${versionNumber}`,
    documentId: docId,
    versionNumber,
    originalFilename: `file-${docId}.pdf`,
    mimeType: 'application/pdf',
    fileSize: 4096,
    contentHash: 'a'.repeat(64),
    processingStatus: status,
    errorMessage,
    pageCount: status === 'READY' ? 4 : null,
    summary: null,
    attemptCount: 1,
    createdAt: '2026-12-11T00:00:00.000Z',
    processedAt: status === 'READY' || status === 'FAILED' ? '2026-12-11T00:00:05.000Z' : null,
  };
}

function makeDoc(
  id: string,
  title: string,
  latestStatus: DocumentVersionDto['processingStatus'],
  options: { activeVersion?: DocumentVersionDto | null; errorMessage?: string | null } = {},
): DocumentSummaryDto {
  const latest = makeVersion(id, options.activeVersion ? 2 : 1, latestStatus, options.errorMessage ?? null);
  const active =
    options.activeVersion !== undefined
      ? options.activeVersion
      : latestStatus === 'READY'
        ? latest
        : null;

  return {
    id,
    title,
    originalFilename: `${id}.pdf`,
    mimeType: 'application/pdf',
    fileSize: 4096,
    status: 'ACTIVE',
    activeVersionId: active?.id ?? null,
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    activeVersion: active,
    latestVersion: latest,
  };
}

describe('Phase 3C.3 Frontend: Dashboard Workspace, Documents, Conversations & Citations', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    apiMocks.getCurrentUser.mockResolvedValue(makeUser());
    apiMocks.listDocuments.mockResolvedValue([]);
    apiMocks.listConversations.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('redirects unauthenticated visitors to /login and renders responsive workspace for signed-in users', async () => {
    apiMocks.getCurrentUser.mockResolvedValueOnce(null);
    render(<DashboardPage />);

    await waitFor(() => {
      expect(routerMock.replace).toHaveBeenCalledWith('/login');
    });

    cleanup();
    vi.clearAllMocks();
    apiMocks.getCurrentUser.mockResolvedValue(makeUser());
    apiMocks.listDocuments.mockResolvedValue([]);
    apiMocks.listConversations.mockResolvedValue([]);

    const { container } = render(<DashboardPage />);
    expect(await screen.findByText('DocuChat Workspace')).toBeTruthy();
    expect(screen.getByText('alice@example.com')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Workspace sections' })).toBeTruthy();

    // Responsive 3-column desktop grid + mobile single-column stack without overflow
    const grid = container.querySelector('.lg\\:grid-cols-\\[340px_270px_minmax\\(0\\,1fr\\)\\]');
    expect(grid).not.toBeNull();
    expect(container.querySelector('.overflow-x-hidden')).not.toBeNull();
  });

  it('displays document statuses (PENDING, PROCESSING, READY, FAILED), replacement notes, and polls until settled', async () => {
    const v1Ready = makeVersion('doc-3', 1, 'READY');
    const docsInitial: DocumentSummaryDto[] = [
      makeDoc('doc-1', 'Alpha Queued', 'PENDING'),
      makeDoc('doc-2', 'Beta Running', 'PROCESSING'),
      makeDoc('doc-3', 'Gamma Replacing', 'FAILED', {
        activeVersion: v1Ready,
        errorMessage: 'Corrupt replacement PDF.',
      }),
      makeDoc('doc-4', 'Delta Indexed', 'READY'),
    ];
    const docsAfterPoll: DocumentSummaryDto[] = [
      makeDoc('doc-1', 'Alpha Queued', 'READY'),
      makeDoc('doc-2', 'Beta Running', 'READY'),
      docsInitial[2]!,
      docsInitial[3]!,
    ];

    apiMocks.listDocuments.mockResolvedValueOnce(docsInitial).mockResolvedValueOnce(docsAfterPoll);

    render(<DashboardPage />);

    expect(await screen.findByText('Alpha Queued')).toBeTruthy();
    expect(screen.getByText('PENDING')).toBeTruthy();
    expect(screen.getByText('PROCESSING')).toBeTruthy();
    expect(screen.getByText('FAILED')).toBeTruthy();
    expect(screen.getByText('Corrupt replacement PDF.')).toBeTruthy();
    expect(screen.getByText(/Active v1 remains searchable while v2 is FAILED/)).toBeTruthy();
    expect(await screen.findByText(/Syncing status/)).toBeTruthy();

    await waitFor(
      () => {
        expect(apiMocks.listDocuments.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(screen.queryByText(/Syncing status/)).toBeNull();
      },
      { timeout: 4500 },
    );
  });

  it('handles PDF upload success and error states, replacement, download, and deletion confirmation', async () => {
    const readyDoc = makeDoc('doc-r', 'Handbook', 'READY');
    const uploadedDoc = makeDoc('doc-u', 'Uploaded Spec', 'PENDING');

    apiMocks.listDocuments
      .mockResolvedValueOnce([readyDoc])
      .mockResolvedValueOnce([uploadedDoc, readyDoc])
      .mockResolvedValue([uploadedDoc, readyDoc]);
    apiMocks.uploadDocument
      .mockRejectedValueOnce(new ApiClientError(400, 'INVALID_FILE_TYPE', 'Uploaded file is not a valid PDF document.'))
      .mockResolvedValueOnce({ document: uploadedDoc, version: uploadedDoc.latestVersion! });
    apiMocks.replaceDocumentVersion.mockResolvedValue({
      document: { ...readyDoc, versions: [] },
      version: makeVersion('doc-r', 2, 'PENDING'),
    });
    apiMocks.downloadDocumentVersion.mockResolvedValue(undefined);
    apiMocks.deleteDocument.mockResolvedValue({ deleted: true, id: 'doc-r' });

    render(<DashboardPage />);
    expect(await screen.findByText('Handbook')).toBeTruthy();

    const fileInput = screen.getByLabelText('Upload PDF') as HTMLInputElement;
    const titleInput = screen.getByLabelText('Title (optional)') as HTMLInputElement;
    const pdfFile = new File(['%PDF-1.4\nhello'], 'spec.pdf', { type: 'application/pdf' });

    // Upload failure shows alert without clearing selected file
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });
    fireEvent.change(titleInput, { target: { value: 'Uploaded Spec' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload PDF' }));

    const uploadAlert = await screen.findByRole('alert');
    expect(uploadAlert.textContent).toContain('Uploaded file is not a valid PDF document.');

    // Retry upload succeeds
    fireEvent.click(screen.getByRole('button', { name: 'Upload PDF' }));
    expect(await screen.findByText('Uploaded Spec')).toBeTruthy();

    // Replace version triggers replaceDocumentVersion
    const replaceInput = screen.getByLabelText('Replace PDF for Handbook') as HTMLInputElement;
    fireEvent.change(replaceInput, { target: { files: [pdfFile] } });
    await waitFor(() => {
      expect(apiMocks.replaceDocumentVersion).toHaveBeenCalledWith('doc-r', pdfFile);
    });

    // Download triggers authenticated helper
    const handbookCard = screen.getByText('Handbook').closest('article')!;
    fireEvent.click(within(handbookCard).getByRole('button', { name: 'Download' }));
    await waitFor(() => {
      expect(apiMocks.downloadDocumentVersion).toHaveBeenCalledWith(
        'doc-r',
        'ver-doc-r-1',
        'file-doc-r.pdf',
      );
    });

    // Delete requires inline confirmation and removes card on confirm
    fireEvent.click(within(handbookCard).getByRole('button', { name: 'Delete' }));
    const confirmGroup = screen.getByRole('group', { name: 'Confirm delete Handbook' });
    fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Confirm delete' }));

    await waitFor(() => {
      expect(apiMocks.deleteDocument).toHaveBeenCalledWith('doc-r');
      expect(screen.queryByText('Handbook')).toBeNull();
    });
  });

  it('supports conversation creation, stale-safe switching, grounded citations, abstentions, and deletion', async () => {
    const conv1: ConversationSummaryDto = {
      id: 'conv-1',
      title: 'Q1 Earnings',
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      messageCount: 0,
    };
    const conv2: ConversationSummaryDto = {
      id: 'conv-2',
      title: 'HR Policy',
      createdAt: '2026-12-11T00:01:00.000Z',
      updatedAt: '2026-12-11T00:01:00.000Z',
      messageCount: 1,
    };

    let resolveConv1!: (val: ConversationDetailDto) => void;
    const conv1Deferred = new Promise<ConversationDetailDto>((r) => {
      resolveConv1 = r;
    });

    const conv2Detail: ConversationDetailDto = {
      ...conv2,
      messages: [
        {
          id: 'msg-hist-1',
          conversationId: 'conv-2',
          role: 'ASSISTANT',
          content: 'Remote work policy allows 3 days per week.',
          hasDeletedSources: true,
          createdAt: '2026-12-11T00:01:01.000Z',
          sources: [],
        },
      ],
    };

    const createdConv: ConversationSummaryDto = {
      id: 'conv-3',
      title: 'Board Questions',
      createdAt: '2026-12-11T00:02:00.000Z',
      updatedAt: '2026-12-11T00:02:00.000Z',
      messageCount: 0,
    };

    apiMocks.listDocuments.mockResolvedValue([makeDoc('doc-1', 'FY26 Report', 'READY')]);
    apiMocks.listConversations.mockResolvedValue([conv1, conv2]);
    apiMocks.getConversationDetail
      .mockReturnValueOnce(conv1Deferred)
      .mockResolvedValueOnce(conv2Detail);
    apiMocks.createConversation.mockResolvedValue(createdConv);
    apiMocks.deleteConversation.mockResolvedValue({ deleted: true, id: 'conv-2' });

    const groundedTurn: AskQuestionResponse = {
      userMessage: {
        id: 'm-u-1',
        conversationId: 'conv-3',
        role: 'USER',
        content: 'What was ARR?',
        hasDeletedSources: false,
        createdAt: '2026-12-11T00:03:00.000Z',
        sources: [],
      },
      assistantMessage: {
        id: 'm-a-1',
        conversationId: 'conv-3',
        role: 'ASSISTANT',
        content: 'ARR reached $14M [S1].',
        hasDeletedSources: false,
        createdAt: '2026-12-11T00:03:01.000Z',
        sources: [
          {
            id: 'src-1',
            documentChunkId: 'chunk-1',
            documentId: 'doc-1',
            documentVersionId: 'ver-doc-1-1',
            documentTitle: 'FY26 Report',
            pageStart: 2,
            pageEnd: 3,
            quoteSnippet: 'Annual recurring revenue reached $14M in FY26.',
            similarityScore: 0.92,
            rank: 1,
          },
        ],
      },
      insufficientEvidence: false,
    };

    const abstainTurn: AskQuestionResponse = {
      userMessage: {
        id: 'm-u-2',
        conversationId: 'conv-3',
        role: 'USER',
        content: 'What is the CEO bonus?',
        hasDeletedSources: false,
        createdAt: '2026-12-11T00:04:00.000Z',
        sources: [],
      },
      assistantMessage: {
        id: 'm-a-2',
        conversationId: 'conv-3',
        role: 'ASSISTANT',
        content:
          'I could not find enough supporting information in your uploaded documents to answer that question.',
        hasDeletedSources: false,
        createdAt: '2026-12-11T00:04:01.000Z',
        sources: [],
      },
      insufficientEvidence: true,
    };

    apiMocks.askConversationQuestion
      .mockResolvedValueOnce(groundedTurn)
      .mockResolvedValueOnce(abstainTurn);

    render(<DashboardPage />);
    expect(await screen.findByText('Q1 Earnings')).toBeTruthy();

    // Switch to conv-2 before conv-1 resolves, then resolve stale conv-1 -> conv-2 remains active
    fireEvent.click(screen.getByText('HR Policy'));
    expect(await screen.findByText('Remote work policy allows 3 days per week.')).toBeTruthy();
    expect(
      screen.getByText(/One or more source documents cited by this answer were deleted/),
    ).toBeTruthy();

    resolveConv1({ ...conv1, messages: [{ id: 'stale', conversationId: 'conv-1', role: 'USER', content: 'STALE MESSAGE', hasDeletedSources: false, createdAt: '2026-12-11T00:00:01.000Z', sources: [] }] });
    await waitFor(() => {
      expect(screen.queryByText('STALE MESSAGE')).toBeNull();
    });

    // Create a new conversation
    fireEvent.change(screen.getByLabelText('New conversation title'), {
      target: { value: 'Board Questions' },
    });
    fireEvent.click(screen.getByRole('button', { name: '+ New conversation' }));
    expect(await screen.findByRole('heading', { name: 'Board Questions' })).toBeTruthy();

    // Send grounded question -> displays answer and backend citation metadata
    const input = screen.getByLabelText('Ask a question about your documents');
    fireEvent.change(input, { target: { value: 'What was ARR?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('ARR reached $14M [S1].')).toBeTruthy();
    expect(screen.getByText('[1] FY26 Report')).toBeTruthy();
    expect(screen.getByText('Pages 2–3')).toBeTruthy();
    expect(screen.getByText('92% match')).toBeTruthy();
    expect(screen.getByText('Annual recurring revenue reached $14M in FY26.')).toBeTruthy();

    // Send insufficient-evidence question -> displays abstention banner cleanly
    fireEvent.change(input, { target: { value: 'What is the CEO bonus?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/Insufficient document evidence/)).toBeTruthy();

    // Delete conversation with confirmation
    fireEvent.click(screen.getByRole('button', { name: 'Delete conversation HR Policy' }));
    const confirmConv = screen.getByRole('group', { name: 'Confirm delete conversation HR Policy' });
    fireEvent.click(within(confirmConv).getByRole('button', { name: 'Confirm' }));

    await waitFor(() => {
      expect(apiMocks.deleteConversation).toHaveBeenCalledWith('conv-2');
      expect(screen.queryByText('HR Policy')).toBeNull();
    });
  });

  it('handles chat API errors without losing user context and redirects on 401 session expiry', async () => {
    const conv: ConversationSummaryDto = {
      id: 'conv-err',
      title: 'Error Handling',
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      messageCount: 0,
    };

    apiMocks.listConversations.mockResolvedValue([conv]);
    apiMocks.getConversationDetail.mockResolvedValue({ ...conv, messages: [] });
    apiMocks.askConversationQuestion
      .mockRejectedValueOnce(new ApiClientError(503, 'AI_PROVIDER_RATE_LIMITED', 'The AI service is temporarily rate-limited.'))
      .mockRejectedValueOnce(new ApiClientError(401, 'UNAUTHORIZED', 'Session expired.'));

    render(<DashboardPage />);
    expect(await screen.findByRole('heading', { name: 'Error Handling' })).toBeTruthy();

    const input = screen.getByLabelText('Ask a question about your documents') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'Will retry later' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    const chatAlert = await screen.findByRole('alert');
    expect(chatAlert.textContent).toContain('The AI service is temporarily rate-limited.');
    expect(input.value).toBe('Will retry later');

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(routerMock.replace).toHaveBeenCalledWith('/login');
    });
  });

  it('sends FormData uploads without manual Content-Type boundary while enforcing CSRF and credentials', async () => {
    const actualApi = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ document: { id: 'd1' }, version: { id: 'v1' } }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const file = new File(['%PDF-1.4\nbody'], 'report.pdf', { type: 'application/pdf' });
    await actualApi.uploadDocument(file, 'Report Title');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    const headers = init.headers as Headers;
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(headers.get('X-CSRF-Protection')).toBe('1');
    expect(headers.get('Content-Type')).toBeNull();
    expect(init.body).toBeInstanceOf(FormData);
  });

  it('communicates AI search scope clearly, toggles single-document vs all-ready filtering, and resets cleanly', async () => {
    const docAlpha = makeDoc('doc-alpha', 'Alpha Spec', 'READY');
    const docBeta = makeDoc('doc-beta', 'Beta Policy', 'READY');
    const conv: ConversationSummaryDto = {
      id: 'conv-scope',
      title: 'Scope Check',
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      messageCount: 0,
    };

    let msgSeq = 0;
    apiMocks.listDocuments.mockResolvedValue([docAlpha, docBeta]);
    apiMocks.listConversations.mockResolvedValue([conv]);
    apiMocks.getConversationDetail.mockResolvedValue({ ...conv, messages: [] });
    apiMocks.askConversationQuestion.mockImplementation(async (_id: string, body: { content: string }) => {
      msgSeq += 1;
      return {
        userMessage: {
          id: `u-${msgSeq}`,
          conversationId: 'conv-scope',
          role: 'USER',
          content: body.content,
          hasDeletedSources: false,
          createdAt: '2026-12-11T00:00:01.000Z',
          sources: [],
        },
        assistantMessage: {
          id: `a-${msgSeq}`,
          conversationId: 'conv-scope',
          role: 'ASSISTANT',
          content: `Grounded reply ${msgSeq}`,
          hasDeletedSources: false,
          createdAt: '2026-12-11T00:00:02.000Z',
          sources: [],
        },
        insufficientEvidence: false,
      };
    });

    render(<DashboardPage />);

    expect(await screen.findByText('Searching all 2 READY documents')).toBeTruthy();
    const allReadyBtn = screen.getByRole('button', { name: 'All ready documents (2)' });
    expect(allReadyBtn.getAttribute('aria-pressed')).toBe('true');

    // Default query omits documentIds (searches all READY docs)
    const input = screen.getByLabelText('Ask a question about your documents');
    fireEvent.change(input, { target: { value: 'First all-docs query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(apiMocks.askConversationQuestion).toHaveBeenNthCalledWith(1, 'conv-scope', {
        content: 'First all-docs query',
      });
    });

    // Select Alpha Spec -> updates header banner and sends documentIds: ['doc-alpha']
    const alphaCheckbox = screen.getByRole('checkbox', {
      name: 'Include Alpha Spec in AI search scope',
    }) as HTMLInputElement;
    fireEvent.click(alphaCheckbox);
    expect(alphaCheckbox.checked).toBe(true);
    expect(allReadyBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('Scoped to 1 selected document')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'Scoped query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(apiMocks.askConversationQuestion).toHaveBeenNthCalledWith(2, 'conv-scope', {
        content: 'Scoped query',
        documentIds: ['doc-alpha'],
      });
    });

    // Clear via Chat header reset button -> returns to all READY documents
    fireEvent.click(screen.getByRole('button', { name: 'Use all ready documents' }));
    expect(alphaCheckbox.checked).toBe(false);
    expect(allReadyBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Searching all 2 READY documents')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'Back to all docs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(apiMocks.askConversationQuestion).toHaveBeenNthCalledWith(3, 'conv-scope', {
        content: 'Back to all docs',
      });
    });
  });

  it('navigates between Workspace and Help & User Guide without losing workspace state', async () => {
    const docReady = makeDoc('doc-keep', 'Preserved Handbook', 'READY');
    const conv: ConversationSummaryDto = {
      id: 'conv-keep',
      title: 'Preserved Chat',
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      messageCount: 0,
    };

    apiMocks.listDocuments.mockResolvedValue([docReady]);
    apiMocks.listConversations.mockResolvedValue([conv]);
    apiMocks.getConversationDetail.mockResolvedValue({ ...conv, messages: [] });

    render(<DashboardPage />);
    expect(await screen.findByText('Preserved Handbook')).toBeTruthy();

    // Switch to Help & User Guide tab
    fireEvent.click(screen.getByRole('tab', { name: 'Help & User Guide' }));
    expect(await screen.findByRole('heading', { name: 'DocuChat Help & User Guide' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '7. Understanding AI search scope and document selection' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '14. Troubleshooting common errors' })).toBeTruthy();

    // Return to workspace cleanly and verify document + conversation remain mounted/loaded
    fireEvent.click(screen.getByRole('button', { name: 'Back to workspace' }));
    expect(await screen.findByText('Preserved Handbook')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Preserved Chat' })).toBeTruthy();
  });

  it('renders landing, login, and registration pages cleanly and submits auth requests', async () => {
    render(<HomePage />);
    expect(screen.getByText(/Answers with evidence\./)).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Create account' })[0]?.getAttribute('href')).toBe(
      '/register',
    );
    cleanup();

    apiMocks.getCurrentUser.mockResolvedValue(null);
    apiMocks.loginUser.mockResolvedValue(makeUser());

    render(<LoginPage />);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'alice@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(apiMocks.loginUser).toHaveBeenCalledWith({
        email: 'alice@example.com',
        password: 'secret1234',
      });
      expect(routerMock.push).toHaveBeenCalledWith('/dashboard');
    });
    cleanup();

    vi.clearAllMocks();
    apiMocks.getCurrentUser.mockResolvedValue(null);
    apiMocks.registerUser.mockResolvedValue(makeUser());

    render(<RegisterPage />);
    expect(await screen.findByRole('heading', { name: 'Create account' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'Alice' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'alice@example.com' } });
    fireEvent.change(screen.getByLabelText('Password (minimum 8 characters)'), {
      target: { value: 'secret1234' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => {
      expect(apiMocks.registerUser).toHaveBeenCalledWith({
        email: 'alice@example.com',
        password: 'secret1234',
        name: 'Alice',
      });
      expect(routerMock.push).toHaveBeenCalledWith('/dashboard');
    });
  });

  it('restores insufficient-evidence banner and citation history cleanly after reloading persisted conversation messages', async () => {
    const convReload: ConversationSummaryDto = {
      id: 'conv-reload',
      title: 'Reloaded History',
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:05:00.000Z',
      messageCount: 4,
    };

    const persistedDetail: ConversationDetailDto = {
      ...convReload,
      messages: [
        {
          id: 'hist-u-1',
          conversationId: 'conv-reload',
          role: 'USER',
          content: 'What is the warranty?',
          hasDeletedSources: false,
          createdAt: '2026-12-11T00:01:00.000Z',
          sources: [],
        },
        {
          id: 'hist-a-1',
          conversationId: 'conv-reload',
          role: 'ASSISTANT',
          content: 'Warranty coverage is 24 months [S1].',
          hasDeletedSources: false,
          createdAt: '2026-12-11T00:01:01.000Z',
          sources: [
            {
              id: 'hist-src-1',
              documentChunkId: 'chunk-1',
              documentId: 'doc-1',
              documentVersionId: 'ver-1',
              documentTitle: 'Warranty Guide',
              pageStart: 2,
              pageEnd: 2,
              quoteSnippet: 'Standard warranty coverage is 24 months.',
              similarityScore: 0.88,
              rank: 1,
            },
          ],
        },
        {
          id: 'hist-u-2',
          conversationId: 'conv-reload',
          role: 'USER',
          content: 'What is the CEO salary?',
          hasDeletedSources: false,
          createdAt: '2026-12-11T00:02:00.000Z',
          sources: [],
        },
        {
          id: 'hist-a-2',
          conversationId: 'conv-reload',
          role: 'ASSISTANT',
          content:
            'I could not find enough supporting information in your uploaded documents to answer that question.',
          hasDeletedSources: false,
          createdAt: '2026-12-11T00:02:01.000Z',
          sources: [],
        },
      ],
    };

    apiMocks.listConversations.mockResolvedValue([convReload]);
    apiMocks.getConversationDetail.mockResolvedValue(persistedDetail);

    render(<DashboardPage />);

    expect(await screen.findByText('Warranty coverage is 24 months [S1].')).toBeTruthy();
    expect(screen.getByText('[1] Warranty Guide')).toBeTruthy();
    expect(screen.getByText('Page 2')).toBeTruthy();
    expect(screen.getByText(/Insufficient document evidence/)).toBeTruthy();
  });
});
