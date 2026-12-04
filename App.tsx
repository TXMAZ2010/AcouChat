import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { protocolService, estimateFileSeconds, estimateMessageSeconds, utf8Length, type ProtocolEvent, type VaultContainer } from './services/protocolService';
import { LIMITS } from './constants';
import type { Message } from './types';
import { Visualizer } from './components/Visualizer';

type Lang = 'fa' | 'en';
type Theme = 'dark' | 'light';
type Tab = 'home' | 'live' | 'vault';
interface Toast { id: number; text: string; kind: 'info' | 'success' | 'error' }

const MAX_VAULT_ATTEMPTS = 3;

function loadPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key) as T | null;
    return v && allowed.includes(v) ? v : fallback;
  } catch {
    return fallback;
  }
}
function savePref(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* storage disabled */ }
}

const subscribe = (cb: () => void) => protocolService.subscribe(cb);
const getSnapshot = () => protocolService.getSnapshot();

const App: React.FC = () => {
  const [tab, setTab] = useState<Tab>('home');
  const [lang, setLang] = useState<Lang>(() => loadPref('acouchat.lang', ['fa', 'en'] as const, 'fa'));
  const [theme, setTheme] = useState<Theme>(() => loadPref('acouchat.theme', ['dark', 'light'] as const, 'dark'));
  const [showIntro, setShowIntro] = useState(() => loadPref('acouchat.intro', ['seen', 'new'] as const, 'new') !== 'seen');
  const [isPrivacyActive, setIsPrivacyActive] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const live = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Live chat state
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [userName, setUserName] = useState('');
  const [joining, setJoining] = useState(false);
  const [micError, setMicError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const [sessionSummary, setSessionSummary] = useState<{ duration: number; peer: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const prevLink = useRef(live);

  // Vault state
  const [vMsg, setVMsg] = useState('');
  const [vSender, setVSender] = useState('');
  const [vPass, setVPass] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [creating, setCreating] = useState(false);
  const [container, setContainer] = useState<VaultContainer | null>(null);
  const [decData, setDecData] = useState<{ text: string; sender: string } | null>(null);
  const [isDec, setIsDec] = useState(false);
  const [decProgress, setDecProgress] = useState(0);
  const [unlockPass, setUnlockPass] = useState('');
  const [passError, setPassError] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [, setAttemptTick] = useState(0);
  // Failed password attempts per file (session only)
  const vaultRegistry = useRef<Record<string, number>>({});

  const t = useCallback((fa: string, en: string) => (lang === 'fa' ? fa : en), [lang]);
  const num = useCallback((n: number) => n.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US'), [lang]);
  const formatDuration = useCallback((totalSeconds: number) => {
    const s = Math.max(0, Math.floor(totalSeconds));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const pad = (v: number) => v.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US', { minimumIntegerDigits: 2 });
    return h > 0 ? `${num(h)}:${pad(m)}:${pad(sec)}` : `${num(m)}:${pad(sec)}`;
  }, [lang, num]);
  const formatSeconds = useCallback((s: number) => (s < 60 ? `${num(Math.ceil(s))} ${t('ثانیه', 's')}` : formatDuration(Math.ceil(s))), [formatDuration, num, t]);

  const toast = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-2), { id, text, kind }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 4500);
  }, []);

  // Preferences & document attributes
  useEffect(() => {
    savePref('acouchat.lang', lang);
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'fa' ? 'rtl' : 'ltr';
    document.title = lang === 'fa' ? 'آکوچت | AcouChat' : 'AcouChat | آکوچت';
  }, [lang]);
  useEffect(() => {
    savePref('acouchat.theme', theme);
    document.documentElement.style.colorScheme = theme;
    document.body.style.backgroundColor = theme === 'dark' ? '#0a0a0c' : '#f8fafc';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0a0a0c' : '#f8fafc');
  }, [theme]);

  // Privacy shield: blur the interface whenever the window loses focus
  useEffect(() => {
    const hide = () => setIsPrivacyActive(true);
    const show = () => setIsPrivacyActive(false);
    const onVisibility = () => (document.visibilityState === 'hidden' ? hide() : show());
    const onContextMenu = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest('input, textarea')) e.preventDefault();
    };
    window.addEventListener('blur', hide);
    window.addEventListener('focus', show);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('contextmenu', onContextMenu);
    return () => {
      window.removeEventListener('blur', hide);
      window.removeEventListener('focus', show);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  // Protocol events
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(() => protocolService.onEvent((e: ProtocolEvent) => {
    const tr = tRef.current;
    if (e.type === 'message') {
      setMessages((prev) => [...prev, { id: e.id, sender: 'peer', text: e.text, timestamp: e.timestamp, status: 'received' }]);
    } else if (e.type === 'delivery') {
      setMessages((prev) => prev.map((m) => (m.id === e.id ? { ...m, status: e.status } : m)));
      if (e.status === 'failed') toast(tr('پیام تحویل نشد. می‌توانید دوباره ارسال کنید.', 'Message not delivered. You can resend it.'), 'error');
    } else if (e.code === 'LINK_ESTABLISHED') {
      setMessages([]);
      setSessionSummary(null);
      toast(tr('ارتباط امن برقرار شد', 'Secure link established'), 'success');
    } else if (e.code === 'NO_RESPONSE') {
      toast(tr('پاسخی دریافت نشد. صدای دستگاه‌ها را بیشتر کرده و دوباره تلاش کنید.', 'No answer. Turn up the volume on both devices and try again.'), 'error');
    } else if (e.code === 'PEER_DISCONNECTED') {
      toast(tr('طرف مقابل تماس را پایان داد', 'The other side ended the call'), 'info');
    }
  }), [toast]);

  // Session summary whenever a connected link ends
  useEffect(() => {
    const prev = prevLink.current;
    if (prev.link === 'connected' && live.link !== 'connected' && prev.connectedAt) {
      setSessionSummary({ duration: (Date.now() - prev.connectedAt) / 1000, peer: prev.peerName });
    }
    prevLink.current = live;
  }, [live]);

  // Ticker for call duration and transmit progress
  useEffect(() => {
    if (live.link === 'offline') return;
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [live.link]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  // ---------- live actions ----------

  const joinChannel = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!userName.trim() || joining) return;
    setJoining(true);
    setMicError('');
    try {
      await protocolService.goOnline(userName);
      setSessionSummary(null);
      setMessages([]);
    } catch (err) {
      const code = (err as Error).message;
      setMicError(
        code === 'MIC_DENIED' ? t('دسترسی به میکروفون رد شد. از تنظیمات مرورگر اجازه دسترسی را فعال کنید.', 'Microphone access was denied. Allow it in your browser settings.')
        : code === 'MIC_NOT_FOUND' ? t('میکروفونی پیدا نشد.', 'No microphone was found.')
        : code === 'MIC_UNSUPPORTED' ? t('این مرورگر از ضبط صدا پشتیبانی نمی‌کند. از نسخه جدید Chrome، Firefox یا Safari استفاده کنید.', 'This browser cannot record audio. Use a recent Chrome, Firefox or Safari.')
        : t('راه‌اندازی صدا ناموفق بود. دوباره تلاش کنید.', 'Could not start audio. Please try again.'),
      );
    } finally {
      setJoining(false);
    }
  };

  const inputBytes = utf8Length(input);
  const canSend = live.link === 'connected' && live.activity === 'idle' && !live.carrier && input.trim().length > 0 && inputBytes <= LIMITS.MAX_LIVE_MESSAGE_BYTES;

  const sendLive = async () => {
    if (!canSend) return;
    const text = input.trim();
    setInput('');
    try {
      const id = await protocolService.sendMessage(text);
      setMessages((prev) => [...prev, { id, sender: 'self', text, timestamp: Date.now(), status: 'sending' }]);
    } catch {
      setInput(text);
      toast(t('ارسال پیام ممکن نشد', 'Could not send the message'), 'error');
    }
  };

  const resend = (id: string) => {
    if (protocolService.resend(id)) setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, status: 'sending' } : m)));
  };

  const endCall = async () => {
    await protocolService.goOffline();
    setMessages([]);
    setInput('');
  };

  // ---------- vault actions ----------

  const resetVaultSession = () => {
    setContainer(null);
    setDecData(null);
    setUnlockPass('');
    setPassError(false);
    setDecProgress(0);
  };

  const goHome = () => { setTab('home'); resetVaultSession(); };

  const vMsgBytes = utf8Length(vMsg);
  const vSenderBytes = utf8Length(vSender.trim());
  const vaultTooLong = vMsgBytes > LIMITS.MAX_FILE_MESSAGE_BYTES;

  const createFile = async () => {
    if (!vMsg.trim() || vaultTooLong || creating) return;
    setCreating(true);
    try {
      const blob = await protocolService.createVaultFile(vMsg, vSender, vPass);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      a.href = url;
      a.download = `AcouChat_${stamp}.wav`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10000);
      setVMsg(''); setVSender(''); setVPass(''); setShowPass(false);
      toast(t('فایل صوتی ساخته و دانلود شد', 'Audio file created and downloaded'), 'success');
    } catch {
      toast(t('ساخت فایل ناموفق بود', 'Could not create the file'), 'error');
    } finally {
      setCreating(false);
    }
  };

  const attemptsUsed = container ? vaultRegistry.current[container.id] || 0 : 0;
  const isVaultLocked = !!container && attemptsUsed >= MAX_VAULT_ATTEMPTS && !decData;

  const tryOpen = async (c: VaultContainer, password?: string) => {
    if ((vaultRegistry.current[c.id] || 0) >= MAX_VAULT_ATTEMPTS) return;
    setIsDec(true);
    try {
      const res = await protocolService.openVault(c, password);
      setDecData(res);
      setPassError(false);
      setUnlockPass('');
      vaultRegistry.current[c.id] = 0;
    } catch (err) {
      const code = (err as Error).message;
      if (code === 'INVALID_PASSWORD') {
        vaultRegistry.current[c.id] = (vaultRegistry.current[c.id] || 0) + 1;
        setAttemptTick((n) => n + 1);
        setPassError(true);
        setUnlockPass('');
      } else if (code !== 'PASSWORD_REQUIRED') {
        toast(t('رمزگشایی ناموفق بود', 'Decryption failed'), 'error');
      }
    } finally {
      setIsDec(false);
    }
  };

  const handleFile = async (file: File | undefined) => {
    if (!file || isDec) return;
    resetVaultSession();
    setIsDec(true);
    try {
      const c = await protocolService.readVaultFile(file, setDecProgress);
      setContainer(c);
      setIsDec(false);
      if (!c.hasPassword) await tryOpen(c);
    } catch (err) {
      const code = (err as Error).message;
      toast(code === 'UNREADABLE_AUDIO'
        ? t('این فایل صوتی قابل خواندن نیست', 'This audio file cannot be read')
        : t('در این فایل صوتی پیام آکوچت پیدا نشد', 'No AcouChat message was found in this audio file'), 'error');
    } finally {
      setIsDec(false);
    }
  };

  // ---------- styling helpers ----------

  const dark = theme === 'dark';
  const baseBg = dark ? 'bg-[#0a0a0c] text-white' : 'bg-[#f8fafc] text-slate-900';
  const cardBg = dark ? 'bg-white/5 border border-white/10' : 'bg-white border border-slate-200 shadow-xl shadow-slate-200/50';
  const inputBg = dark ? 'bg-white/5 border border-white/10 text-white placeholder:text-slate-500' : 'bg-slate-50 border border-slate-200 text-slate-900 placeholder:text-slate-400';
  const mutedText = dark ? 'text-slate-400' : 'text-slate-600';
  const accentText = dark ? 'text-indigo-400' : 'text-indigo-600';
  const headingText = dark ? 'text-white' : 'text-slate-900';
  const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 ' + (dark ? 'focus-visible:ring-offset-[#0a0a0c]' : 'focus-visible:ring-offset-white');
  const iconBtn = `w-10 h-10 flex items-center justify-center rounded-xl border transition-all hover:scale-110 active:scale-90 ${dark ? 'bg-white/5 border-white/10 hover:bg-white/10' : 'bg-white border-slate-200 hover:bg-slate-50 shadow-sm'} ${focusRing}`;

  const callSeconds = live.connectedAt ? (now - live.connectedAt) / 1000 : 0;
  const txProgress = live.txStartedAt && live.txEndsAt ? Math.min(1, Math.max(0, (now - live.txStartedAt) / (live.txEndsAt - live.txStartedAt))) : 0;
  const txRemaining = live.txEndsAt ? Math.max(0, (live.txEndsAt - now) / 1000) : 0;

  const linkLabel = live.link === 'connected' ? <>{t('متصل به', 'Connected to')} <bdi>{live.peerName || t('ناشناس', 'Unknown')}</bdi></>
    : live.link === 'handshake' ? t('در حال برقراری ارتباط امن...', 'Establishing secure link...')
    : live.link === 'waiting' ? t('آنلاین؛ در انتظار تماس', 'Online, waiting for a call')
    : t('آفلاین', 'Offline');

  const activityLabel = useMemo(() => {
    switch (live.activity) {
      case 'sending': return live.link === 'handshake' ? t('در حال ارسال درخواست اتصال', 'Sending call request') : t('در حال ارسال سیگنال', 'Transmitting');
      case 'responding': return t('در حال پاسخ دادن', 'Responding');
      case 'awaitingAck': return t('در انتظار تأیید دریافت', 'Waiting for confirmation');
      case 'lineBusy': return t('خط مشغول است؛ صبر کنید...', 'Line busy, waiting...');
      case 'disconnecting': return t('در حال اعلام پایان تماس (برای قطع فوری دوباره بزنید)', 'Saying goodbye (press again to stop now)');
      default:
        if (live.carrier) return t('در حال دریافت سیگنال...', 'Receiving signal...');
        if (live.link === 'handshake') return t('در انتظار پاسخ طرف مقابل', 'Waiting for the other side to answer');
        if (live.link === 'connected') return t('آماده ارسال و دریافت', 'Ready');
        if (live.link === 'waiting') return t('در حال گوش دادن', 'Listening');
        return '';
    }
  }, [live.activity, live.carrier, live.link, t]);

  const statusDot = live.link === 'connected' ? 'bg-indigo-400 shadow-indigo-400/50'
    : live.link === 'offline' ? 'bg-red-500 shadow-red-500/50'
    : 'bg-green-500 shadow-green-500/50 animate-pulse';

  const timeFmt = useMemo(() => new Intl.DateTimeFormat(lang === 'fa' ? 'fa-IR' : 'en-US', { hour: '2-digit', minute: '2-digit' }), [lang]);

  // ---------- render ----------

  return (
    <div className={`min-h-screen ${baseBg} transition-colors duration-700 font-sans`}>
      <div className={`min-h-screen flex flex-col ${isPrivacyActive ? 'privacy-hidden' : ''}`} aria-hidden={isPrivacyActive || undefined}>
        {showIntro && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-black/90 backdrop-blur-md anim-fade overflow-y-auto" role="dialog" aria-modal="true" aria-labelledby="intro-title">
            <div className={`${dark ? 'bg-[#111118] border border-indigo-500/20' : 'bg-white border border-slate-200'} anim-scale max-w-lg w-full p-6 sm:p-10 rounded-[2.5rem] space-y-8 shadow-2xl my-auto`}>
              <div className="flex items-center gap-4">
                <div className="w-14 h-14 shrink-0 bg-indigo-600 rounded-[1.25rem] flex items-center justify-center text-3xl shadow-lg shadow-indigo-600/20" aria-hidden="true">👋</div>
                <h2 id="intro-title" className={`text-3xl font-black tracking-tight ${headingText}`}>{t('خوش آمدید', 'Welcome')}</h2>
              </div>
              <div className={`space-y-5 text-base leading-relaxed font-medium ${dark ? 'text-slate-300' : 'text-slate-600'}`}>
                <p>{t('آکوچت ابزاری برای انتقال متن از طریق امواج صوتی است. پیام‌ها بدون اینترنت و فقط با میکروفون و بلندگوی دستگاه جابه‌جا می‌شوند.', 'AcouChat transfers text over sound waves. Messages travel without internet, using only your microphone and speaker.')}</p>
                <div className="grid grid-cols-1 gap-3">
                  {[
                    ['🛡️', t('حریم خصوصی: هیچ پیامی ذخیره نمی‌شود و با پایان تماس یا بستن برنامه، همه چیز پاک می‌شود.', 'Privacy: no messages are stored. Ending the call or closing the app clears everything.')],
                    ['🔒', t('امنیت: پیام‌های زنده با کلید یک‌بارمصرف (ECDH + AES-256) رمز می‌شوند. کد امنیتی نمایش‌داده‌شده را با طرف مقابل مقایسه کنید.', 'Security: live messages use a one-time key (ECDH + AES-256). Compare the displayed safety code with the other side.')],
                    ['🔌', t('آفلاین: پس از اولین بارگذاری، برنامه بدون شبکه موبایل یا وای‌فای هم کار می‌کند.', 'Offline: after the first visit, the app also works without mobile data or Wi-Fi.')],
                    ['🔊', t('نکته: صدای هر دو دستگاه را زیاد کنید و آن‌ها را نزدیک هم (حدود ۱ متر) نگه دارید.', 'Tip: turn the volume up on both devices and keep them close (about 1 m).')],
                  ].map(([icon, text]) => (
                    <div key={icon} className={`flex items-start gap-3 ${dark ? 'bg-white/5' : 'bg-slate-100'} p-3 rounded-2xl`}>
                      <span className="text-lg" aria-hidden="true">{icon}</span>
                      <p className="text-xs leading-relaxed">{text}</p>
                    </div>
                  ))}
                </div>
              </div>
              <button
                type="button"
                autoFocus
                onClick={() => { setShowIntro(false); savePref('acouchat.intro', 'seen'); }}
                className={`w-full py-5 bg-indigo-600 hover:bg-indigo-500 rounded-2xl font-black text-white shadow-xl shadow-indigo-600/30 transition-all hover:scale-[1.02] active:scale-95 ${focusRing}`}
              >
                {t('شروع کار با آکوچت', 'Start AcouChat')}
              </button>
            </div>
          </div>
        )}

        <nav className={`fixed top-0 inset-x-0 z-50 backdrop-blur-2xl border-b ${dark ? 'bg-[#0a0a0c]/70 border-white/5' : 'bg-white/70 border-slate-200'}`}>
          <div className="max-w-6xl mx-auto px-4 sm:px-6 h-20 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 sm:gap-4 min-w-0">
              <button type="button" className={`flex items-center gap-3 group rounded-xl ${focusRing}`} onClick={goHome} aria-label={t('صفحه اصلی', 'Home')}>
                <div className="w-10 h-10 shrink-0 bg-linear-to-br from-indigo-500 to-cyan-500 rounded-xl flex items-center justify-center shadow-lg group-hover:rotate-12 transition-transform">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <rect x="3" y="10" width="2" height="4" rx="1" fill="white" />
                    <rect x="7" y="7" width="2" height="10" rx="1" fill="white" />
                    <rect x="11" y="4" width="2" height="16" rx="1" fill="white" />
                    <rect x="15" y="7" width="2" height="10" rx="1" fill="white" />
                    <rect x="19" y="10" width="2" height="4" rx="1" fill="white" />
                  </svg>
                </div>
                <h1 className="hidden sm:block text-xl font-black tracking-tight truncate">{t('آکوچت', 'AcouChat')}</h1>
              </button>
              <a href="https://github.com/TXMAZ2010/AcouChat" target="_blank" rel="noopener noreferrer" className={`opacity-40 hover:opacity-100 transition-opacity flex items-center justify-center rounded-lg ${focusRing}`} title="GitHub" aria-label={t('مخزن گیت‌هاب', 'GitHub repository')}>
                <svg height="22" width="22" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" /></svg>
              </a>
            </div>

            <div className="flex items-center gap-2">
              {live.link !== 'offline' && tab !== 'live' && (
                <button type="button" onClick={() => setTab('live')} className={`h-10 px-3 flex items-center gap-2 rounded-xl text-[11px] font-black ${dark ? 'bg-green-500/10 text-green-400' : 'bg-green-50 text-green-700'} ${focusRing}`}>
                  <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse" aria-hidden="true" />
                  <span className="hidden sm:inline">{t('تماس فعال', 'Live')}</span>
                  <span className="sr-only sm:hidden">{t('تماس فعال', 'Live')}</span>
                </button>
              )}
              {tab !== 'home' && (
                <button type="button" onClick={goHome} className={iconBtn} title={t('بازگشت به منو', 'Home')} aria-label={t('بازگشت به منو', 'Home')}>🏠</button>
              )}
              <div className={`h-4 w-px ${dark ? 'bg-white/10' : 'bg-slate-200'} mx-1`} aria-hidden="true" />
              <button
                type="button"
                onClick={() => setLang(lang === 'fa' ? 'en' : 'fa')}
                className={`${iconBtn} w-12 text-[11px] font-black`}
                title={t('تغییر زبان به انگلیسی', 'Switch to Persian')}
                aria-label={t('تغییر زبان به انگلیسی', 'Switch to Persian')}
              >
                {lang === 'fa' ? 'EN' : 'فا'}
              </button>
              <button
                type="button"
                onClick={() => setTheme(dark ? 'light' : 'dark')}
                className={iconBtn}
                title={dark ? t('حالت روشن', 'Light mode') : t('حالت تیره', 'Dark mode')}
                aria-label={dark ? t('حالت روشن', 'Light mode') : t('حالت تیره', 'Dark mode')}
              >
                {dark ? '☀️' : '🌙'}
              </button>
            </div>
          </div>
        </nav>

        <main className="pt-28 sm:pt-32 pb-12 px-4 sm:px-6 max-w-5xl mx-auto flex-1 w-full">
          {tab === 'home' && (
            <div className="text-center space-y-12 sm:space-y-16 anim-blur">
              <div className="space-y-6">
                <h2 className={`text-4xl sm:text-5xl md:text-7xl font-black ${dark ? 'bg-linear-to-r from-indigo-400 via-purple-400 to-cyan-400 bg-clip-text text-transparent' : 'text-slate-900'} leading-tight tracking-tighter anim-fade`} style={{ animationDelay: '0.1s' }}>
                  {t('ارتباط متنی از طریق صدا', 'Text Communication via Sound')}
                </h2>
                <p className={`${mutedText} text-lg md:text-2xl font-medium max-w-3xl mx-auto anim-fade`} style={{ animationDelay: '0.3s' }}>
                  {t('انتقال آفلاین و رمزنگاری‌شده اطلاعات در محیط‌های فاقد شبکه', 'Encrypted offline data transfer for network-free environments.')}
                </p>
              </div>

              <div className="grid md:grid-cols-2 gap-6 sm:gap-8 max-w-4xl mx-auto">
                <button type="button" onClick={() => setTab('live')} className={`${cardBg} p-8 sm:p-12 rounded-[3rem] hover:shadow-2xl hover:shadow-indigo-500/10 transition-all group hover:-translate-y-2 anim-scale ${focusRing}`} style={{ animationDelay: '0.5s' }}>
                  <div className="text-6xl sm:text-7xl mb-6 sm:mb-8 group-hover:scale-110 group-hover:rotate-6 transition-transform" aria-hidden="true">📡</div>
                  <h3 className="text-2xl sm:text-3xl font-black mb-3">{t('ارتباط زنده', 'Live Link')}</h3>
                  <p className={`${mutedText} text-base leading-relaxed`}>{t('ارسال و دریافت پیام رمزنگاری‌شده بین دو دستگاه به صورت مستقیم', 'Encrypted message exchange directly between two devices')}</p>
                </button>
                <button type="button" onClick={() => { setTab('vault'); resetVaultSession(); }} className={`${cardBg} p-8 sm:p-12 rounded-[3rem] hover:shadow-2xl hover:shadow-indigo-500/10 transition-all group hover:-translate-y-2 anim-scale ${focusRing}`} style={{ animationDelay: '0.6s' }}>
                  <div className="text-6xl sm:text-7xl mb-6 sm:mb-8 group-hover:scale-110 group-hover:-rotate-6 transition-transform" aria-hidden="true">💾</div>
                  <h3 className="text-2xl sm:text-3xl font-black mb-3">{t('بسته‌بندی فایل', 'Data Container')}</h3>
                  <p className={`${mutedText} text-base leading-relaxed`}>{t('ذخیره پیام در قالب یک فایل صوتی WAV، با رمز عبور اختیاری', 'Store a message as a WAV audio file, optionally password-protected')}</p>
                </button>
              </div>
            </div>
          )}

          {tab === 'live' && (
            <div className="space-y-6 sm:space-y-8 anim-fade">
              <div className={`${cardBg} p-5 sm:p-6 rounded-[2rem] flex flex-wrap items-center justify-between gap-4 anim-scale`}>
                <div className="flex items-center gap-4 sm:gap-5 min-w-0">
                  <div className={`w-4 h-4 shrink-0 rounded-full shadow-lg ${statusDot}`} aria-hidden="true" />
                  <div className="flex flex-col min-w-0" aria-live="polite">
                    <span className="font-black text-sm tracking-wide opacity-90 truncate">{linkLabel}</span>
                    {live.link === 'connected' && (
                      <span className={`text-[11px] font-bold ${accentText}`}>
                        {t('زمان گفتگو:', 'Duration:')} <span dir="ltr">{formatDuration(callSeconds)}</span>
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex gap-3">
                  {live.link === 'waiting' && (
                    <button type="button" onClick={() => protocolService.startHandshake()} disabled={live.carrier} className={`px-6 py-4 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white rounded-2xl font-black text-xs transition-all hover:scale-105 active:scale-95 shadow-xl shadow-indigo-600/20 ${focusRing}`}>
                      {t('برقراری تماس', 'Start call')}
                    </button>
                  )}
                  {live.link === 'handshake' && (
                    <button type="button" onClick={() => protocolService.cancelHandshake()} className={`px-6 py-4 ${dark ? 'bg-white/10 hover:bg-white/20' : 'bg-slate-200 hover:bg-slate-300'} rounded-2xl font-black text-xs transition-all hover:scale-105 active:scale-95 ${focusRing}`}>
                      {t('لغو تماس', 'Cancel')}
                    </button>
                  )}
                  {live.link !== 'offline' && (
                    <button type="button" onClick={endCall} className={`px-6 py-4 bg-red-500 hover:bg-red-600 text-white rounded-2xl font-black text-xs transition-all hover:scale-105 active:scale-95 shadow-xl shadow-red-500/20 ${focusRing}`}>
                      {live.link === 'connected' ? t('پایان تماس', 'End call') : t('خروج', 'Go offline')}
                    </button>
                  )}
                </div>
              </div>

              <div className="grid md:grid-cols-3 gap-6 sm:gap-8">
                <div className={`${cardBg} md:col-span-2 h-[min(600px,75vh)] min-h-[460px] rounded-[2.5rem] flex flex-col overflow-hidden shadow-2xl relative`}>
                  {live.link === 'offline' && (
                    <form onSubmit={joinChannel} className={`absolute inset-0 z-10 ${dark ? 'bg-slate-900/60' : 'bg-white/90'} backdrop-blur-xl flex flex-col items-center justify-center p-6 sm:p-12 text-center gap-6 anim-fade overflow-y-auto`}>
                      {sessionSummary && (
                        <div className={`${dark ? 'bg-white/5 border-white/10' : 'bg-slate-50 border-slate-200 shadow-sm'} p-5 rounded-[2rem] border w-full max-w-sm anim-scale`}>
                          <h4 className={`text-xs font-black ${accentText} mb-2`}>{t('خلاصه تماس قبلی', 'Previous session')}</h4>
                          <p className={`text-sm font-bold ${headingText}`}>{t('با:', 'With:')} <bdi>{sessionSummary.peer || t('ناشناس', 'Unknown')}</bdi></p>
                          <p className={`text-sm font-bold ${headingText}`}>{t('مدت زمان:', 'Duration:')} <span dir="ltr">{formatDuration(sessionSummary.duration)}</span></p>
                        </div>
                      )}
                      <div className="w-20 h-20 shrink-0 bg-indigo-600 rounded-[1.5rem] flex items-center justify-center text-4xl shadow-2xl shadow-indigo-600/30" aria-hidden="true">👤</div>
                      <div className="space-y-4 w-full max-w-sm">
                        <label htmlFor="user-name" className={`block text-2xl font-black ${headingText}`}>{t('نام خود را وارد کنید', 'Enter your name')}</label>
                        <p className={`text-xs ${mutedText} font-medium`}>{t('این نام هنگام اتصال برای طرف مقابل نمایش داده می‌شود.', 'This name is shown to the other side when you connect.')}</p>
                        <input
                          id="user-name"
                          value={userName}
                          onChange={(e) => setUserName(e.target.value)}
                          maxLength={20}
                          autoComplete="nickname"
                          dir="auto"
                          placeholder={t('نام شما...', 'Your name...')}
                          className={`w-full p-5 ${inputBg} rounded-2xl outline-none focus:ring-2 ring-indigo-500 transition-all font-bold text-center`}
                        />
                      </div>
                      {micError && <p role="alert" className="text-sm font-bold text-red-500 max-w-sm">{micError}</p>}
                      <button type="submit" disabled={!userName.trim() || joining} className={`w-full max-w-sm py-5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-30 disabled:hover:bg-indigo-600 rounded-2xl font-black text-white transition-all hover:scale-[1.02] active:scale-95 disabled:scale-100 shadow-2xl shadow-indigo-600/30 ${focusRing}`}>
                        {joining ? t('در حال فعال‌سازی میکروفون...', 'Starting microphone...') : t('ورود به شبکه صوتی', 'Go online')}
                      </button>
                    </form>
                  )}

                  <div ref={scrollRef} className="flex-1 p-4 sm:p-8 overflow-y-auto space-y-5" role="log" aria-live="polite" aria-label={t('پیام‌ها', 'Messages')}>
                    {messages.map((m) => {
                      const self = m.sender === 'self';
                      return (
                        <div key={m.id} className={`flex ${self ? 'justify-end' : 'justify-start'} ${lang === 'fa' ? 'anim-slide-rtl' : 'anim-slide-ltr'}`}>
                          <div className={`max-w-[85%] p-4 sm:p-5 rounded-[1.5rem] shadow-lg ${self ? 'bg-indigo-600 text-white rounded-se-none' : dark ? 'bg-white/10 rounded-ss-none border border-white/5' : 'bg-slate-100 text-slate-900 rounded-ss-none border border-slate-200'}`}>
                            <div className={`flex justify-between gap-4 mb-1 text-[10px] font-black ${self ? 'text-white/70' : 'opacity-50'}`}>
                              <span className="truncate" dir="auto">{self ? userName : live.peerName || t('ناشناس', 'Unknown')}</span>
                              <span className="shrink-0">{timeFmt.format(m.timestamp)}</span>
                            </div>
                            <p dir="auto" className="text-sm font-medium leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{m.text}</p>
                            {self && (
                              <div className="mt-2 flex items-center justify-end gap-2 text-[10px] font-bold text-white/80">
                                {m.status === 'sending' && <span>⏳ {t('در حال ارسال', 'Sending')}</span>}
                                {m.status === 'delivered' && <span>✓✓ {t('تحویل شد', 'Delivered')}</span>}
                                {m.status === 'failed' && (
                                  <>
                                    <span>⚠️ {t('تحویل نشد', 'Not delivered')}</span>
                                    {live.link === 'connected' && (
                                      <button type="button" onClick={() => resend(m.id)} className={`underline underline-offset-2 hover:text-white rounded ${focusRing}`}>
                                        {t('ارسال مجدد', 'Resend')}
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {messages.length === 0 && live.link === 'connected' && (
                      <div className="h-full flex flex-col items-center justify-center opacity-60 text-center px-6 sm:px-12 anim-blur">
                        <div className={`${dark ? 'bg-white/5' : 'bg-slate-100'} w-20 h-20 rounded-full flex items-center justify-center mb-6`} aria-hidden="true">
                          <span className="text-5xl">🤝</span>
                        </div>
                        <p className={`text-sm font-bold tracking-tight ${headingText}`}>{t('ارتباط امن برقرار شد. می‌توانید گفتگو را شروع کنید.', 'Secure link established. You can start chatting.')}</p>
                        {live.safetyCode && (
                          <p className={`mt-3 text-xs ${mutedText}`}>{t('برای اطمینان، کد امنیتی را با طرف مقابل مقایسه کنید:', 'To be sure, compare the safety code with the other side:')} <span dir="ltr" className={`font-mono font-black ${accentText}`}>{live.safetyCode}</span></p>
                        )}
                      </div>
                    )}
                    {messages.length === 0 && (live.link === 'waiting' || live.link === 'handshake') && (
                      <div className="h-full flex flex-col items-center justify-center text-center px-6 sm:px-12 anim-blur gap-3">
                        <span className="text-5xl" aria-hidden="true">{live.link === 'handshake' ? '📞' : '👂'}</span>
                        <p className={`text-sm font-bold ${headingText}`}>
                          {live.link === 'handshake'
                            ? t('درخواست اتصال ارسال شد. دستگاه دیگر به صورت خودکار پاسخ می‌دهد.', 'Call request sent. The other device answers automatically.')
                            : t('دستگاه دیگر را هم آنلاین کنید، سپس در یکی از آن‌ها «برقراری تماس» را بزنید.', 'Bring the other device online too, then press "Start call" on one of them.')}
                        </p>
                        <p className={`text-xs ${mutedText}`}>{t('صدای هر دو دستگاه را زیاد و آن‌ها را نزدیک هم نگه دارید. برقراری ارتباط حدود یک دقیقه طول می‌کشد.', 'Keep both devices loud and close. Connecting takes about a minute.')}</p>
                      </div>
                    )}
                  </div>

                  <div className={`px-4 sm:px-8 py-2 ${dark ? 'bg-black/40 border-white/5' : 'bg-slate-50 border-slate-200'} border-t`}>
                    <div className="flex items-center justify-between gap-3 min-h-5">
                      <span className={`text-[11px] font-black ${dark ? 'text-slate-400' : 'text-slate-500'}`} aria-live="polite">{activityLabel}</span>
                      {(live.activity === 'sending' || live.activity === 'responding' || live.activity === 'disconnecting') && live.txEndsAt && (
                        <span className={`text-[11px] font-bold ${accentText}`}>{formatSeconds(txRemaining)}</span>
                      )}
                      {live.carrier && live.activity === 'idle' && <span className="w-2 h-2 bg-green-500 rounded-full animate-ping" aria-hidden="true" />}
                    </div>
                    {live.txEndsAt && (
                      <div className={`mt-1 h-1 rounded-full overflow-hidden ${dark ? 'bg-white/10' : 'bg-slate-200'}`} aria-hidden="true">
                        <div className="h-full bg-indigo-500 transition-[width] duration-200" style={{ width: `${txProgress * 100}%` }} />
                      </div>
                    )}
                  </div>

                  <form
                    onSubmit={(e) => { e.preventDefault(); void sendLive(); }}
                    className={`p-4 sm:p-6 ${dark ? 'bg-black/20' : 'bg-white border-t border-slate-100'} flex flex-col gap-2`}
                  >
                    <div className="flex gap-3">
                      <label htmlFor="live-input" className="sr-only">{t('متن پیام', 'Message text')}</label>
                      <input
                        id="live-input"
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        disabled={live.link !== 'connected'}
                        dir="auto"
                        autoComplete="off"
                        enterKeyHint="send"
                        placeholder={live.link === 'connected' ? t('متن پیام...', 'Message text...') : t('ابتدا تماس را برقرار کنید', 'Connect first')}
                        className={`flex-1 min-w-0 ${inputBg} rounded-2xl p-4 outline-none focus:ring-2 ring-indigo-500/50 transition-all text-sm font-medium disabled:opacity-40`}
                      />
                      <button
                        type="submit"
                        disabled={!canSend}
                        aria-label={t('ارسال', 'Send')}
                        title={t('ارسال', 'Send')}
                        className={`w-14 h-14 shrink-0 bg-indigo-600 rounded-2xl flex items-center justify-center hover:bg-indigo-500 transition-all hover:scale-105 active:scale-90 shadow-lg shadow-indigo-600/20 text-xl disabled:opacity-30 disabled:scale-100 disabled:hover:bg-indigo-600 text-white ${focusRing}`}
                      >
                        <span aria-hidden="true">🚀</span>
                      </button>
                    </div>
                    {live.link === 'connected' && (
                      <div className={`flex justify-between text-[10px] font-bold px-1 ${inputBytes > LIMITS.MAX_LIVE_MESSAGE_BYTES ? 'text-red-500' : mutedText}`}>
                        <span>
                          {inputBytes > LIMITS.MAX_LIVE_MESSAGE_BYTES
                            ? t('پیام بیش از حد طولانی است', 'Message is too long')
                            : input.trim() ? `${t('زمان تقریبی ارسال:', 'Approx. airtime:')} ${formatSeconds(estimateMessageSeconds(inputBytes))}` : ''}
                        </span>
                        <span dir="ltr">{num(inputBytes)}/{num(LIMITS.MAX_LIVE_MESSAGE_BYTES)}</span>
                      </div>
                    )}
                  </form>
                </div>

                <div className="space-y-6 sm:space-y-8 anim-fade" style={{ animationDelay: '0.2s' }}>
                  <div className={`${cardBg} p-6 sm:p-8 rounded-[2.5rem] shadow-xl`}>
                    <h4 className={`text-[11px] font-black uppercase ${mutedText} mb-6 tracking-[0.2em]`}>{t('طیف صوتی', 'Audio spectrum')}</h4>
                    <Visualizer theme={theme} label={t('نمایش طیف صوتی میکروفون', 'Live microphone spectrum')} />
                  </div>
                  <div className={`p-6 sm:p-8 rounded-[2.5rem] border ${dark ? 'bg-indigo-500/5 border-indigo-500/10' : 'bg-indigo-50/50 border-indigo-100'} shadow-xl`}>
                    <h4 className={`text-[11px] font-black uppercase ${accentText} mb-4 tracking-[0.2em]`}>{t('اطلاعات سیگنال', 'Signal info')}</h4>
                    <dl className={`space-y-4 text-xs font-mono ${dark ? 'opacity-80' : 'text-slate-600'}`} dir="ltr">
                      {[
                        ['MODE', 'BFSK 1200/2200 Hz', ''],
                        ['RATE', '12.5 bit/s', ''],
                        ['SECURITY', live.link === 'connected' ? 'ECDH-P256 · AES-GCM' : 'NONE', ''],
                        ['SAFETY CODE', live.safetyCode || '—', live.safetyCode ? accentText : ''],
                        ['LINK', live.link === 'offline' ? 'OFFLINE' : live.link === 'connected' ? 'SECURE' : 'LISTENING', live.link === 'offline' ? 'text-red-500' : 'text-green-500'],
                      ].map(([k, v, cls], i, arr) => (
                        <div key={k} className={`flex justify-between gap-3 ${i < arr.length - 1 ? `border-b ${dark ? 'border-white/5' : 'border-slate-200'} pb-2` : ''}`}>
                          <dt>{k}</dt>
                          <dd className={`font-black text-end ${cls}`}>{v}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                </div>
              </div>
            </div>
          )}

          {tab === 'vault' && (
            <div className="anim-fade">
              <div className="grid md:grid-cols-2 gap-6 sm:gap-10">
                <form
                  onSubmit={(e) => { e.preventDefault(); void createFile(); }}
                  className={`${cardBg} p-6 sm:p-10 rounded-[3rem] space-y-8 anim-scale shadow-2xl`}
                  style={{ animationDelay: '0.1s' }}
                >
                  <div className="flex items-center gap-4">
                    <span className="text-3xl" aria-hidden="true">📦</span>
                    <h3 className={`text-2xl font-black ${headingText}`}>{t('ساخت فایل WAV', 'Create WAV file')}</h3>
                  </div>
                  <div className="space-y-5">
                    <div className="space-y-1">
                      <label htmlFor="v-sender" className="block text-[11px] font-black opacity-60 px-2">{t('فرستنده', 'Sender')}</label>
                      <input id="v-sender" value={vSender} onChange={(e) => setVSender(e.target.value)} maxLength={30} dir="auto" placeholder={t('نام فرستنده (اختیاری)', 'Sender name (optional)')} className={`w-full p-4 ${inputBg} rounded-2xl text-sm outline-none focus:ring-2 ring-indigo-500/30 transition-all font-medium`} />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="v-msg" className="block text-[11px] font-black opacity-60 px-2">{t('پیام', 'Message')}</label>
                      <textarea id="v-msg" value={vMsg} onChange={(e) => setVMsg(e.target.value)} dir="auto" placeholder={t('پیام شما...', 'Your secure message...')} className={`w-full p-4 ${inputBg} rounded-2xl h-44 resize-none text-sm outline-none focus:ring-2 ring-indigo-500/30 transition-all font-medium`} />
                      <div className={`flex justify-between text-[10px] font-bold px-2 ${vaultTooLong ? 'text-red-500' : mutedText}`}>
                        <span>{vaultTooLong ? t('پیام بیش از حد طولانی است', 'Message is too long') : vMsg.trim() ? `${t('طول فایل:', 'File length:')} ${formatSeconds(estimateFileSeconds(vMsgBytes, vSenderBytes))}` : ''}</span>
                        <span dir="ltr">{num(vMsgBytes)}/{num(LIMITS.MAX_FILE_MESSAGE_BYTES)}</span>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="v-pass" className="block text-[11px] font-black opacity-60 px-2">{t('رمز عبور', 'Password')}</label>
                      <div className="relative">
                        <input id="v-pass" type={showPass ? 'text' : 'password'} value={vPass} onChange={(e) => setVPass(e.target.value)} autoComplete="new-password" placeholder={t('رمز عبور (اختیاری)', 'Password (optional)')} className={`w-full p-4 pe-14 ${inputBg} rounded-2xl text-sm outline-none focus:ring-2 ring-indigo-500/30 transition-all font-medium`} />
                        <button type="button" onClick={() => setShowPass((v) => !v)} className={`absolute inset-y-0 end-2 my-auto h-10 w-10 rounded-xl flex items-center justify-center opacity-60 hover:opacity-100 ${focusRing}`} aria-label={showPass ? t('پنهان کردن رمز', 'Hide password') : t('نمایش رمز', 'Show password')} aria-pressed={showPass}>
                          {showPass ? '🙈' : '👁️'}
                        </button>
                      </div>
                      <p className={`text-[10px] px-2 leading-relaxed ${vPass ? 'text-green-600' : 'text-amber-500'}`}>
                        {vPass
                          ? t('فقط کسی که رمز را بداند می‌تواند پیام را بخواند.', 'Only someone who knows the password can read the message.')
                          : t('بدون رمز، هر کسی که آکوچت داشته باشد می‌تواند پیام را بخواند.', 'Without a password, anyone with AcouChat can read the message.')}
                      </p>
                    </div>
                  </div>
                  <button type="submit" disabled={!vMsg.trim() || vaultTooLong || creating} className={`w-full py-5 bg-linear-to-r from-indigo-600 to-blue-600 rounded-2xl font-black text-white shadow-2xl shadow-indigo-600/30 transition-all hover:scale-[1.02] active:scale-95 disabled:opacity-30 disabled:scale-100 ${focusRing}`}>
                    {creating ? t('در حال ساخت فایل...', 'Creating file...') : t('ذخیره به صورت صوت', 'Save as audio')}
                  </button>
                </form>

                <div className={`${cardBg} p-6 sm:p-10 rounded-[3rem] flex flex-col anim-scale shadow-2xl`} style={{ animationDelay: '0.2s' }}>
                  <div className="flex items-center gap-4 mb-8">
                    <span className="text-3xl" aria-hidden="true">🔓</span>
                    <h3 className={`text-2xl font-black ${headingText}`}>{t('استخراج پیام', 'Extract message')}</h3>
                  </div>

                  {decData ? (
                    <div className="space-y-6 anim-scale flex-1 flex flex-col justify-center">
                      <div className={`p-6 sm:p-8 ${dark ? 'bg-indigo-500/5 border-indigo-500/20' : 'bg-indigo-50 border-indigo-200'} border rounded-[2.5rem] shadow-inner relative overflow-hidden`}>
                        <div className={`absolute top-0 end-0 w-32 h-32 ${dark ? 'bg-indigo-500/10' : 'bg-indigo-500/5'} blur-[60px] rounded-full pointer-events-none`} aria-hidden="true" />
                        <div className={`flex justify-between items-center gap-3 text-[11px] font-black ${accentText} mb-6`}>
                          <span className="flex items-center gap-2 min-w-0"><span aria-hidden="true">👤</span><span className="truncate">{t('فرستنده', 'From')}: <bdi>{decData.sender || t('ناشناس', 'Unknown')}</bdi></span></span>
                          <span className="shrink-0 bg-indigo-500 text-white px-3 py-1 rounded-full text-[10px] shadow-lg shadow-indigo-500/20">{t('رمزگشایی شد', 'Decrypted')}</span>
                        </div>
                        <p dir="auto" className={`text-lg sm:text-xl font-bold leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-80 overflow-y-auto ${headingText}`}>{decData.text}</p>
                      </div>
                      <button type="button" onClick={resetVaultSession} className={`w-full py-5 ${dark ? 'bg-white/5 hover:bg-white/10 border-white/5' : 'bg-slate-100 hover:bg-slate-200 text-slate-900 border-slate-200'} border rounded-2xl text-xs font-black transition-all hover:scale-[1.02] active:scale-95 ${focusRing}`}>{t('پاکسازی و خروج', 'Clear & exit')}</button>
                    </div>
                  ) : isVaultLocked ? (
                    <div className={`flex-1 flex flex-col items-center justify-center p-6 sm:p-10 text-center space-y-6 border-2 border-red-500/30 rounded-[2.5rem] ${dark ? 'bg-red-500/5' : 'bg-red-50'} anim-fade`} role="alert">
                      <div className="w-24 h-24 bg-red-500/10 rounded-full flex items-center justify-center anim-scale" aria-hidden="true">
                        <span className="text-6xl">🔒</span>
                      </div>
                      <div className="space-y-2">
                        <h4 className="text-red-500 text-xl font-black">{t('دسترسی مسدود شد', 'Access blocked')}</h4>
                        <p className={`text-sm ${mutedText} leading-relaxed font-medium`}>{t('به دلیل ۳ بار تلاش ناموفق برای ورود رمز، دسترسی به این فایل در این نشست قطع شد.', 'Access to this file was blocked for this session after 3 failed attempts.')}</p>
                      </div>
                      <button type="button" onClick={resetVaultSession} className={`px-8 py-4 ${dark ? 'bg-white/10 hover:bg-white/20' : 'bg-slate-200 hover:bg-slate-300'} rounded-2xl text-xs font-black transition-all hover:scale-105 active:scale-90 ${focusRing}`}>{t('تلاش با فایل دیگر', 'Try another file')}</button>
                    </div>
                  ) : container?.hasPassword ? (
                    <form
                      onSubmit={(e) => { e.preventDefault(); if (unlockPass) void tryOpen(container, unlockPass); }}
                      className={`flex-1 flex flex-col justify-center p-6 ${dark ? 'bg-red-500/5 border-red-500/20' : 'bg-red-50 border-red-200'} border rounded-[2rem] space-y-4 anim-fade`}
                    >
                      <div className="flex justify-between items-center gap-3">
                        <label htmlFor="unlock-pass" className="text-[12px] font-black text-red-500">{t('این فایل رمز دارد. رمز عبور را وارد کنید', 'This file is protected. Enter the password')}</label>
                        <span className="shrink-0 text-[10px] bg-red-500 text-white px-3 py-1 rounded-full font-black">{num(MAX_VAULT_ATTEMPTS - attemptsUsed)} {t('فرصت', 'left')}</span>
                      </div>
                      {container.sender && <p className={`text-xs ${mutedText}`}>{t('فرستنده', 'From')}: <bdi>{container.sender}</bdi></p>}
                      <input
                        id="unlock-pass"
                        type="password"
                        autoFocus
                        value={unlockPass}
                        onChange={(e) => { setUnlockPass(e.target.value); setPassError(false); }}
                        autoComplete="off"
                        placeholder="••••••••"
                        aria-invalid={passError}
                        className={`w-full p-4 ${dark ? 'bg-black/40 text-white' : 'bg-white border border-red-100 text-slate-900'} rounded-2xl text-sm outline-none focus:ring-2 ring-red-500/30 transition-all font-black tracking-widest`}
                      />
                      {passError && <p role="alert" className="text-xs font-bold text-red-500">{t('رمز عبور اشتباه است', 'Wrong password')}</p>}
                      <div className="flex gap-3">
                        <button type="submit" disabled={!unlockPass || isDec} className={`flex-1 py-4 bg-red-500 hover:bg-red-600 disabled:opacity-40 text-white rounded-2xl text-xs font-black transition-all active:scale-95 ${focusRing}`}>
                          {isDec ? t('در حال بررسی...', 'Checking...') : t('باز کردن', 'Unlock')}
                        </button>
                        <button type="button" onClick={resetVaultSession} className={`px-5 py-4 ${dark ? 'bg-white/10 hover:bg-white/20' : 'bg-white hover:bg-slate-100 border border-slate-200'} rounded-2xl text-xs font-black ${focusRing}`}>{t('انصراف', 'Cancel')}</button>
                      </div>
                    </form>
                  ) : (
                    <label
                      htmlFor="vault-file"
                      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => { e.preventDefault(); setDragOver(false); void handleFile(e.dataTransfer.files?.[0]); }}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInputRef.current?.click(); } }}
                      tabIndex={0}
                      role="button"
                      aria-busy={isDec}
                      className={`flex-1 border-2 border-dashed ${dragOver ? 'border-indigo-500 bg-indigo-500/10' : dark ? 'border-indigo-500/20' : 'border-indigo-300'} rounded-[2.5rem] flex flex-col items-center justify-center hover:bg-indigo-500/5 group transition-all min-h-[360px] p-6 text-center ${isDec ? 'pointer-events-none' : ''} ${focusRing}`}
                    >
                      <input
                        id="vault-file"
                        ref={fileInputRef}
                        type="file"
                        accept="audio/*,.wav"
                        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; void handleFile(f); }}
                        className="hidden"
                      />
                      <div className={`w-24 h-24 ${dark ? 'bg-indigo-500/5' : 'bg-indigo-50'} rounded-full flex items-center justify-center group-hover:scale-110 group-hover:bg-indigo-500/10 transition-all mb-6`} aria-hidden="true">
                        <span className="text-6xl">{isDec ? '⏳' : '📥'}</span>
                      </div>
                      <span className={`text-sm font-black tracking-wide ${dark ? 'opacity-80' : 'text-indigo-600'}`}>
                        {isDec ? `${t('در حال پردازش...', 'Processing...')} ${num(Math.round(decProgress * 100))}${lang === 'fa' ? '٪' : '%'}` : t('انتخاب یا رها کردن فایل صوتی', 'Choose or drop an audio file')}
                      </span>
                      {!isDec && <span className={`mt-2 text-[11px] ${mutedText}`}>{t('فایل WAV ساخته‌شده با آکوچت', 'A WAV file created with AcouChat')}</span>}
                    </label>
                  )}
                </div>
              </div>
            </div>
          )}
        </main>

        <footer className={`w-full p-12 text-center flex flex-col items-center mt-auto ${dark ? 'opacity-50' : 'opacity-70'}`}>
          <p className={`text-[9px] font-black uppercase tracking-[0.6em] ${dark ? 'text-indigo-400' : 'text-indigo-600'}`} dir="ltr">
            Authored by <a href="https://github.com/TXMAZ2010" target="_blank" rel="noopener noreferrer" className="hover:underline">Taymaz</a>
          </p>
          <div className="mt-3">
            <a href="https://www.netlify.com" target="_blank" rel="noopener noreferrer" dir="ltr" className={`text-[8px] font-bold uppercase tracking-widest hover:underline ${dark ? 'text-indigo-400' : 'text-indigo-500'}`}>
              This site is powered by Netlify
            </a>
          </div>
        </footer>
      </div>

      {/* Toasts */}
      <div className="fixed bottom-4 inset-x-0 z-[150] flex flex-col items-center gap-2 px-4 pointer-events-none" aria-live="assertive">
        {toasts.map((x) => (
          <div key={x.id} role="status" className={`anim-fade pointer-events-auto max-w-md w-full px-5 py-4 rounded-2xl shadow-2xl text-sm font-bold text-white ${x.kind === 'error' ? 'bg-red-500' : x.kind === 'success' ? 'bg-emerald-600' : 'bg-slate-800'}`}>
            {x.text}
          </div>
        ))}
      </div>

      {/* Privacy shield (outside the blurred content) */}
      {isPrivacyActive && (
        <button
          type="button"
          onClick={() => setIsPrivacyActive(false)}
          className="fixed inset-0 z-[200] flex items-center justify-center bg-transparent backdrop-blur-[2px] w-full"
          aria-label={t('بازگشت به برنامه', 'Resume')}
        >
          <div className="text-center space-y-4 anim-fade bg-black/30 p-12 rounded-[3rem] backdrop-blur-md border border-white/10 shadow-2xl">
            <span className="text-7xl block mb-2 drop-shadow-xl" aria-hidden="true">🔒</span>
            <p className="text-white font-black text-2xl tracking-tight drop-shadow-lg">{t('حالت امن فعال است', 'Privacy mode active')}</p>
            <p className="text-white/70 text-xs font-medium tracking-widest uppercase">{t('برای بازگشت کلیک کنید', 'Tap to resume')}</p>
          </div>
        </button>
      )}
    </div>
  );
};

export default App;
