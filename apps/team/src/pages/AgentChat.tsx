import { useState, useRef, useEffect, type KeyboardEvent, type ChangeEvent } from 'react';
import { Send, Bot, CheckCircle, XCircle } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { team } from '../lib/api';
import { getRoleConfig } from '../lib/roles';
import { TopBar } from '../components/TopBar';
import { Avatar } from '../components/Avatar';
import type { AgentMessage } from '../lib/types';

const STORAGE_KEY = (role: string) => `pnptv-team-agent-${role}`;

function ToolResultCard({ result }: { result: NonNullable<AgentMessage['tool_result']> }) {
  return (
    <div
      className="flex items-center gap-2 mt-2 px-3 py-2 rounded-lg text-xs"
      style={{
        backgroundColor: result.success ? 'rgba(5,150,105,0.1)' : 'rgba(225,29,72,0.1)',
        border: `1px solid ${result.success ? 'rgba(5,150,105,0.3)' : 'rgba(225,29,72,0.3)'}`,
        color: result.success ? '#059669' : '#e11d48',
      }}
    >
      {result.success ? (
        <CheckCircle className="w-3.5 h-3.5 flex-shrink-0" />
      ) : (
        <XCircle className="w-3.5 h-3.5 flex-shrink-0" />
      )}
      <span className="font-mono">{result.tool}</span>
      <span className="opacity-70">—</span>
      <span>{result.message}</span>
    </div>
  );
}

function TypingIndicator({ color }: { color: string }) {
  return (
    <div className="flex items-center gap-1 px-3 py-2">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="w-2 h-2 rounded-full animate-bounce"
          style={{
            backgroundColor: color,
            animationDelay: `${i * 0.15}s`,
            opacity: 0.7,
          }}
        />
      ))}
    </div>
  );
}

export function AgentChat() {
  const { user } = useAuth();
  const role = user?.role ?? 'cs';
  const roleConfig = getRoleConfig(role);

  const [messages, setMessages] = useState<AgentMessage[]>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY(role));
      if (stored) return JSON.parse(stored);
    } catch {
      // ignore
    }
    return [];
  });

  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    // P2-11: filter out error messages before persisting
    const ERROR_PATTERN = /^(something went wrong|i.?m having trouble|unable to|failed to)/i;
    const safe = messages.filter(
      (m) => !(m.role === 'assistant' && ERROR_PATTERN.test(m.content))
    );
    // P2-18: guard against localStorage size blow-up — keep last 50 messages
    const trimmed = safe.length > 50 ? safe.slice(safe.length - 50) : safe;
    try {
      localStorage.setItem(STORAGE_KEY(role), JSON.stringify(trimmed));
    } catch {
      // QuotaExceededError — silently ignore; next message may fit after trimming
    }
  }, [messages, role]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  async function sendMessage() {
    const content = input.trim();
    if (!content || sending) return;

    const userMsg: AgentMessage = {
      role: 'user',
      content,
      created_at: new Date().toISOString(),
    };

    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setSending(true);

    // Auto-resize textarea reset
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }

    try {
      const history = [...messages, userMsg];
      const data = await team.agentChat(history, role);

      const assistantMsg: AgentMessage = {
        role: 'assistant',
        content: data.reply,
        tool_result: data.tool_result,
        created_at: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch {
      const errorMsg: AgentMessage = {
        role: 'assistant',
        content: 'Something went wrong. Please try again.',
        created_at: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, errorMsg]);
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  }

  function handleInput(e: ChangeEvent<HTMLTextAreaElement>) {
    setInput(e.target.value);
    // Auto-resize
    e.target.style.height = 'auto';
    e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
  }

  function clearHistory() {
    setMessages([]);
    localStorage.removeItem(STORAGE_KEY(role));
    setConfirmClear(false);
  }

  const greeting = messages.length === 0;

  return (
    <div className="flex flex-col h-full" style={{ backgroundColor: '#06060c' }}>
      <TopBar
        title={`${roleConfig.icon} ${roleConfig.label} Agent`}
        back="/dashboard"
        actions={
          messages.length > 0 ? (
            confirmClear ? (
              <div className="flex items-center gap-1">
                <button
                  onClick={clearHistory}
                  className="text-xs px-2.5 py-1.5 rounded-lg font-medium transition-colors"
                  style={{ backgroundColor: 'rgba(225,29,72,0.15)', color: '#e11d48' }}
                >
                  Clear
                </button>
                <button
                  onClick={() => setConfirmClear(false)}
                  className="text-xs px-2.5 py-1.5 rounded-lg transition-colors hover:bg-white/5"
                  style={{ color: '#8888aa' }}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmClear(true)}
                className="text-xs px-2.5 py-1.5 rounded-lg transition-colors hover:bg-white/5"
                style={{ color: '#8888aa' }}
              >
                Clear
              </button>
            )
          ) : undefined
        }
      />

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {greeting && (
          <div className="relative flex flex-col items-center justify-center py-12 text-center">
            <div className="absolute inset-0 pointer-events-none" style={{
              background: `radial-gradient(ellipse 80% 60% at 50% 50%, ${roleConfig.color}0d 0%, transparent 70%)`
            }} />
            <div
              className="w-16 h-16 rounded-2xl flex items-center justify-center mb-4"
              style={{ backgroundColor: `${roleConfig.color}18`, border: `1px solid ${roleConfig.color}25` }}
            >
              <Bot className="w-8 h-8" style={{ color: roleConfig.color }} />
            </div>
            <h2 className="text-lg font-semibold text-white mb-2">
              {roleConfig.label} Agent
            </h2>
            <p className="text-sm max-w-xs" style={{ color: '#8888aa' }}>
              Your AI assistant for {roleConfig.label.toLowerCase()} tasks. Ask me
              anything — I can send DMs, draft posts, check stats, and more.
            </p>
            <div className="flex flex-wrap gap-2 justify-center mt-4">
              {getSuggestions(role).map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    setInput(s);
                    // P2-12: focus the textarea after setting suggestion
                    textareaRef.current?.focus();
                  }}
                  className="px-3 py-1.5 rounded-full text-xs border transition-all hover:border-opacity-60"
                  style={{
                    borderColor: `${roleConfig.color}30`,
                    color: roleConfig.color,
                    backgroundColor: `${roleConfig.color}10`,
                  }}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg, i) => (
          <div
            key={msg.created_at + '-' + i}
            className={`flex gap-3 ${msg.role === 'user' ? 'flex-row-reverse' : 'flex-row'}`}
          >
            {msg.role === 'assistant' ? (
              <div
                className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
                style={{ backgroundColor: `${roleConfig.color}18`, border: `1px solid ${roleConfig.color}25` }}
              >
                <Bot className="w-4 h-4" style={{ color: roleConfig.color }} />
              </div>
            ) : (
              user && (
                <Avatar
                  src={user.avatar_url}
                  name={user.display_name}
                  size="sm"
                />
              )
            )}
            <div
              className={`max-w-[75%] ${msg.role === 'user' ? 'items-end' : 'items-start'} flex flex-col`}
            >
              <div
                className="px-4 py-2.5 rounded-2xl text-sm leading-relaxed whitespace-pre-wrap"
                style={
                  msg.role === 'user'
                    ? {
                        background: `linear-gradient(135deg, ${roleConfig.color}cc, ${roleConfig.color}99)`,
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
              {msg.tool_result && <ToolResultCard result={msg.tool_result} />}
              <span className="text-xs mt-1 px-1" style={{ color: '#8888aa' }}>
                {new Date(msg.created_at).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            </div>
          </div>
        ))}

        {sending && (
          <div className="flex gap-3">
            <div
              className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
              style={{ backgroundColor: `${roleConfig.color}18`, border: `1px solid ${roleConfig.color}25` }}
            >
              <Bot className="w-4 h-4" style={{ color: roleConfig.color }} />
            </div>
            <div
              className="rounded-2xl"
              style={{
                background: 'rgba(255,255,255,0.06)',
                border: '1px solid rgba(255,255,255,0.08)',
                borderBottomLeftRadius: '4px',
              }}
            >
              <TypingIndicator color={roleConfig.color} />
            </div>
          </div>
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
            borderColor: input ? roleConfig.color + '66' : 'rgba(255,255,255,0.1)',
            transition: 'border-color 0.2s',
          }}
        >
          <textarea
            ref={textareaRef}
            value={input}
            onChange={handleInput}
            onKeyDown={handleKeyDown}
            placeholder={`Message ${roleConfig.label} Agent...`}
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
                ? `linear-gradient(135deg, ${roleConfig.color}, #9333ea)`
                : '#2a2a3a',
            }}
          >
            <Send className="w-4 h-4 text-white" />
          </button>
        </div>
        <p className="text-center text-xs mt-1.5" style={{ color: '#33334a' }}>
          Enter to send · Shift+Enter for newline
        </p>
      </div>
    </div>
  );
}

function getSuggestions(role: string): string[] {
  switch (role) {
    case 'admin':
      return ['How many users signed up today?', 'Show pending approvals', 'Revenue this week'];
    case 'cs':
      return ['What are the most common support issues?', 'Draft a refund response', 'Summarize open tickets'];
    case 'debugger':
      return ['Check error logs', 'What deployments ran today?', 'Draft a bug report'];
    case 'marketing':
      return ['Draft a promo post for X', 'Review this campaign copy', 'Suggest 3 email subject lines'];
    case 'social':
      return ['Write an Instagram caption', 'Schedule ideas for this week', 'What hashtags should I use?'];
    case 'creator':
      return ['How is my content performing?', 'Draft a caption for my next video', 'Tips to boost engagement'];
    case 'community':
      return ['How many new members joined today?', 'Draft a welcome message', 'Community engagement ideas'];
    default:
      return ['How can you help me?', 'What can you do?'];
  }
}
