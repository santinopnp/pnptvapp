import { useState, useEffect, useRef, useCallback } from 'react';
import { Send, Loader2 } from 'lucide-react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { groups } from '../lib/api';
import { getRoleConfig, ALL_ROLES } from '../lib/roles';
import { TopBar } from '../components/TopBar';
import { Avatar } from '../components/Avatar';
import { RoleBadge } from '../components/RoleBadge';
import type { GroupMessage } from '../lib/types';

function formatTime(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  if (diff < 60_000) return 'just now';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

// P2-14: date separator helper
function getDateLabel(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86_400_000);
  const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());

  if (msgDay.getTime() === today.getTime()) return 'Today';
  if (msgDay.getTime() === yesterday.getTime()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function isSameDay(a: string, b: string): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

export function GroupChat() {
  const { slug } = useParams<{ slug: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const role = user?.role ?? 'cs';
  const isAdmin = role === 'admin';

  // P1-1: redirect non-admins away from /groups/admin
  useEffect(() => {
    if (slug === 'admin' && !isAdmin) {
      navigate(`/groups/${getRoleConfig(role).slug}`, { replace: true });
    }
  }, [slug, isAdmin, role, navigate]);

  const currentSlug = slug ?? getRoleConfig(role).slug;
  const [messages, setMessages] = useState<GroupMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const fetchMessages = useCallback(async () => {
    try {
      const fetched = await groups.getMessages(currentSlug);
      // P1-9: deduplicate by id when merging polled messages
      setMessages((prev) => {
        const ids = new Set(prev.map((m) => m.id));
        const newOnes = fetched.filter((m) => !ids.has(m.id));
        if (newOnes.length === 0) return prev;
        return [...prev, ...newOnes];
      });
      setError(null);
    } catch {
      setError('Could not load messages.');
    } finally {
      setLoading(false);
    }
  }, [currentSlug]);

  useEffect(() => {
    setLoading(true);
    setMessages([]);
    fetchMessages();
    pollRef.current = setInterval(fetchMessages, 8000);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [fetchMessages]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  async function sendMessage() {
    const content = input.trim();
    if (!content || sending) return;
    setSending(true);
    setInput('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    try {
      const msg = await groups.postMessage(currentSlug, content);
      setMessages((prev) => [...prev, msg]);
    } catch {
      setError('Failed to send message.');
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  }

  function handleInput(e: React.ChangeEvent<HTMLTextAreaElement>) {
    setInput(e.target.value);
    e.target.style.height = 'auto';
    e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
  }

  const currentRoleForSlug = ALL_ROLES.find(
    (r) => getRoleConfig(r).slug === currentSlug
  );
  const channelRoleConfig = currentRoleForSlug
    ? getRoleConfig(currentRoleForSlug)
    : getRoleConfig(role);

  return (
    <div className="flex h-full" style={{ backgroundColor: '#06060c' }}>
      {/* Admin sidebar: group switcher */}
      {isAdmin && (
        <aside
          className="w-16 sm:w-48 flex-shrink-0 border-r flex flex-col overflow-y-auto"
          style={{
            backgroundColor: 'rgba(255,255,255,0.03)',
            borderColor: 'rgba(255,255,255,0.08)',
          }}
        >
          <div
            className="px-3 py-3 text-xs font-semibold tracking-wide uppercase border-b hidden sm:block"
            style={{ color: '#44446a', borderColor: 'rgba(255,255,255,0.08)' }}
          >
            Channels
          </div>
          {ALL_ROLES.map((r) => {
            const cfg = getRoleConfig(r);
            const isActive = cfg.slug === currentSlug;
            return (
              <button
                key={r}
                onClick={() => navigate(`/groups/${cfg.slug}`)}
                aria-label={`Switch to #${cfg.slug} channel`}
                className="flex items-center gap-2.5 px-3 py-2.5 w-full text-left transition-colors"
                style={{
                  backgroundColor: isActive ? `${cfg.color}12` : undefined,
                  borderLeft: isActive ? `2px solid ${cfg.color}` : '2px solid transparent',
                }}
                onMouseEnter={(e) => { if (!isActive) (e.currentTarget as HTMLButtonElement).style.backgroundColor = 'rgba(255,255,255,0.04)'; }}
                onMouseLeave={(e) => { if (!isActive) (e.currentTarget as HTMLButtonElement).style.backgroundColor = ''; }}
              >
                <span className="text-base flex-shrink-0">{cfg.icon}</span>
                <span
                  className="text-sm truncate hidden sm:block"
                  style={{ color: isActive ? cfg.color : '#8888aa' }}
                >
                  #{cfg.slug}
                </span>
              </button>
            );
          })}
        </aside>
      )}

      {/* Main chat */}
      <div className="flex flex-col flex-1 min-w-0">
        <TopBar
          title={`${channelRoleConfig.icon} #${currentSlug}`}
          back="/dashboard"
        />

        {/* Messages */}
        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3">
          {loading && (
            <div className="flex justify-center py-8">
              <Loader2 className="w-6 h-6 animate-spin" style={{ color: '#D4007A' }} />
            </div>
          )}

          {!loading && messages.length === 0 && (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <span
                className="text-4xl mb-3 flex items-center justify-center w-16 h-16 rounded-2xl"
                style={{ backgroundColor: `${channelRoleConfig.color}15`, border: `1px solid ${channelRoleConfig.color}25` }}
              >{channelRoleConfig.icon}</span>
              <h3 className="text-base font-semibold text-white mb-1">
                #{currentSlug}
              </h3>
              <p className="text-sm" style={{ color: '#8888aa' }}>
                No messages yet. Start the conversation.
              </p>
            </div>
          )}

          {messages.map((msg, i) => {
            const isMe = msg.sender_id === user?.id;
            const showHeader =
              i === 0 || messages[i - 1].sender_id !== msg.sender_id;
            // P2-14: show date separator when calendar day changes
            const showDateSep =
              i === 0 || !isSameDay(messages[i - 1].created_at, msg.created_at);

            return (
              <div key={msg.id}>
                {showDateSep && (
                  <div className="flex items-center gap-3 py-2">
                    <div className="flex-1 h-px" style={{ background: 'rgba(255,255,255,0.06)' }} />
                    <span className="text-xs font-medium" style={{ color: '#44446a' }}>{getDateLabel(msg.created_at)}</span>
                    <div className="flex-1 h-px" style={{ background: 'rgba(255,255,255,0.06)' }} />
                  </div>
                )}
              <div className={`flex gap-3 ${isMe ? 'flex-row-reverse' : 'flex-row'}`}>
                {!isMe && showHeader && (
                  <Avatar
                    src={msg.sender_avatar}
                    name={msg.sender_name}
                    size="sm"
                  />
                )}
                {!isMe && !showHeader && <div className="w-8 flex-shrink-0" />}
                {isMe && <div className="w-8 flex-shrink-0" />}

                <div className={`flex flex-col max-w-[75%] ${isMe ? 'items-end' : 'items-start'}`}>
                  {showHeader && (
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-xs font-medium" style={{ color: '#f0f0f5' }}>
                        {isMe ? 'You' : msg.sender_name}
                      </span>
                      <RoleBadge role={msg.sender_role} size="sm" showIcon={false} />
                      <span className="text-xs" style={{ color: '#8888aa' }}>
                        {formatTime(msg.created_at)}
                      </span>
                    </div>
                  )}
                  <div
                    className="px-3 py-2 rounded-xl text-sm leading-relaxed whitespace-pre-wrap"
                    style={
                      isMe
                        ? {
                            background: `linear-gradient(135deg, ${channelRoleConfig.color}cc, ${channelRoleConfig.color}99)`,
                            color: 'white',
                            borderBottomRightRadius: '4px',
                          }
                        : {
                            background: 'rgba(255,255,255,0.06)',
                            border: '1px solid rgba(255,255,255,0.08)',
                            color: '#e8e8f0',
                            borderBottomLeftRadius: '4px',
                          }
                    }
                  >
                    {msg.content}
                  </div>
                </div>
              </div>
              </div>
            );
          })}

          {error && (
            <p className="text-center text-xs py-2" style={{ color: '#e11d48' }}>
              {error}
            </p>
          )}
          <div ref={bottomRef} />
        </div>

        {/* Input */}
        <div
          className="px-4 py-3 border-t"
          style={{
            background: 'rgba(10,6,12,0.95)',
            backdropFilter: 'blur(20px)',
            borderColor: 'rgba(255,255,255,0.08)',
          }}
        >
          <div
            className="flex items-end gap-2 rounded-2xl border px-3 py-2"
            style={{
              background: 'rgba(255,255,255,0.05)',
              borderColor: input ? channelRoleConfig.color + '66' : 'rgba(255,255,255,0.1)',
              transition: 'border-color 0.2s',
            }}
          >
            <textarea
              ref={textareaRef}
              value={input}
              onChange={handleInput}
              onKeyDown={handleKeyDown}
              placeholder={`Message #${currentSlug}...`}
              rows={1}
              className="flex-1 resize-none bg-transparent outline-none text-sm leading-relaxed"
              style={{ color: '#f0f0f5', maxHeight: '120px' }}
            />
            <button
              onClick={sendMessage}
              disabled={!input.trim() || sending}
              aria-label="Send message"
              className="w-11 h-11 rounded-full flex items-center justify-center flex-shrink-0 transition-all disabled:opacity-30"
              style={{
                background: input.trim()
                  ? `linear-gradient(135deg, ${channelRoleConfig.color}, #9333ea)`
                  : '#2a2a3a',
              }}
            >
              {sending ? (
                <Loader2 className="w-4 h-4 text-white animate-spin" />
              ) : (
                <Send className="w-4 h-4 text-white" />
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
