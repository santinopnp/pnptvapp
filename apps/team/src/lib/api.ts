import type {
  TeamMember,
  GroupMessage,
  DMThread,
  DMMessage,
  Approval,
  AgentMessage,
} from './types';

const BASE = '';

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function request<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
    ...options,
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({ message: res.statusText }));
    throw new ApiError(res.status, body.message ?? res.statusText);
  }

  if (res.status === 204) return undefined as T;
  return res.json();
}

// Auth
export const auth = {
  magicLinkStart: (email: string) =>
    request('/api/webapp/auth/magic/start', {
      method: 'POST',
      body: JSON.stringify({ email, return_to: 'https://team.pnptv.app?auth=success' }),
    }),

  googleStart: () => {
    const returnTo = encodeURIComponent('https://team.pnptv.app?auth=success');
    window.location.href = `/api/webapp/auth/google/start?returnTo=${returnTo}`;
  },

  logout: () =>
    request('/api/webapp/auth/logout', { method: 'POST' }),
};

// Team
export const team = {
  me: (): Promise<TeamMember> => request<TeamMember>('/api/team/me'),

  agentChat: (messages: AgentMessage[], role: string): Promise<{ reply: string; tool_result?: AgentMessage['tool_result'] }> =>
    request('/api/team/agent', {
      method: 'POST',
      body: JSON.stringify({ messages, role }),
    }),
};

// Groups
export const groups = {
  getMessages: (slug: string): Promise<GroupMessage[]> =>
    request(`/api/team/groups/${slug}/messages`),

  postMessage: (slug: string, content: string): Promise<GroupMessage> =>
    request(`/api/team/groups/${slug}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),
};

// DMs (shared with main app DB)
export const dms = {
  getThreads: (): Promise<DMThread[]> =>
    request('/api/webapp/dm/threads'),

  getMessages: (threadId: string): Promise<DMMessage[]> =>
    request(`/api/webapp/dm/${threadId}`),

  sendMessage: (threadId: string, content: string): Promise<DMMessage> =>
    request(`/api/webapp/dm/${threadId}`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),

  startThread: (userId: string, content: string): Promise<{ thread_id: string; message: DMMessage }> =>
    request('/api/webapp/dm', {
      method: 'POST',
      body: JSON.stringify({ recipient_id: userId, content }),
    }),
};

// Approvals
export const approvals = {
  list: (): Promise<Approval[]> =>
    request<{ success: boolean; approvals: Approval[] }>('/api/team/approvals').then(
      (r) => r.approvals
    ),

  approve: (id: string, note?: string): Promise<void> =>
    request(`/api/team/approvals/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'approved', note }),
    }),

  reject: (id: string, note?: string): Promise<void> =>
    request(`/api/team/approvals/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'rejected', note }),
    }),
};

export { ApiError };
