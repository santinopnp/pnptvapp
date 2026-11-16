export type TeamRole =
  | 'creator'
  | 'debugger'
  | 'marketing'
  | 'cs'
  | 'social'
  | 'community'
  | 'admin';

export interface TeamMember {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  email: string | null;
  role: TeamRole;
  stats?: RoleStats;
}

export interface RoleStats {
  // admin
  pending_approvals?: number;
  total_users?: number;
  revenue_today?: number;
  // cs
  open_tickets?: number;
  resolved_today?: number;
  avg_response_min?: number;
  // marketing
  pending_campaigns?: number;
  scheduled_posts?: number;
  // debugger
  open_issues?: number;
  deployments_today?: number;
  error_rate?: number;
  // social
  scheduled_social?: number;
  posts_this_week?: number;
  // creator
  videos_pending?: number;
  revenue_this_month?: number;
  // community
  new_members_today?: number;
  active_now?: number;
}

export interface GroupMessage {
  id: string;
  group_slug: string;
  sender_id: string;
  sender_name: string;
  sender_avatar: string | null;
  sender_role: TeamRole;
  content: string;
  created_at: string;
}

export interface DMThread {
  id: string;
  other_user_id: string;
  other_user_name: string;
  other_user_avatar: string | null;
  other_user_role: TeamRole;
  last_message: string | null;
  last_message_at: string;
  unread_count: number;
}

export interface DMMessage {
  id: string;
  sender_id: string;
  sender_name: string;
  sender_avatar: string | null;
  sender_role: TeamRole;
  content: string;
  created_at: string;
  read_at: string | null;
}

export interface Approval {
  id: string;
  type: 'post' | 'campaign' | 'dm' | 'email' | 'social';
  submitted_by: string;
  submitted_by_name: string;
  submitted_by_role: TeamRole;
  submitted_at: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected';
  note?: string;
}

export interface AgentMessage {
  role: 'user' | 'assistant';
  content: string;
  tool_result?: {
    tool: string;
    success: boolean;
    message: string;
  };
  created_at: string;
}
