import {
  useState,
  useEffect,
  useRef,
  useCallback,
  type KeyboardEvent,
  type ChangeEvent,
} from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Send, Loader2, ArrowLeft, Plus } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { dms, ApiError } from '../lib/api';
import { TopBar } from '../components/TopBar';
import { Avatar } from '../components/Avatar';
import type { DMThread, DMMessage } from '../lib/types';

const SANTINO_ID = '8599671840';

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

export function DirectMessages() {
  const { userId } = useParams<{ userId?: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();

  const [threads, setThreads] = useState<DMThread[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(true);
  const [activeThread, setActiveThread] = useState<DMThread | null>(null);
  const [messages, setMessages] = useState<DMMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [input, setInput] = useState('');
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [newThreadUserId, setNewThreadUserId] = useState<string | null>(userId ?? null);
  const [newThreadInput, setNewThreadInput] = useState('');
  const [newThreadError, setNewThreadError] = useState<string | null>(null);
  const [showNewThread, setShowNewThread] = useState(false);

  const bottomRef = useRef<HTMLDivElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Reactive mobile breakpoint — avoids stale snapshot from window.innerWidth at mount time
  const [isMobile, setIsMobile] = useState(() => window.innerWidth < 640);
  useEffect(() => {
    const mql = window.matchMedia('(max-width: 639px)');
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);

  // Load threads
  const loadThreads = useCallback(async () => {
    try {
      const data = await dms.getThreads();
      setThreads(data);
    } catch {
      // ignore
    } finally {
      setThreadsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadThreads();
  }, [loadThreads]);

  // Handle /dms/:userId route — open or create thread
  useEffect(() => {
    if (!userId) return;
    setNewThreadUserId(userId);
    // Check if thread exists
    const existing = threads.find((t) => t.other_user_id === userId);
    if (existing) {
      openThread(existing);
    } else {
      // Show new thread compose
      setShowNewThread(true);
    }
  }, [userId, threads]); // eslint-disable-line react-hooks/exhaustive-deps

  function openThread(thread: DMThread) {
    setActiveThread(thread);
    setShowNewThread(false);
    loadMessages(thread.id);
  }

  async function loadMessages(threadId: string) {
    setMessagesLoading(true);
    try {
      const data = await dms.getMessages(threadId);
      setMessages(data);
    } catch {
      setMessages([]);
    } finally {
      setMessagesLoading(false);
    }
  }

  // Poll active thread
  useEffect(() => {
    if (!activeThread) return;
    pollRef.current = setInterval(() => loadMessages(activeThread.id), 8000);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [activeThread]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  async function sendMessage() {
    const content = input.trim();
    if (!content || sending || !activeThread) return;
    setSending(true);
    setSendError(null);
    setInput('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    try {
      const msg = await dms.sendMessage(activeThread.id, content);
      setMessages((prev) => [...prev, msg]);
    } catch {
      // Restore the failed message text so the user can retry
      setInput(content);
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
        textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 120)}px`;
      }
      setSendError('Failed to send. Tap Send to retry.');
    } finally {
      setSending(false);
    }
  }

  async function startNewThread() {
    const content = newThreadInput.trim();
    if (!content || !newThreadUserId || sending) return;
    setSending(true);
    setNewThreadError(null);
    try {
      const { thread_id } = await dms.startThread(newThreadUserId, content);
      await loadThreads();
      const data = await dms.getMessages(thread_id);
      setMessages(data);
      const updated = await dms.getThreads();
      setThreads(updated);
      const newThread = updated.find((t) => t.id === thread_id);
      if (newThread) {
        setActiveThread(newThread);
        setShowNewThread(false);
        setNewThreadInput('');
        navigate(`/dms`, { replace: true });
      }
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message || 'Failed to send message.'
          : 'Something went wrong. Please try again.';
      setNewThreadError(msg);
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (showNewThread) {
        startNewThread();
      } else {
        sendMessage();
      }
    }
  }

  function handleInput(e: ChangeEvent<HTMLTextAreaElement>) {
    setInput(e.target.value);
    e.target.style.height = 'auto';
    e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
  }

  const showList = !activeThread && !showNewThread;
  const showThread = !!activeThread || showNewThread;

  return (
    <div className="flex h-full" style={{ backgroundColor: '#06060c' }}>
      {/* Thread list (always on desktop, conditional on mobile) */}
      {(!isMobile || showList) && (
        <aside
          className={`${isMobile ? 'w-full' : 'w-72'} flex-shrink-0 flex flex-col border-r`}
          style={{ backgroundColor: 'rgba(255,255,255,0.02)', borderColor: 'rgba(255,255,255,0.08)' }}
        >
          <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'rgba(255,255,255,0.08)' }}>
            <div className="flex items-center gap-2">
              {isMobile && (
                <button onClick={() => navigate('/dashboard')} className="p-1">
                  <ArrowLeft className="w-4 h-4" style={{ color: '#8888aa' }} />
                </button>
              )}
              <span className="text-sm font-semibold" style={{ color: '#f0f0f5' }}>
                Direct Messages
              </span>
            </div>
            <button
              onClick={() => {
                setShowNewThread(true);
                setActiveThread(null);
                setNewThreadUserId(SANTINO_ID);
              }}
              className="p-1.5 rounded-lg hover:bg-white/5 transition-colors"
              aria-label="New direct message"
              title="New DM"
            >
              <Plus className="w-4 h-4" style={{ color: '#D4007A' }} />
            </button>
          </div>

          {/* Quick: DM Santino */}
          <button
            onClick={() => {
              const existing = threads.find((t) => t.other_user_id === SANTINO_ID);
              if (existing) {
                openThread(existing);
              } else {
                setNewThreadUserId(SANTINO_ID);
                setActiveThread(null);
                setShowNewThread(true);
              }
            }}
            className="flex items-center gap-3 px-4 py-3 border-b transition-colors hover:bg-white/5"
            style={{ borderColor: 'rgba(255,255,255,0.08)' }}
          >
            <div
              className="w-8 h-8 rounded-full flex items-center justify-center"
              style={{ background: 'linear-gradient(135deg, #D4007A, #9333ea)' }}
            >
              <span className="text-sm font-bold text-white">S</span>
            </div>
            <div className="text-left min-w-0">
              <div className="text-sm font-medium" style={{ color: '#f0f0f5' }}>
                Santino ⚡
              </div>
              <div className="text-xs" style={{ color: '#D4007A' }}>
                Quick message
              </div>
            </div>
          </button>

          <div className="flex-1 overflow-y-auto">
            {/* P1-5: skeleton rows instead of spinner */}
            {threadsLoading && (
              <div className="space-y-1 p-2">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-3 px-3 py-3">
                    <div
                      className="w-9 h-9 rounded-full flex-shrink-0 animate-pulse"
                      style={{ backgroundColor: '#2a2a3a' }}
                    />
                    <div className="flex-1 space-y-1.5">
                      <div
                        className="h-3 rounded animate-pulse"
                        style={{ backgroundColor: '#2a2a3a', width: '60%' }}
                      />
                      <div
                        className="h-2.5 rounded animate-pulse"
                        style={{ backgroundColor: '#1a1a24', width: '80%' }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
            {/* P1-6: empty state with CTA button navigating to Santino DM */}
            {!threadsLoading && threads.length === 0 && (
              <div className="flex flex-col items-center py-8 px-4 gap-3">
                <p className="text-center text-xs" style={{ color: '#8888aa' }}>
                  No conversations yet.
                </p>
                <button
                  onClick={() => {
                    setNewThreadUserId(SANTINO_ID);
                    setActiveThread(null);
                    setShowNewThread(true);
                  }}
                  className="px-4 py-2 rounded-xl text-xs font-medium transition-all hover:opacity-90"
                  style={{
                    background: 'linear-gradient(135deg, #D4007A, #9333ea)',
                    color: 'white',
                  }}
                >
                  Message Santino
                </button>
              </div>
            )}
            {threads.map((thread) => (
              <button
                key={thread.id}
                onClick={() => openThread(thread)}
                className="w-full flex items-center gap-3 px-4 py-3 text-left transition-all hover:bg-white/5"
                style={{
                  backgroundColor:
                    activeThread?.id === thread.id ? 'rgba(212,0,122,0.1)' : undefined,
                  borderLeft:
                    activeThread?.id === thread.id
                      ? '2px solid #D4007A'
                      : '2px solid transparent',
                }}
              >
                <Avatar
                  src={thread.other_user_avatar}
                  name={thread.other_user_name}
                  size="sm"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between">
                    <span
                      className="text-sm font-medium truncate"
                      style={{ color: '#f0f0f5' }}
                    >
                      {thread.other_user_name}
                    </span>
                    <span className="text-xs flex-shrink-0 ml-2" style={{ color: '#8888aa' }}>
                      {formatTime(thread.last_message_at)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs truncate" style={{ color: '#8888aa' }}>
                      {thread.last_message}
                    </span>
                    {thread.unread_count > 0 && (
                      <span
                        className="ml-2 text-xs px-1.5 py-0.5 rounded-full font-medium flex-shrink-0"
                        style={{
                          backgroundColor: '#D4007A',
                          color: 'white',
                        }}
                      >
                        {thread.unread_count}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </aside>
      )}

      {/* Active thread / compose */}
      {(!isMobile || showThread) && (
        <div className="flex flex-col flex-1 min-w-0">
          {showNewThread ? (
            <>
              <div
                className="flex items-center gap-3 px-4 py-3 border-b"
                style={{ borderColor: 'rgba(255,255,255,0.08)', backgroundColor: 'rgba(255,255,255,0.03)' }}
              >
                <button
                  onClick={() => {
                    setShowNewThread(false);
                    navigate('/dms', { replace: true });
                  }}
                  className="p-1"
                >
                  <ArrowLeft className="w-4 h-4" style={{ color: '#8888aa' }} />
                </button>
                <span className="text-sm font-semibold" style={{ color: '#f0f0f5' }}>
                  New Message
                </span>
              </div>
              <div className="flex-1 flex flex-col items-center justify-center px-6">
                <div
                  className="w-14 h-14 rounded-full flex items-center justify-center mb-3"
                  style={{ background: 'linear-gradient(135deg, #D4007A, #9333ea)' }}
                >
                  <span className="text-2xl font-bold text-white">S</span>
                </div>
                <h3 className="text-base font-semibold text-white mb-1">Santino</h3>
                <p className="text-xs mb-6" style={{ color: '#8888aa' }}>
                  @pnptvoficial · Founder
                </p>
                {newThreadError && (
                  <p
                    className="text-xs mb-3 text-center max-w-sm"
                    style={{ color: '#e11d48' }}
                    role="alert"
                  >
                    {newThreadError}
                  </p>
                )}
                <div
                  className="w-full max-w-sm rounded-2xl border p-1"
                  style={{
                    background: 'rgba(255,255,255,0.05)',
                    borderColor: newThreadError ? '#e11d4866' : 'rgba(255,255,255,0.1)',
                  }}
                >
                  <textarea
                    value={newThreadInput}
                    onChange={(e) => {
                      setNewThreadInput(e.target.value);
                      if (newThreadError) setNewThreadError(null);
                    }}
                    onKeyDown={handleKeyDown}
                    placeholder="Write a message..."
                    rows={3}
                    className="w-full resize-none bg-transparent outline-none text-sm px-3 py-2 leading-relaxed"
                    style={{ color: '#f0f0f5' }}
                    autoFocus
                  />
                  <div className="flex justify-end px-2 pb-2">
                    <button
                      onClick={startNewThread}
                      disabled={!newThreadInput.trim() || sending}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-medium transition-all disabled:opacity-30"
                      style={{
                        background: 'linear-gradient(135deg, #D4007A, #9333ea)',
                        color: 'white',
                      }}
                    >
                      {sending ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <>
                          <Send className="w-3.5 h-3.5" />
                          Send
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </>
          ) : activeThread ? (
            <>
              {/* Thread header */}
              <div
                className="flex items-center gap-3 px-4 py-3 border-b"
                style={{ borderColor: 'rgba(255,255,255,0.08)', backgroundColor: 'rgba(255,255,255,0.03)' }}
              >
                {isMobile && (
                  <button onClick={() => setActiveThread(null)} className="p-1">
                    <ArrowLeft className="w-4 h-4" style={{ color: '#8888aa' }} />
                  </button>
                )}
                <Avatar
                  src={activeThread.other_user_avatar}
                  name={activeThread.other_user_name}
                  size="sm"
                />
                <span className="text-sm font-semibold" style={{ color: '#f0f0f5' }}>
                  {activeThread.other_user_name}
                </span>
              </div>

              {/* Messages */}
              <div className="flex-1 overflow-y-auto px-4 py-4 space-y-2">
                {messagesLoading && (
                  <div className="flex justify-center py-8">
                    <Loader2 className="w-5 h-5 animate-spin" style={{ color: '#D4007A' }} />
                  </div>
                )}
                {messages.map((msg) => {
                  const isMe = msg.sender_id === user?.id;
                  return (
                    <div
                      key={msg.id}
                      className={`flex gap-2 ${isMe ? 'flex-row-reverse' : 'flex-row'}`}
                    >
                      {!isMe && (
                        <Avatar
                          src={msg.sender_avatar}
                          name={msg.sender_name}
                          size="xs"
                        />
                      )}
                      <div className={`flex flex-col max-w-[75%] ${isMe ? 'items-end' : 'items-start'}`}>
                        <div
                          className="px-3 py-2 rounded-xl text-sm leading-relaxed whitespace-pre-wrap"
                          style={
                            isMe
                              ? {
                                  background:
                                    'linear-gradient(135deg, #D4007Acc, #D4007A99)',
                                  color: 'white',
                                  borderBottomRightRadius: '4px',
                                }
                              : {
                                  background: 'rgba(255,255,255,0.06)',
                                  color: '#e8e8f0',
                                  border: '1px solid rgba(255,255,255,0.08)',
                                  borderBottomLeftRadius: '4px',
                                }
                          }
                        >
                          {msg.content}
                        </div>
                        <span className="text-xs mt-0.5 px-1" style={{ color: '#8888aa' }}>
                          {formatTime(msg.created_at)}
                        </span>
                      </div>
                    </div>
                  );
                })}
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
                {sendError && (
                  <p
                    className="text-xs mb-2 px-1"
                    style={{ color: '#e11d48' }}
                    role="alert"
                  >
                    {sendError}
                  </p>
                )}
                <div
                  className="flex items-end gap-2 rounded-2xl border px-3 py-2"
                  style={{
                    background: 'rgba(255,255,255,0.05)',
                    borderColor: sendError ? '#e11d4866' : input ? '#D4007A66' : 'rgba(255,255,255,0.1)',
                    transition: 'border-color 0.2s',
                  }}
                >
                  <textarea
                    ref={textareaRef}
                    value={input}
                    onChange={(e) => {
                      handleInput(e);
                      if (sendError) setSendError(null);
                    }}
                    onKeyDown={handleKeyDown}
                    placeholder={`Message ${activeThread.other_user_name}...`}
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
                        ? 'linear-gradient(135deg, #D4007A, #9333ea)'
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
            </>
          ) : (
            // P2-16: TopBar always at the top of the layout column, not inside the centered div
            <div className="flex flex-col flex-1 min-w-0">
              <TopBar />
              <div className="flex flex-col items-center justify-center flex-1">
                <div
                  className="w-14 h-14 rounded-2xl flex items-center justify-center mb-3"
                  style={{ backgroundColor: 'rgba(212,0,122,0.12)' }}
                >
                  <Send className="w-7 h-7" style={{ color: '#D4007A' }} />
                </div>
                <h3 className="text-base font-semibold text-white mb-1">Select a conversation</h3>
                <p className="text-sm" style={{ color: '#8888aa' }}>
                  Choose from the list or start a new DM
                </p>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
