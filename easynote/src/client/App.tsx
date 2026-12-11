import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, ArrowLeft, ArrowUpDown, BookOpen, Check, CheckSquare, ChevronDown, ChevronRight, ClipboardList, Clock, Command, Copy, Download, ExternalLink, FileText, Folder as FolderIcon, FolderInput, FolderOpen, FolderPlus, GitMerge, History, ImagePlus, Keyboard, Link2, ListTree, LoaderCircle, LogOut, Maximize2, Menu, Minimize2, Moon, MoreHorizontal, Paperclip, PanelLeftClose, PanelLeftOpen, Pencil, Pin, Plus, Printer, RefreshCw, Save, Search, Settings, Share2, ShieldCheck, Square, Sun, Tag, Tags, Trash2, Upload, Users, WifiOff, X, RotateCcw, PenLine } from 'lucide-react';
import { attachmentExtensions, attachmentMimes, MAX_FOLDER_DEPTH, MAX_NOTE_ATTACHMENTS, noteAttachmentIds, type Folder, type ManagedNoteShare, type Note, type NoteInput, type NoteSummary, type NoteTask, type Session, type SharedNote, type Version } from '../shared/types';
import { compareFolders, mixFolderEntries } from '../shared/order';
import { api, setSession, setUnauthorizedHandler, uploadAttachment, uploadImage } from './api';
import { AccountSecurity } from './AccountSecurity';
import { AiAccess } from './AiAccess';
import { Editor, Preview, toggleMarkdownTask, type EditorHandle, type EditorViewportAnchor } from './Editor';
import { NoteSharing } from './NoteSharing';
import { ShareManagement } from './ShareManagement';
import { shareRoute } from './shareRoute';
import { UserManagement } from './UserManagement';
import { clearAccountStorage, forgetCachedSession, loadOfflineSession, cacheSession, loadMirroredNote } from './drafts';
import { SUCCESS_FEEDBACK_DURATION_MS } from './feedbackConfig';
import { headings, noteLink } from './knowledge';
import {
  createPdfFile,
  defaultPdfOptions,
  downloadPdfFile,
  isMobilePdfTarget,
  pdfFilename,
  renderPdfPreviewPages,
  type PdfExportOptions,
} from './pdf';
import { useNotebook } from './useNotebook';
import {
  claimPendingShare,
  composeNote,
  pendingRecord,
  readPendingShare,
  savePendingShare,
  type SharedContent,
  type SharedFile,
} from './shareTarget';
import { exportArchive, exportLocalDrafts, exportNote, importExternalFiles, MissingCachedFilesError } from './transfer';
import type { NoteConflictField } from './merge';
import { dateLocale, setUiLanguage, t, translate, uiLanguage } from './i18n';

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

function IconButton({ label, tooltip = t(label), children, className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; tooltip?: string | false }) {
  const resolvedClass = className ? (className.includes('icon-button') ? className : `icon-button ${className}`) : 'icon-button';
  return <button className={resolvedClass} data-tooltip={tooltip || undefined} aria-label={t(label)} {...props}>{children}</button>;
}

function BrandIcon({ size }: { size: number }) {
  return <img className="brand-icon" src="/easynote-icon.svg" width={size} height={size} alt="" aria-hidden="true" />;
}

const DialogFeedbackContext = createContext<((target: HTMLElement, mounted: boolean) => void) | null>(null);

function Modal({ title, children, close, className }: { title: string; children: ReactNode; close(): void; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  const registerFeedback = useContext(DialogFeedbackContext);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    // showModal() focuses the first focusable control, which is the header close button: it then
    // shows a stray focus ring and Enter closes the dialog, while the field marked
    // data-autofocus never gets focus (it mounts before the dialog is open). Claim the intended
    // target here, falling back to the dialog container so the close button keeps a clean look.
    (dialog.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ?? dialog).focus();
  }, []);
  useLayoutEffect(() => {
    const target = feedbackRef.current;
    if (!target || !registerFeedback) return;
    registerFeedback(target, true);
    return () => registerFeedback(target, false);
  }, [registerFeedback]);
  return <dialog className={className} ref={ref} tabIndex={-1}
    onCancel={(e) => { e.preventDefault(); close(); }} onClick={(e) => { if (e.target === ref.current) close(); }}>
    <header className="dialog-header"><h2>{t(title)}</h2><IconButton label={t('close')} onClick={close}><X size={18} /></IconButton></header>
    <div className="dialog-feedback-anchor" ref={feedbackRef} />
    {children}
  </dialog>;
}

function PdfPagePreview({ pages, progress, error }: { pages: Blob[]; progress: string; error: string }) {
  const [urls, setUrls] = useState<string[]>([]);
  useEffect(() => {
    const next = pages.map((page) => URL.createObjectURL(page));
    setUrls(next);
    return () => next.forEach((url) => URL.revokeObjectURL(url));
  }, [pages]);
  return <section className="pdf-preview-panel" aria-label={t('PDF 分页预览')} aria-busy={!!progress}>
    <header><strong>{t('分页预览')}</strong><span>{pages.length ? t('{0} 页', pages.length) : ''}</span></header>
    <div className="pdf-preview-pages">
      {progress || pages.length > 0 && !urls.length
        ? <div className="pdf-preview-status"><LoaderCircle className="spin" size={18} />{progress || t('正在打开分页预览')}</div>
        : error
          ? <div className="pdf-preview-error" role="alert">{error}</div>
          : urls.map((url, index) => <figure key={url}>
            <img src={url} alt={t('PDF 第 {0} 页', index + 1)} />
            <figcaption>{index + 1} / {urls.length}</figcaption>
          </figure>)}
    </div>
  </section>;
}

function moveButtonFocus(event: ReactKeyboardEvent<HTMLElement>, selector: string) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(selector)]
    .filter((button) => !button.disabled);
  if (!buttons.length) return;
  const current = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(selector) : null;
  const index = current ? buttons.indexOf(current) : -1;
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? buttons.length - 1
      : event.key === 'ArrowDown' ? Math.min(index + 1, buttons.length - 1)
        : Math.max(index < 0 ? buttons.length - 1 : index - 1, 0);
  event.preventDefault();
  buttons[next].focus();
}

function highlightMatches(text: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const haystack = text.toLocaleLowerCase();
  const normalizedNeedle = needle.toLocaleLowerCase();
  const parts: ReactNode[] = [];
  let offset = 0;
  let match = haystack.indexOf(normalizedNeedle);
  while (match >= 0) {
    if (match > offset) parts.push(text.slice(offset, match));
    parts.push(<mark className="search-highlight" key={`${match}-${parts.length}`}>{text.slice(match, match + needle.length)}</mark>);
    offset = match + needle.length;
    match = haystack.indexOf(normalizedNeedle, offset);
  }
  if (!parts.length) return text;
  if (offset < text.length) parts.push(text.slice(offset));
  return parts;
}

function noteExcerptText(markdown: string, query: string) {
  const needle = query.trim().toLocaleLowerCase();
  return markdown
    .replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (source, alt: string, href: string) => {
      const label = alt ? `[${t('图片')}：${alt}]` : `[${t('图片')}]`;
      return needle && !label.toLocaleLowerCase().includes(needle) && href.toLocaleLowerCase().includes(needle)
        ? `${label} ${source}`
        : label;
    })
    .replace(/[#*`]/g, '');
}

const isMacPlatform = () => typeof navigator !== 'undefined' && (
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || '') ||
  /Macintosh|Mac OS X/i.test(navigator.userAgent || '') ||
  ((navigator as any).userAgentData?.platform === 'macOS')
);

function syncPopoutStyles(targetDoc: Document, title: string, dark: boolean) {
  targetDoc.head.innerHTML = '';

  const metaCharset = targetDoc.createElement('meta');
  metaCharset.setAttribute('charset', 'utf-8');
  targetDoc.head.appendChild(metaCharset);

  const baseEl = targetDoc.createElement('base');
  baseEl.href = typeof window !== 'undefined' ? window.location.origin : '/';
  targetDoc.head.appendChild(baseEl);

  const metaVp = targetDoc.createElement('meta');
  metaVp.name = 'viewport';
  metaVp.content = 'width=device-width, initial-scale=1';
  targetDoc.head.appendChild(metaVp);

  const titleEl = targetDoc.createElement('title');
  titleEl.textContent = `${title} - EasyNote`;
  targetDoc.head.appendChild(titleEl);

  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (icon) targetDoc.head.appendChild(icon.cloneNode(true));

  document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel="stylesheet"], style').forEach((node) => {
    if (node instanceof HTMLLinkElement && node.sheet) {
      try {
        const style = targetDoc.createElement('style');
        style.textContent = Array.from(node.sheet.cssRules, (rule) => rule.cssText).join('\n');
        targetDoc.head.appendChild(style);
        return;
      } catch { /* Fall back to the linked stylesheet. */ }
    }
    targetDoc.head.appendChild(node.cloneNode(true));
  });

  targetDoc.documentElement.dataset.theme = dark ? 'dark' : 'light';
  targetDoc.documentElement.lang = document.documentElement.lang || 'zh-CN';
  targetDoc.body.className = 'popout-reader-window';
}

const conflictFieldName: Record<NoteConflictField, string> = {
  title: '标题',
  content: '正文',
  tags: '标签',
  pinned: '置顶状态',
  archived: '归档状态',
  deletedAt: '删除状态',
  folderId: '所在目录',
};

function conflictFieldValue(note: Note, field: NoteConflictField, folders: { id: string; name: string }[] = []): string {
  if (field === 'tags') return note.tags.join('、') || t('无标签');
  if (field === 'pinned') return note.pinned ? t('已置顶') : t('未置顶');
  if (field === 'archived') return note.archived ? t('已归档') : t('未归档');
  if (field === 'deletedAt') return note.deletedAt ? t('已移入回收站') : t('正常笔记');
  if (field === 'folderId') return folders.find((item) => item.id === note.folderId)?.name ?? t('根目录');
  return note[field] || t('（空）');
}

function nextFrame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

function sourceLineOffset(content: string, line: number) {
  let offset = 0;
  for (let index = 0; index < line; index++) {
    const newline = content.indexOf('\n', offset);
    if (newline < 0) return content.length;
    offset = newline + 1;
  }
  return offset;
}

async function waitForPrintReady() {
  const deadline = Date.now() + 15_000;
  await nextFrame();
  await nextFrame();
  while (Date.now() < deadline) {
    const root = document.querySelector<HTMLElement>('.print-document[data-printing="true"]');
    const images = [...(root?.querySelectorAll<HTMLImageElement>('img') ?? [])];
    const diagramsReady = !root?.querySelector('[data-mermaid-source], [data-math-display]');
    const imagesReady = images.every((image) => image.complete && image.naturalWidth > 0);
    const fontsReady = !document.fonts || document.fonts.status === 'loaded';
    if (root && diagramsReady && imagesReady && fontsReady) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(t('PDF 内容准备超时，请检查笔记中的图片或图表后重试。'));
}

function canSharePdf(file: File) {
  try {
    return typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

function SharedPage({ code }: { code: string | null }) {
  const [note, setNote] = useState<SharedNote | null>(null);
  const [error, setError] = useState(code === null ? 'invalid' : '');
  useEffect(() => {
    if (code === null) return;
    void api.sharedNote(code).then(({ note: value }) => {
      setNote(value);
      document.title = `${value.title || t('untitled_note')} · EasyNote`;
    }).catch((reason: unknown) => setError(String(reason)));
  }, [code]);
  return <main className="shared-page">
    <header><div className="brand"><BrandIcon size={25} /><span>EasyNote</span></div><span>{t('只读分享')}</span></header>
    {error ? <div className="shared-error"><h1>{t('链接不可用')}</h1><p>{t('分享链接不存在、已撤销或已经过期。')}</p></div> :
      !note ? <div className="shared-loading"><LoaderCircle className="spin" size={22} />{t('正在读取笔记…')}</div> :
        <article className="shared-document">
          <h1>{note.title || t('untitled_note')}</h1>
          <div className="document-meta">
            <time>{t('更新于 {0}', new Date(note.updatedAt).toLocaleString(dateLocale()))}</time>
            <span>{note.expiresAt === null ? t('永久有效') : t('有效至 {0}', new Date(note.expiresAt).toLocaleString(dateLocale()))}</span>
          </div>
          <Preview content={note.content} name={note.title} onImage={(src) => window.open(src, '_blank', 'noopener,noreferrer')} />
        </article>}
  </main>;
}

export default function App() {
  const route = shareRoute(window.location.pathname);
  if (route === null) return <PrivateApp />;
  return <SharedPage code={route.status === 'shared' ? route.code : null} />;
}

function PrivateApp() {
  const [session, updateSession] = useState<Session | null>(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState('');
  const bootGeneration = useRef(0);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [authMode, setAuthMode] = useState<'login' | 'register' | 'reset'>('login');
  const [confirmation, setConfirmation] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [issuedRecoveryCode, setIssuedRecoveryCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const applySession = (value: Session) => {
    setSession(value);
    updateSession(value);
    if (value.user && !value.offline) void cacheSession(value);
  };
  const restoreSession = async (value: Session, cached: Session | null) => {
    if (!cached?.user || cached.user.id === value.user?.id) {
      applySession(value);
      return;
    }
    setPassword('');
    setBootError(value.user ? '' : t('登录已过期，请重新登录。'));
    try { await clearAccountStorage(cached.user.id); }
    catch (error) { setBootError((message) => `${message}\n${String(error)}`.trim()); }
    // A reload from the login screen must not revive the old offline session.
    applySession(value);
  };
  const boot = () => {
    const generation = ++bootGeneration.current;
    setBooting(true);
    setBootError('');
    let cached: Session | null = null;
    const local = loadOfflineSession().then((value) => {
      if (generation !== bootGeneration.current) return;
      cached = value;
      if (cached?.user) applySession(cached);
    }).catch(() => { /* A cache failure must not block online login. */ });
    void api.session().then(async (value) => {
      await local;
      if (generation === bootGeneration.current) return restoreSession(value, cached);
    }).catch(async (error: unknown) => {
      await local;
      if (generation === bootGeneration.current && !cached?.user) setBootError(String(error));
    }).finally(() => {
      if (generation === bootGeneration.current) setBooting(false);
    });
    return () => { bootGeneration.current++; };
  };
  useEffect(() => {
    setUnauthorizedHandler(() => {
      bootGeneration.current++;
      setBooting(false);
      setPassword('');
      setBootError(t('登录已过期，请重新登录。'));
      updateSession((current) => {
        if (current?.user) void forgetCachedSession(current.user.id);
        return current ? { ...current, user: null, csrf: null, expiresAt: null, offline: false } : current;
      });
    });
    return () => setUnauthorizedHandler(null);
  }, []);
  useEffect(() => {
    const capturePrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    const installed = () => setInstallPrompt(null);
    window.addEventListener('beforeinstallprompt', capturePrompt);
    window.addEventListener('appinstalled', installed);
    return () => {
      window.removeEventListener('beforeinstallprompt', capturePrompt);
      window.removeEventListener('appinstalled', installed);
    };
  }, []);
  useEffect(boot, []);
  useEffect(() => {
    if (!session?.offline || booting) return;
    let running = false;
    let cancelled = false;
    const reconnect = async () => {
      if (running) return;
      running = true;
      try {
        const value = await api.session();
        if (!cancelled) await restoreSession(value, session);
      } catch { /* Keep the cached library available until the server returns. */ }
      finally { running = false; }
    };
    const timer = setInterval(() => void reconnect(), 5_000);
    window.addEventListener('online', reconnect);
    void reconnect();
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('online', reconnect);
    };
  }, [booting, session?.offline, session?.user?.id]);
  if (booting && !session) return <main className="login">
    <div className="login-form" role="status" aria-live="polite">
      <div className="brand login-brand"><BrandIcon size={32} /><h1>EasyNote</h1></div>
      <div className="login-heading">{t('正在连接')}</div>
      <LoaderCircle className="spin" size={22} aria-label={t('正在连接')} />
    </div>
  </main>;
  if (session?.user) return <AccountWorkspace
    key={session.user.id}
    session={session}
    installApp={installPrompt ? async () => {
      const prompt = installPrompt;
      setInstallPrompt(null);
      await prompt.prompt();
      await prompt.userChoice;
    } : undefined}
    logout={async () => {
      bootGeneration.current++;
      setBooting(false);
      let storageError = '';
      try { await clearAccountStorage(session.user!.id); }
      catch (error) { storageError = t('本机离线数据清理失败：{0}', String(error)); }
      setPassword('');
      setBootError(storageError);
      applySession({ ...session, user: null, csrf: null, expiresAt: null, offline: false });
    }}
  />;
  return <main className="login">
    <form className="login-form" onSubmit={(e) => {
      e.preventDefault(); setBusy(true); setBootError('');
      const action = authMode === 'login'
        ? api.login(username, password).then((value) => { applySession(value); setPassword(''); })
        : authMode === 'register'
          ? password !== confirmation
            ? Promise.reject(new Error(t('两次输入的密码不一致。')))
            : api.register(username, password).then((value) => {
              setIssuedRecoveryCode(value.recoveryCode);
              setPassword('');
              setConfirmation('');
            })
          : password !== confirmation
            ? Promise.reject(new Error(t('两次输入的新密码不一致。')))
            : api.resetPassword(username, recoveryCode, password).then(() => {
              setAuthMode('login');
              setPassword('');
              setConfirmation('');
              setRecoveryCode('');
              setBootError(t('密码已重置，请登录。'));
            });
      void action.catch((error: unknown) => setBootError(String(error))).finally(() => setBusy(false));
    }}>
      <div className="brand login-brand"><BrandIcon size={32} /><h1>EasyNote</h1></div>
      <div className="login-heading">{authMode === 'register' ? t('创建账户') : authMode === 'reset' ? t('恢复账户') :
        session ? session.configured ? t('登录笔记') : t('等待初始化') : t('登录笔记')}</div>
      {issuedRecoveryCode && <div className="recovery-result" role="status">
        <strong>{t('保存恢复代码')}</strong>
        <code>{issuedRecoveryCode}</code>
        <p>{t('账号需要管理员批准后才能登录，此代码仅显示一次。')}</p>
        <button type="button" onClick={() => void navigator.clipboard.writeText(issuedRecoveryCode)}>{t('复制恢复代码')}</button>
      </div>}
      <label>{t('username')}<input autoComplete="username" required maxLength={32} value={username} onChange={(e) => setUsername(e.target.value)} /></label>
      {authMode === 'reset' && <label>{t('恢复代码')}<input autoComplete="off" required value={recoveryCode} onChange={(e) => setRecoveryCode(e.target.value)} /></label>}
      <label>{authMode === 'reset' ? t('新密码') : t('password')}<input autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
        type="password" required minLength={authMode === 'login' ? undefined : 12} maxLength={128}
        value={password} onChange={(e) => setPassword(e.target.value)} /></label>
      {authMode !== 'login' && <label>{t('确认密码')}<input autoComplete="new-password" type="password" required minLength={12}
        maxLength={128} value={confirmation} onChange={(e) => setConfirmation(e.target.value)} /></label>}
      <button className="primary" disabled={busy || !session?.configured || authMode === 'register' && !session.registrationEnabled}>
        {busy ? t('处理中…') : authMode === 'register' ? t('提交注册') : authMode === 'reset' ? t('重置密码') : t('登录')}
      </button>
      <div className="login-actions">
        {authMode !== 'login' ? <button type="button" onClick={() => { setAuthMode('login'); setBootError(''); }}>{t('返回登录')}</button> :
          <>{session?.registrationEnabled && <button type="button" onClick={() => { setAuthMode('register'); setIssuedRecoveryCode(''); }}>{t('注册')}</button>}
            <button type="button" onClick={() => setAuthMode('reset')}>{t('使用恢复代码')}</button></>}
      </div>
      {bootError && <div role="alert" className="error-box"><pre>{bootError}</pre><button type="button" onClick={boot}>{t('重新连接')}</button></div>}
    </form>
  </main>;
}

function AccountWorkspace({ session, installApp, logout }: { session: Session; installApp?(): Promise<void>; logout(): Promise<void> }) {
  const [ownsLock, setOwnsLock] = useState<boolean | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let release: (() => void) | undefined;
    let hasLock = false;
    let channel: BroadcastChannel | undefined;
    const waiting = new AbortController();
    const standalone = window.matchMedia('(display-mode: standalone)').matches
      || window.matchMedia('(display-mode: fullscreen)').matches;
    const claimForeground = () => {
      if (standalone && !document.hidden && !hasLock) channel?.postMessage({ type: 'claim' });
    };

    if (!navigator.locks) { setOwnsLock(false); return; }

    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(`easynote-editor-lock:${session.user!.id}`);
      channel.onmessage = (e) => {
        if (e.data?.type === 'claim' && hasLock) {
          hasLock = false;
          channel?.postMessage({ type: 'yielded' });
          release?.();
          if (!cancelled) setOwnsLock(false);
        }
      };
    }

    const holdLock = async (lock: Lock | null) => {
      if (cancelled || !lock) return;
      hasLock = true;
      setOwnsLock(true);
      await new Promise<void>((resolve) => { release = resolve; });
      hasLock = false;
    };
    // Queue behind the current owner so closing it or explicitly yielding wakes us
    // without a reload. Abort the queued request when this workspace is replaced.
    void navigator.locks.request(`easynote-editor:${session.user!.id}`, { ifAvailable: true }, async (lock) => {
      if (cancelled) return;
      if (lock) return holdLock(lock);
      setOwnsLock(false);
      claimForeground();
      void navigator.locks.request(`easynote-editor:${session.user!.id}`, { signal: waiting.signal }, holdLock)
        .catch(() => { if (!cancelled) setOwnsLock(false); });
    }).catch(() => { if (!cancelled) setOwnsLock(false); });
    const onVisibility = () => {
      if (standalone && !document.hidden && !hasLock) setAttempt((value) => value + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      waiting.abort();
      document.removeEventListener('visibilitychange', onVisibility);
      channel?.close();
      release?.();
    };
  }, [session.user!.id, attempt]);

  const handleReopen = () => {
    setOwnsLock(null);
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(`easynote-editor-lock:${session.user!.id}`);
      let done = false;
      const proceed = () => {
        if (done) return;
        done = true;
        channel.close();
        setAttempt((n) => n + 1);
      };
      channel.onmessage = (e) => {
        if (e.data?.type === 'yielded') proceed();
      };
      channel.postMessage({ type: 'claim' });
      setTimeout(proceed, 150);
    } else {
      setAttempt((n) => n + 1);
    }
  };

  if (ownsLock) return <Notebook session={session} installApp={installApp} logout={logout} />;
  return <main className="login"><div className="login-form">
    <div className="brand login-brand"><BrandIcon size={32} /><h1>EasyNote</h1></div>
    <div className="login-heading">{ownsLock === null ? t('正在打开笔记') : navigator.locks ? t('另一个标签页正在编辑') : t('浏览器不支持安全编辑锁')}</div>
    {ownsLock === false && navigator.locks && <button className="primary" onClick={handleReopen}>{t('重新打开')}</button>}
  </div></main>;
}

type DisplayMode = 'source' | 'live' | 'read';

const displayModeKey = (userId: string) => `easynote-display-mode:v1:${userId}`;

// Accounts may still carry the pre-release values written while the editor had two modes.
function readDisplayMode(userId: string): DisplayMode {
  try {
    const stored = localStorage.getItem(displayModeKey(userId));
    if (stored === 'source' || stored === 'live' || stored === 'read') return stored;
    if (stored === 'edit') return 'source';
    if (stored === 'preview') return 'read';
  } catch { /* Storage can be disabled; the default live mode must still open. */ }
  return 'live';
}

function writeDisplayMode(userId: string, mode: DisplayMode) {
  try { localStorage.setItem(displayModeKey(userId), mode); } catch { /* Preference is optional. */ }
}

function Notebook({ session, installApp, logout }: { session: Session; installApp?(): Promise<void>; logout(): Promise<void> }) {
  const book = useNotebook(session);
  const [visibleEntryLimit, setVisibleEntryLimit] = useState(50);
  const accountId = session.user?.id ?? '';
  const [layout, setLayout] = useState<DisplayMode>(() => readDisplayMode(accountId));
  // The last explicit editing mode; reading mode and programmatic navigation return here.
  const lastEditingMode = useRef<Exclude<DisplayMode, 'read'>>(readDisplayMode(accountId) === 'source' ? 'source' : 'live');
  // Failed renders are state, not a ref: clearing one must re-render the note that asked for live again.
  const [failedNotes, setFailedNotes] = useState<Set<string>>(() => new Set());
  const viewportAnchor = useRef<EditorViewportAnchor | null>(null);
  const viewportCorrection = useRef(0);
  const readButton = useRef<HTMLButtonElement>(null);
  const [mobileNote, updateMobileNote] = useState(false);
  const mobileHistoryKey = 'easynoteMobileNote';
  const mobileHistoryId = useRef(crypto.randomUUID());
  const setMobileNote = (open: boolean) => {
    if (!open && history.state?.[mobileHistoryKey] === mobileHistoryId.current) {
      // Wait for popstate before showing the list, so a quick reopen cannot be
      // overwritten by the previous asynchronous history traversal.
      history.back();
    } else {
      updateMobileNote(open);
    }
  };
  useEffect(() => {
    const onPopState = () => {
      updateMobileNote(history.state?.[mobileHistoryKey] === mobileHistoryId.current);
      setMobileNoteActions(false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  useLayoutEffect(() => {
    if (!window.matchMedia('(max-width: 640px)').matches) return;
    const isNoteEntry = history.state?.[mobileHistoryKey] === mobileHistoryId.current;
    if (mobileNote && !isNoteEntry) {
      history.pushState({ ...history.state, [mobileHistoryKey]: mobileHistoryId.current }, '');
    }
  }, [mobileNote]);
  const [mobileNavigation, setMobileNavigation] = useState(false);
  const [mobileSearch, setMobileSearch] = useState(false);
  const [mobileNoteActions, setMobileNoteActions] = useState(false);
  const [folderDialog, setFolderDialog] = useState<{ mode: 'create' | 'rename' | 'delete' | 'move'; folder?: Folder; parentId?: string | null; name?: string } | null>(null);
  const [noteContextMenu, setNoteContextMenu] = useState<{ noteId: string; x: number; y: number; trashed: boolean } | null>(null);
  const [folderContextMenu, setFolderContextMenu] = useState<{ x: number; y: number; folder: Folder | null } | null>(null);
  const folderMenuTrigger = useRef<HTMLButtonElement | null>(null);
  const [moveNoteIds, setMoveNoteIds] = useState<string[] | null>(null);
  const [sidebar, setSidebar] = useState(true);
  const [resizingList, setResizingList] = useState(false);
  const [noteListWidth, setNoteListWidth] = useState(() => {
    const stored = localStorage.getItem('easynote-note-list-width');
    if (stored === null) return 300;
    const saved = Number(stored);
    return Number.isFinite(saved) ? Math.min(440, Math.max(220, saved)) : 300;
  });
  const noteListWidthRef = useRef(noteListWidth);
  const resizeStart = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const tagPickerRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const el = tagPickerRef.current;
      if (el && el.open && !el.contains(e.target as Node)) el.open = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const el = tagPickerRef.current;
      if (el && el.open && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        el.open = false;
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);
  const [settings, setSettings] = useState(false);
  const [storagePersistent, setStoragePersistent] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    void (async () => {
      let persistent = false;
      try {
        const storage = navigator.storage;
        persistent = await storage?.persisted?.() || await storage?.persist?.() || false;
      } catch { /* Storage permission failures must not interrupt editing or saving. */ }
      if (active) setStoragePersistent(persistent);
    })();
    return () => { active = false; };
  }, []);
  const [accountSecurity, setAccountSecurity] = useState(false);
  const [userManagement, setUserManagement] = useState(false);
  const [registrationEnabled, setRegistrationEnabled] = useState(session.registrationEnabled);
  const [taskCenter, setTaskCenter] = useState(false);
  const [tasks, setTasks] = useState<NoteTask[]>([]);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [tasksCursor, setTasksCursor] = useState<string | null>(null);
  const [shareManagement, setShareManagement] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [commandPalette, setCommandPalette] = useState(false);
  const [commandQuery, setCommandQuery] = useState('');
  const [commandNotes, setCommandNotes] = useState<NoteSummary[]>([]);
  const [shortcutHelp, setShortcutHelp] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [pdfProgress, setPdfProgress] = useState('');
  const [pdfExport, setPdfExport] = useState(false);
  const [pdfName, setPdfName] = useState('');
  const [pdfOptions, setPdfOptions] = useState<PdfExportOptions>(defaultPdfOptions);
  const [pdfPreviewFile, setPdfPreviewFile] = useState<File | null>(null);
  const [pdfPreviewPages, setPdfPreviewPages] = useState<Blob[]>([]);
  const [pdfPreviewError, setPdfPreviewError] = useState('');
  const [printNote, setPrintNote] = useState<Note | null>(null);
  const [inspector, setInspector] = useState(false);
  const [backlinks, setBacklinks] = useState<NoteSummary[]>([]);
  const [linkPicker, setLinkPicker] = useState(false);
  const [linkQuery, setLinkQuery] = useState('');
  const [linkNotes, setLinkNotes] = useState<NoteSummary[]>([]);
  const [tagManager, setTagManager] = useState(false);
  const [newTagInput, setNewTagInput] = useState('');
  const [editingTag, setEditingTag] = useState<string | null>(null);
  const [editingTagValue, setEditingTagValue] = useState('');
  const [mergingTag, setMergingTag] = useState<string | null>(null);
  const [mergingTarget, setMergingTarget] = useState('');
  const [deletingTag, setDeletingTag] = useState<string | null>(null);
  const [noteTagQuery, setNoteTagQuery] = useState('');
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Active drag plus the row the pointer is over; `mode` is the drop slot on that row.
  const [drag, setDrag] = useState<{ kind: 'note' | 'folder'; ids: string[] } | null>(null);
  const [drop, setDrop] = useState<{ key: string; mode: 'before' | 'after' | 'inside' } | null>(null);
  const [bulkTagOpen, setBulkTagOpen] = useState(false);
  const [bulkTag, setBulkTag] = useState('');
  const [versionList, setVersionList] = useState<Version[] | null>(null);
  const [versionNoteId, setVersionNoteId] = useState('');
  const [chosenVersion, setChosenVersion] = useState<Version | null>(null);
  const [confirmAction, setConfirmAction] = useState<'trash' | 'bulk-trash' | 'purge' | 'purge-all' | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; release?: () => void } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const pdfGeneration = useRef(0);
  const [transfer, setTransfer] = useState('');
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null);
  const [dark, setDark] = useState(() => localStorage.getItem('easynote-theme') === 'dark');
  const [wideDocument, setWideDocument] = useState(() => localStorage.getItem('easynote-document-width') === 'wide');
  const [popoutWindow, setPopoutWindow] = useState<Window | null>(null);
  const [popoutNoteId, setPopoutNoteId] = useState<string | null>(null);
  const [popoutNoteFallback, setPopoutNoteFallback] = useState<Note | null>(null);
  const [popoutMaximized, setPopoutMaximized] = useState(false);
  const popoutPrevBounds = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const popoutWindowRef = useRef<Window | null>(null);
  const popoutOpenGeneration = useRef(0);
  const lastNoteSelection = useRef<{ id: string; promise: Promise<Note | null> } | null>(null);
  popoutWindowRef.current = popoutWindow;
  const editor = useRef<EditorHandle>(null);
  const editorCursor = useRef(0);
  const pendingEditorOffset = useRef<{ noteId: string; offset: number } | null>(null);
  const pendingInsertion = useRef<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [searchFocusRequested, setSearchFocusRequested] = useState(false);
  useLayoutEffect(() => {
    if (!searchFocusRequested || mobileNote) return;
    searchInput.current?.focus();
    searchInput.current?.select();
    setSearchFocusRequested(false);
  }, [searchFocusRequested, mobileNote]);
  const commandList = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const importFolderInput = useRef<HTMLInputElement>(null);
  const dialogFeedbackTargets = useRef<HTMLElement[]>([]);
  const [dialogFeedbackTarget, setDialogFeedbackTarget] = useState<HTMLElement | null>(null);
  const registerDialogFeedback = useCallback((target: HTMLElement, mounted: boolean) => {
    const remaining = dialogFeedbackTargets.current.filter((item) => item !== target);
    dialogFeedbackTargets.current = mounted ? [...remaining, target] : remaining;
    setDialogFeedbackTarget(dialogFeedbackTargets.current.at(-1) ?? null);
  }, []);
  const note = book.note;
  const outline = useMemo(() => headings(note?.content ?? ''), [note?.content]);
  useEffect(() => setVisibleEntryLimit(50), [book.folder, book.query, book.tag, book.view]);
  const updateNoteListWidth = (value: number) => {
    const next = Math.min(440, Math.max(220, Math.round(value)));
    noteListWidthRef.current = next;
    setNoteListWidth(next);
  };
  const beginNoteListResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    resizeStart.current = { pointerId: event.pointerId, x: event.clientX, width: noteListWidthRef.current };
    event.currentTarget.setPointerCapture(event.pointerId);
    setResizingList(true);
  };
  const moveNoteListResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = resizeStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    updateNoteListWidth(start.width + event.clientX - start.x);
  };
  const finishNoteListResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeStart.current?.pointerId !== event.pointerId) return;
    resizeStart.current = null;
    setResizingList(false);
    localStorage.setItem('easynote-note-list-width', String(noteListWidthRef.current));
  };
  const resizeNoteListWithKeyboard = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const widths: Record<string, number> = {
      ArrowLeft: noteListWidthRef.current - 12,
      ArrowRight: noteListWidthRef.current + 12,
      Home: 220,
      End: 440,
    };
    if (!(event.key in widths)) return;
    event.preventDefault();
    updateNoteListWidth(widths[event.key]);
    localStorage.setItem('easynote-note-list-width', String(Math.min(440, Math.max(220, widths[event.key]))));
  };
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    localStorage.setItem('easynote-theme', dark ? 'dark' : 'light');
    if (popoutWindow && !popoutWindow.closed) {
      popoutWindow.document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    }
  }, [dark, popoutWindow]);
  useEffect(() => {
    const onUnload = () => {
      if (popoutWindowRef.current && !popoutWindowRef.current.closed) {
        try { popoutWindowRef.current.close(); } catch {}
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
    };
  }, []);
  useLayoutEffect(() => {
    if (note?.id === popoutNoteId) setPopoutNoteFallback(note);
  }, [note, popoutNoteId]);
  useEffect(() => {
    const pending = pendingEditorOffset.current;
    editorCursor.current = pending && pending.noteId === note?.id
      ? pending.offset
      : 0;
  }, [note?.id]);
  useEffect(() => {
    const pending = pendingEditorOffset.current;
    if (!pending || layout === 'read' || pending.noteId !== note?.id) return;
    const offset = pending.offset;
    pendingEditorOffset.current = null;
    const frame = requestAnimationFrame(() => editor.current?.goTo(offset));
    return () => cancelAnimationFrame(frame);
  }, [layout, note?.id]);
  useLayoutEffect(() => {
    const anchor = viewportAnchor.current;
    viewportAnchor.current = null;
    if (anchor) correctViewport(anchor);
    // The correction is tied to one switch, not to every note or content change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout]);
  useEffect(() => () => { viewportCorrection.current++; }, [note?.id]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), SUCCESS_FEEDBACK_DURATION_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  const showNotice = (text: string) => setNotice({ id: Date.now(), text });
  const openLightbox = (src: string, release?: () => void) => setLightbox((previous) => {
    if (previous?.release) previous.release();
    return { src, release };
  });
  const closeLightbox = () => setLightbox((previous) => {
    previous?.release?.();
    return null;
  });
  const lightboxLease = useRef<{ release?: () => void } | null>(null);
  lightboxLease.current = lightbox;
  useEffect(() => () => { lightboxLease.current?.release?.(); }, []);
  useEffect(() => {
    if (!pdfExport || !printNote) return;
    const generation = ++pdfGeneration.current;
    const timer = window.setTimeout(() => {
      setPrinting(true);
      setPdfProgress(t('正在生成分页预览'));
      setPdfPreviewError('');
      setPdfPreviewFile(null);
      setPdfPreviewPages([]);
      void (async () => {
        await waitForPrintReady();
        const source = document.querySelector<HTMLElement>('.print-document[data-printing="true"]');
        if (!source) throw new Error(t('PDF 内容尚未准备完成。'));
        const file = await createPdfFile(source, printNote.title, printNote.title, pdfOptions);
        if (pdfGeneration.current !== generation) return;
        setPdfProgress(t('正在渲染分页预览'));
        const pages = await renderPdfPreviewPages(file);
        if (pdfGeneration.current !== generation) return;
        setPdfPreviewFile(file);
        setPdfPreviewPages(pages);
      })().catch((error: unknown) => {
        if (pdfGeneration.current === generation) {
          setPdfPreviewError(String(error).replace(/^Error:\s*/, ''));
        }
      }).finally(() => {
        if (pdfGeneration.current === generation) {
          setPdfProgress('');
          setPrinting(false);
        }
      });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [pdfExport, printNote, pdfOptions]);
  const showShortcutHelp = () => {
    setCommandPalette(false);
    setShortcutHelp(true);
  };
  // Reading has no caret, so its anchor comes from the nearest rendered block that carries a source line.
  const captureReadingAnchor = (): EditorViewportAnchor | null => {
    const scroller = document.querySelector<HTMLElement>('.document-scroll');
    if (!scroller || !note) return null;
    const top = scroller.getBoundingClientRect().top;
    const blocks = [...scroller.querySelectorAll<HTMLElement>('.markdown [data-source-line]')];
    let target: HTMLElement | null = null;
    for (const block of blocks) {
      if (block.getBoundingClientRect().top <= top + 4) target = block;
      else break;
    }
    target ??= blocks[0] ?? null;
    if (!target) return null;
    const line = Number(target.dataset.sourceLine);
    if (!Number.isInteger(line)) return null;
    return { offset: sourceLineOffset(note.content, line), top: target.getBoundingClientRect().top - top };
  };
  const correctViewport = (anchor: EditorViewportAnchor) => {
    // The rendered layout has a different height than the source layout, so restore the same source block
    // instead of an absolute scroll offset. The correction really stops on user input, note switch or unmount.
    const scroller = document.querySelector<HTMLElement>('.document-scroll');
    if (!scroller) return;
    const generation = ++viewportCorrection.current;
    const timers: number[] = [];
    const frames: number[] = [];
    const detach = () => {
      scroller.removeEventListener('wheel', cancel);
      scroller.removeEventListener('touchstart', cancel);
      scroller.removeEventListener('keydown', cancel);
      for (const timer of timers) window.clearTimeout(timer);
      for (const frame of frames) window.cancelAnimationFrame(frame);
    };
    const cancel = () => {
      if (viewportCorrection.current !== generation) return;
      viewportCorrection.current++;
      detach();
    };
    scroller.addEventListener('wheel', cancel, { passive: true });
    scroller.addEventListener('touchstart', cancel, { passive: true });
    scroller.addEventListener('keydown', cancel);
    timers.push(window.setTimeout(cancel, 600));
    const apply = () => {
      if (viewportCorrection.current !== generation) return;
      if (layout === 'read') {
        const line = (note?.content ?? '').slice(0, anchor.offset).split('\n').length - 1;
        const blocks = [...scroller.querySelectorAll<HTMLElement>('.markdown [data-source-line]')];
        let target: HTMLElement | null = null;
        for (const block of blocks) {
          const value = Number(block.dataset.sourceLine);
          if (Number.isInteger(value) && value <= line) target = block;
        }
        if (!target) return;
        scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
        return;
      }
      editor.current?.restoreViewport(anchor);
    };
    frames.push(window.requestAnimationFrame(apply));
    timers.push(window.setTimeout(apply, 120));
  };
  // A failed render is remembered per note: it only makes that note fall back, never another one. The account
  // mode keeps its own value, so opening a healthy note comes back to live.
  const failed = !!note && failedNotes.has(note.id);
  const activeLayout: DisplayMode = failed && layout !== 'read' ? 'source' : layout;
  const effectiveEditingMode = (noteId: string | undefined): Exclude<DisplayMode, 'read'> =>
    noteId && failedNotes.has(noteId) ? 'source' : lastEditingMode.current;
  const switchMode = (next: DisplayMode, options: { persist?: boolean } = {}) => {
    if (!note || note.deletedAt) return;
    const anchor = (layout === 'read' ? captureReadingAnchor() : editor.current?.captureViewport()) ?? null;
    // Only an explicit source/live choice changes the editing preference. Leaving an editing mode for reading
    // must keep the user's own choice: `activeLayout` may be a fault fallback, which is never a preference.
    if (next !== 'read') lastEditingMode.current = next;
    if (options.persist) writeDisplayMode(accountId, next);
    viewportAnchor.current = anchor;
    setLayout(next);
    // Entering an editing mode hands the keyboard to the editor (with the existing selection); reading has no
    // input target, so the reading button keeps the focus there.
    if (next === 'read') requestAnimationFrame(() => readButton.current?.focus());
    else requestAnimationFrame(() => editor.current?.focus());
  };
  const ensureEditingMode = () => {
    if (layout !== 'read') return;
    // A programmatic entry restores the user's own editing mode. The open note's fault is applied by
    // `activeLayout` alone, so a failed note being read cannot push its source fallback onto whatever note the
    // action is about to open.
    setLayout(lastEditingMode.current);
  };
  const chooseMode = (next: DisplayMode) => {
    // An explicit live request clears the per-note failure and retries; a still broken note simply falls back
    // again, so the mode switch can never silently bypass the degradation.
    if (next === 'live' && note) {
      setFailedNotes((previous) => {
        if (!previous.has(note.id)) return previous;
        const next = new Set(previous);
        next.delete(note.id);
        return next;
      });
    }
    switchMode(next, { persist: true });
  };
  const editAt = (offset: number) => {
    editorCursor.current = offset;
    if (layout !== 'read') {
      editor.current?.goTo(offset);
      return;
    }
    if (note) pendingEditorOffset.current = { noteId: note.id, offset };
    ensureEditingMode();
    requestAnimationFrame(() => editor.current?.focus());
  };
  const showReading = () => switchMode('read', { persist: true });
  const toggleLayout = () => {
    if (!note || note.deletedAt) return;
    if (layout !== 'read') {
      editorCursor.current = editor.current?.cursor() ?? editorCursor.current;
      showReading();
      return;
    }
    // The shortcut restores the user's own editing mode. A fault fallback only decides the effective mode of
    // the current note, so it must never be promoted into the account preference.
    switchMode(lastEditingMode.current, { persist: true });
  };
  const handleRenderFallback = (reason: 'error' | 'size' | 'budget') => {
    if (!note) return;
    setFailedNotes((previous) => previous.has(note.id) ? previous : new Set(previous).add(note.id));
    showNotice(reason === 'size' ? t('live_preview_large_document') : reason === 'budget' ? t('live_preview_budget_exceeded') : t('live_preview_unavailable'));
  };
  const toggleDocumentWidth = () => setWideDocument((current) => {
    const next = !current;
    localStorage.setItem('easynote-document-width', next ? 'wide' : 'readable');
    return next;
  });
  const run = async (action: () => Promise<unknown>) => {
    try { await action(); } catch (e) { book.setError(String(e)); }
  };
  const createNote = () => run(async () => {
    await book.create({ folderId: book.folder });
    setMobileNavigation(false);
    setMobileNoteActions(false);
    setMobileNote(true);
    ensureEditingMode();
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.note-title')?.focus());
  });
  // Uploads one file and returns the markdown that references it; shared and picked files share this rule.
  const storeFile = async (file: File) => {
    const label = file.name.replace(/[\[\]\\\r\n]/g, '');
    const stored = file.type.startsWith('image/')
      ? await uploadImage(file, session.config.maxImageBytes, session.config.maxImagePixels)
      : await uploadAttachment(file, session.config.maxAttachmentBytes);
    return file.type.startsWith('image/') ? `![${label}](${stored.url})` : `[${label}](${stored.url})`;
  };
  const insertFiles = async (files: File[], insertion?: string) => {
    if (!note || uploading) return;
    if (!book.online || session.offline) { book.setError(t('附件需要联网上传。')); return; }
    const marker = insertion ?? pendingInsertion.current ?? editor.current?.markInsertion();
    pendingInsertion.current = null;
    setUploading(true);
    try {
      const added = noteAttachmentIds(note.content).length + files.filter((file) => !file.type.startsWith('image/')).length;
      if (added > MAX_NOTE_ATTACHMENTS) throw new Error(t('单篇笔记最多 {0} 个附件。', MAX_NOTE_ATTACHMENTS));
      for (const file of files) {
        const markdown = await storeFile(file);
        if (!marker || !editor.current?.insertAt(marker, markdown)) book.append(note, markdown);
      }
      const onlyImages = files.every((file) => file.type.startsWith('image/'));
      showNotice(onlyImages ? t('图片已插入') : files.length === 1 ? t('附件已插入') : t('已插入 {0} 个文件', files.length));
    } catch (e) { book.setError(String(e)); }
    finally {
      if (marker) editor.current?.releaseInsertion(marker);
      setUploading(false);
      if (imageInput.current) imageInput.current.value = '';
      if (attachmentInput.current) attachmentInput.current.value = '';
    }
  };
  // A system share waits in the service worker's local slot until one app start imports it; the note is
  // created as a normal draft, so the user's own autosave saves it like any other edit.
  // idle → running while the slot is read, done once this start has claimed it; connectivity changes can
  // re-run the effect, and a second concurrent read must never claim or notify twice.
  const shareImport = useRef<'idle' | 'running' | 'done'>('idle');
  useEffect(() => {
    if (shareImport.current !== 'idle' || book.loading) return;
    shareImport.current = 'running';
    void (async () => {
      // Peeking only decides whether this launch may import at all: files need the network, so they wait
      // for the next online start instead of being dropped. Claiming below is what hands the share over.
      const pending = await readPendingShare();
      // Only the device or the cached session being offline postpones a share with files. The library's own
      // online flag flips after any failed request, and a retried upload is a better answer than a deferral.
      if (pending.status === 'ready' && pending.files.length && (session.offline || !navigator.onLine)) {
        shareImport.current = 'idle';
        showNotice(t('share_target_offline_pending'));
        return;
      }
      // One readwrite transaction, so a second tab or window can never import the same share twice.
      const claimed = await claimPendingShare();
      shareImport.current = 'done';
      if (claimed.status === 'empty') return;
      if (claimed.status !== 'ready') {
        if (claimed.status === 'expired') showNotice(t('share_target_expired'));
        return;
      }
      const shared = composeNote(claimed);
      // The claimed share exists only in this closure, so anything EasyNote could not store goes back to the
      // slot for the next start. Files upload before the note exists, so a failed import leaves no empty note.
      const restore = (content: SharedContent) => savePendingShare(pendingRecord(content, claimed.expiresAt));
      const markdown: string[] = [];
      const failed: SharedFile[] = [];
      let skipped = claimed.skipped;
      let attachments = 0;
      if (claimed.files.length) setUploading(true);
      try {
        for (const entry of claimed.files) {
          const file = new File([entry.blob], entry.name, { type: entry.type, lastModified: entry.lastModified });
          const isImage = file.type.startsWith('image/');
          // A file EasyNote can never store would otherwise be retried on every start until the slot expires,
          // and it must not use up one of this note's attachment slots either.
          if (file.size > (isImage ? session.config.maxImageBytes : session.config.maxAttachmentBytes)) { skipped++; continue; }
          if (!isImage) {
            attachments += 1;
            if (attachments > MAX_NOTE_ATTACHMENTS) { skipped++; continue; }
          }
          try { markdown.push(await storeFile(file)); } catch { failed.push(entry); }
        }
      } finally { setUploading(false); }
      // Only the files wait for another try; this share's text is imported right here.
      if (failed.length) await restore({ title: '', text: '', url: '', files: failed, skipped: 0 });
      const content = [shared.content, ...markdown].filter(Boolean).join('\n\n');
      if (shared.title || content) {
        try {
          await book.create({ folderId: book.folder, title: shared.title, content });
        } catch (error) {
          await restore({ title: claimed.title, text: claimed.text, url: claimed.url, files: claimed.files, skipped });
          throw error;
        }
        setMobileNoteActions(false);
        setMobileNote(true);
        ensureEditingMode();
      }
      showNotice([
        shared.title || content ? t('share_target_received') : '',
        skipped ? t('share_target_files_skipped', skipped) : '',
        failed.length ? t('share_target_files_failed', failed.length) : '',
      ].filter(Boolean).join(' '));
    })().catch((error: unknown) => {
      shareImport.current = 'done';
      book.setError(String(error));
    });
    // Only library readiness and connectivity decide when a staged share may be imported.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.loading, book.online, session.offline]);
  const chooseView = (view: string, tag = '') => {
    book.setView(view);
    book.setTag(tag);
    book.setFolder(null);
    setMobileNavigation(false);
    setMobileNote(false);
    setSelectionMode(false);
    setSelected(new Set());
  };
  const folderChildren = (parentId: string | null) =>
    book.folders.filter((item) => item.parentId === parentId)
      // Server order is the manual position; untouched libraries all share position 0.
      .sort(compareFolders);
  const chooseFolder = (id: string | null) => {
    book.setFolder(id);
    book.setView('all');
    book.setTag('');
    book.setQuery('');
    setMobileNavigation(false);
    setMobileNote(false);
    setSelectionMode(false);
    setSelected(new Set());
  };
  const toggleMobileSearch = () => {
    if (mobileSearch || book.query) {
      book.setQuery('');
      setMobileSearch(false);
      searchInput.current?.blur();
      return;
    }
    setMobileSearch(true);
    requestAnimationFrame(() => searchInput.current?.focus());
  };
  const openGlobalSearch = () => {
    setMobileNote(false);
    setMobileSearch(true);
    setSearchFocusRequested(true);
  };
  const toggleNavigation = () => {
    if (window.matchMedia('(max-width: 900px)').matches) setMobileNavigation(true);
    else setSidebar((value) => !value);
  };
  const setNoteFields = (patch: Partial<NoteInput>) => book.edit(patch);
  const syncNow = async (createVersion = true) => {
    if (syncing) return;
    const hadPending = book.pending.length > 0;
    const checkpointId = createVersion ? note?.id : undefined;
    setSyncing(true);
    try {
      if (await book.retry(checkpointId)) {
        showNotice(checkpointId ? t('已保存并记录历史版本') :
          hadPending ? t('草稿已保存并同步') : t('已同步，内容为最新'));
      }
    } finally {
      setSyncing(false);
    }
  };
  const openNote = async (id: string) => {
    const selection = book.select(id);
    lastNoteSelection.current = { id, promise: selection };
    const selected = await selection;
    setMobileNavigation(false);
    setMobileNoteActions(false);
    setMobileNote(true);
    setVersionList(null);
    setCommandPalette(false);
    setLinkPicker(false);
    return selected;
  };
  const openPopoutReader = async (noteId: string) => {
    const generation = ++popoutOpenGeneration.current;
    let targetNote: Note | null = (note?.id === noteId ? note : null);
    const existingWindow = popoutWindow && !popoutWindow.closed ? popoutWindow : null;
    let newWin = existingWindow;

    const width = Math.min(680, window.screen?.availWidth ? window.screen.availWidth - 40 : 680);
    const height = Math.min(760, window.screen?.availHeight ? window.screen.availHeight - 60 : 760);

    if (!newWin) {
      const left = Math.max(0, Math.round((window.screen.width - width) / 2));
      const top = Math.max(0, Math.round((window.screen.height - height) / 2));
      newWin = window.open(
        '',
        `easynote-popout-reader-${generation}`,
        `popup=yes,width=${width},height=${height},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no`
      );
    }

    if (!newWin) {
      book.setError(t('无法打开独立窗口，请检查浏览器的弹窗拦截设置。'));
      return;
    }

    if (!targetNote && lastNoteSelection.current?.id === noteId) {
      targetNote = await lastNoteSelection.current.promise;
    }
    if (!targetNote) {
      const draft = book.pending.find((item) => item.id === noteId);
      if (draft) {
        targetNote = draft;
      } else if (book.offlineLibrary) {
        targetNote = await loadMirroredNote(session.user!.id, noteId);
      }
      if (!targetNote && !session.offline) {
        try {
          const res = await api.note(noteId);
          targetNote = res.note;
        } catch {
          // fallback
        }
      }
    }

    if (!targetNote) targetNote = await openNote(noteId);
    if (!targetNote || generation !== popoutOpenGeneration.current) {
      if (!existingWindow) {
        try { newWin.close(); } catch {}
      }
      return;
    }

    if (existingWindow) {
      if (popoutNoteId !== targetNote.id) {
        newWin.document.querySelector<HTMLElement>('.popout-reader-content')?.scrollTo(0, 0);
      }
      setPopoutNoteId(targetNote.id);
      setPopoutNoteFallback(targetNote);
      newWin.document.title = `${targetNote.title || t('untitled_note')} - EasyNote`;
      newWin.focus();
      return;
    }

    syncPopoutStyles(newWin.document, targetNote.title || t('untitled_note'), dark);

    const winInstance = newWin;
    const handleResize = () => {
      if (winInstance.closed) return;
      const currentW = winInstance.outerWidth || winInstance.innerWidth;
      const currentH = winInstance.outerHeight || winInstance.innerHeight;
      const isNearlyFull =
        Math.abs(currentW - winInstance.screen.availWidth) < 30 &&
        Math.abs(currentH - winInstance.screen.availHeight) < 30;
      setPopoutMaximized(isNearlyFull);
    };
    const handleClose = () => {
      winInstance.removeEventListener('resize', handleResize);
      winInstance.removeEventListener('pagehide', handleClose);
      winInstance.removeEventListener('beforeunload', handleClose);
      if (popoutWindowRef.current !== winInstance) return;
      popoutWindowRef.current = null;
      setPopoutWindow(null);
      setPopoutNoteId(null);
      setPopoutMaximized(false);
      popoutPrevBounds.current = null;
    };
    winInstance.addEventListener('pagehide', handleClose);
    winInstance.addEventListener('beforeunload', handleClose);
    winInstance.addEventListener('resize', handleResize);

    setPopoutMaximized(false);
    popoutPrevBounds.current = null;
    setPopoutNoteId(targetNote.id);
    setPopoutNoteFallback(targetNote);
    popoutWindowRef.current = winInstance;
    setPopoutWindow(winInstance);
    winInstance.focus();
  };

  const activePopoutNote = popoutNoteId
    ? (note?.id === popoutNoteId ? note : book.pending.find((item) => item.id === popoutNoteId) ?? popoutNoteFallback)
    : null;

  const togglePopoutMaximize = () => {
    const win = popoutWindow;
    if (!win || win.closed) return;

    try {
      if (popoutMaximized) {
        const prev = popoutPrevBounds.current;
        if (prev) {
          win.moveTo(prev.x, prev.y);
          win.resizeTo(prev.width, prev.height);
        } else {
          const width = Math.min(680, win.screen.availWidth - 40);
          const height = Math.min(760, win.screen.availHeight - 60);
          const left = Math.max(0, Math.round((win.screen.availWidth - width) / 2));
          const top = Math.max(0, Math.round((win.screen.availHeight - height) / 2));
          win.moveTo(left, top);
          win.resizeTo(width, height);
        }
        setPopoutMaximized(false);
      } else {
        popoutPrevBounds.current = {
          x: typeof win.screenX === 'number' ? win.screenX : 0,
          y: typeof win.screenY === 'number' ? win.screenY : 0,
          width: win.outerWidth || win.innerWidth || 680,
          height: win.outerHeight || win.innerHeight || 760,
        };
        const availLeft = (win.screen as any)?.availLeft ?? 0;
        const availTop = (win.screen as any)?.availTop ?? 0;
        const availWidth = win.screen.availWidth;
        const availHeight = win.screen.availHeight;
        win.moveTo(availLeft, availTop);
        win.resizeTo(availWidth, availHeight);
        setPopoutMaximized(true);
      }
    } catch (err) {
      console.warn('Failed to toggle popout maximize', err);
    }
  };

  const handlePopoutTask = (sourceLine: number, checked: boolean) => {
    if (!activePopoutNote || activePopoutNote.deletedAt || transfer) return;
    const newContent = toggleMarkdownTask(activePopoutNote.content, sourceLine, checked);
    if (note?.id === activePopoutNote.id) {
      setNoteFields({ content: newContent });
    } else {
      const updated = { ...activePopoutNote, content: newContent };
      setPopoutNoteFallback(updated);
      book.edit({ content: newContent }, activePopoutNote);
    }
  };
  const loadTasks = async (append = false) => {
    setTasksLoading(true);
    try {
      const page = await book.tasks(append ? tasksCursor : null);
      setTasks((previous) => {
        if (!append) return page.tasks;
        const keys = new Set(previous.map((task) => `${task.noteId}:${task.offset}`));
        return [...previous, ...page.tasks.filter((task) => !keys.has(`${task.noteId}:${task.offset}`))];
      });
      setTasksCursor(page.nextCursor);
    }
    catch (error) { book.setError(String(error)); }
    finally { setTasksLoading(false); }
  };
  const openTaskCenter = async () => {
    setTaskCenter(true);
    setTasks([]);
    setTasksCursor(null);
    await loadTasks();
  };
  const openTask = async (task: NoteTask) => {
    if (note?.id === task.noteId && layout !== 'read') {
      setTaskCenter(false);
      setMobileNote(true);
      requestAnimationFrame(() => requestAnimationFrame(() => editor.current?.goTo(task.offset)));
      return;
    }
    pendingEditorOffset.current = { noteId: task.noteId, offset: task.offset };
    ensureEditingMode();
    setTaskCenter(false);
    await openNote(task.noteId);
  };
  const openManagedShare = async (share: ManagedNoteShare) => {
    setShareManagement(false);
    chooseView(share.archived ? 'archive' : 'all');
    await openNote(share.noteId);
  };
  const openHistory = () => {
    if (!note || note.revision === 0) return;
    void run(async () => {
      const result = await api.versions(note.id);
      setVersionNoteId(note.id);
      setVersionList(result.versions);
      setChosenVersion(null);
    });
  };
  const restoreVersion = async () => {
    if (!note || !chosenVersion || syncing) return;
    const targetId = note.id;
    const version = chosenVersion;
    setSyncing(true);
    try {
      if (!await book.retry(targetId)) return;
      book.edit({
        title: version.title,
        content: version.content,
        tags: version.tags,
        archived: version.archived,
      });
      if (!await book.retry()) return;
      setVersionList(null);
      setChosenVersion(null);
      ensureEditingMode();
      showNotice(t('已恢复版本，恢复前内容已保留'));
    } finally {
      setSyncing(false);
    }
  };
  const exportCurrentNote = () => {
    if (!note || printing) return;
    setPdfName(note.title);
    setPdfOptions(defaultPdfOptions);
    setPdfPreviewFile(null);
    setPdfPreviewPages([]);
    setPdfPreviewError('');
    setPrintNote({ ...note, tags: [...note.tags] });
    setPdfProgress(t('正在准备分页预览'));
    setPdfExport(true);
  };
  const closePdfExport = () => {
    if (printing) return;
    pdfGeneration.current += 1;
    setPdfExport(false);
    setPrintNote(null);
    setPdfPreviewFile(null);
    setPdfPreviewPages([]);
    setPdfPreviewError('');
    setPdfProgress('');
  };
  const confirmPdfExport = async () => {
    if (!pdfPreviewFile || printing) return;
    const file = new File([pdfPreviewFile], pdfFilename(pdfName.replace(/\.pdf$/i, '')), {
      type: pdfPreviewFile.type,
      lastModified: pdfPreviewFile.lastModified,
    });
    if (isMobilePdfTarget() && canSharePdf(file)) {
      try {
        await navigator.share({ files: [file], title: file.name });
        closePdfExport();
        showNotice(t('PDF 已交给系统保存'));
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
      }
    }
    downloadPdfFile(file);
    closePdfExport();
    showNotice(t('PDF 已下载'));
  };
  const beginLinkInsertion = () => {
    pendingInsertion.current = editor.current?.markInsertion() ?? null;
    setLinkQuery('');
    setLinkPicker(true);
  };
  const insertNoteLink = (target: NoteSummary) => {
    const marker = pendingInsertion.current;
    if (marker && editor.current?.insertAt(marker, noteLink(target.id, target.title))) {
      editor.current.releaseInsertion(marker);
    } else if (note) {
      book.append(note, noteLink(target.id, target.title));
    }
    pendingInsertion.current = null;
    setLinkPicker(false);
  };
  const downloadPrivateFile = async (id: string, href: string) => {
    let url = href;
    if (!book.online || session.offline) {
      const cached = await book.cachedFile(id);
      if (!cached) throw new Error(t('这个附件尚未保存到本机。'));
      url = cached;
    }
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = '';
    anchor.click();
    if (url.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  useEffect(() => {
    if (!commandPalette) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void book.searchAll(commandQuery).then((results) => { if (!cancelled) setCommandNotes(results); })
        .catch((error: unknown) => { if (!cancelled) book.setError(String(error)); });
    }, 80);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [commandPalette, commandQuery]);
  useEffect(() => {
    if (!linkPicker) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void book.searchAll(linkQuery).then((results) => {
        if (!cancelled) setLinkNotes(results.filter((item) => item.id !== note?.id));
      }).catch((error: unknown) => { if (!cancelled) book.setError(String(error)); });
    }, 80);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [linkPicker, linkQuery, note?.id]);
  useEffect(() => {
    if (!inspector || !note) { setBacklinks([]); return; }
    let cancelled = false;
    void book.backlinks(note.id).then((results) => { if (!cancelled) setBacklinks(results); })
      .catch((error: unknown) => { if (!cancelled) book.setError(String(error)); });
    return () => { cancelled = true; };
  }, [inspector, note?.id, note?.revision, book.offlineLibrary]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drag) { endDrag(); return; }
      if (event.defaultPrevented || event.isComposing || event.altKey || event.repeat) return;
      const modifier = event.metaKey || event.ctrlKey;
      if (!modifier || document.querySelector('dialog[open]')) return;
      const key = event.key.toLocaleLowerCase();
      if (event.shiftKey) {
        if (key === 'f') openGlobalSearch();
        else if (key === 'k' && note && !note.deletedAt && !transfer) {
          ensureEditingMode();
          requestAnimationFrame(beginLinkInsertion);
        } else if (key === 'l') setDark((value) => !value);
        else return;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (key === 'o') {
        event.preventDefault();
        setCommandPalette(true);
        setCommandQuery('');
      } else if (key === 'k') {
        event.preventDefault();
        openGlobalSearch();
      } else if (key === 'enter' && !transfer && !book.loading) {
        event.preventDefault();
        void createNote();
      } else if (key === ',') {
        event.preventDefault();
        setSettings(true);
      } else if (key === '\\') {
        event.preventDefault();
        toggleNavigation();
      } else if (key === '.' && note) {
        event.preventDefault();
        setInspector((value) => !value);
      } else if (key === 's') {
        event.preventDefault();
        if (note || book.pending.length) void syncNow();
      } else if (key === 'p' && note) {
        event.preventDefault();
        exportCurrentNote();
      } else if (key === 'e' && note && !note.deletedAt) {
        event.preventDefault();
        toggleLayout();
      } else if (key === '/') {
        event.preventDefault();
        showShortcutHelp();
      } else return;
      event.stopPropagation();
    };
    // App shortcuts take priority over editor bindings that insert or delete text.
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  });
  const toggleSelected = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const allVisibleSelected = book.notes.length > 0 &&
    selected.size === book.notes.length &&
    book.notes.every((item) => selected.has(item.id));
  const toggleSelectAll = () => {
    setSelected(allVisibleSelected ? new Set() : new Set(book.notes.map((item) => item.id)));
  };
  const exitSelectionMode = () => {
    setSelected(new Set());
    setSelectionMode(false);
    setBulkTag('');
    setBulkTagOpen(false);
  };
  const finishBulk = (message: string) => {
    exitSelectionMode();
    showNotice(message);
  };
  const applyBulkArchive = () => void run(async () => {
    const ids = [...selected];
    const archived = book.view !== 'archive';
    const count = await book.bulkUpdate(ids, () => ({ archived, deletedAt: null }));
    finishBulk(archived ? t('已归档 {0} 篇笔记', count) : t('已取消归档 {0} 篇笔记', count));
  });
  const applyBulkTag = () => void run(async () => {
    const value = bulkTag.trim();
    if (!value || value.length > 40) throw new Error(t('标签必须为 1-40 个字符。'));
    const count = await book.bulkUpdate([...selected], (item) => ({ tags: [...new Set([...item.tags, value])] }));
    finishBulk(t('已为 {0} 篇笔记添加标签', count));
  });
  const moveToTrash = (ids: string[]) => {
    const deletedAt = Date.now();
    return book.bulkUpdate(ids, () => ({ deletedAt, archived: false }));
  };
  const moveCurrentToTrash = async () => {
    if (!note) throw new Error(t('当前笔记不可用，请刷新后重试。'));
    const index = book.notes.findIndex((item) => item.id === note.id);
    const next = index >= 0 ? book.notes[index + 1] : undefined;
    await moveToTrash([note.id]);
    if (next) {
      await openNote(next.id);
    } else {
      book.clearSelection();
      book.setQuery('');
      setMobileSearch(false);
      chooseView('all');
    }
    showNotice(t('已移入回收站'));
  };
  const applyBulkTrash = async () => {
    const count = await moveToTrash([...selected]);
    finishBulk(t('已将 {0} 篇笔记移入回收站', count));
  };
  const submitFolderDialog = () => void run(async () => {
    if (!folderDialog) return;
    if (folderDialog.mode === 'delete') {
      if (folderDialog.folder) {
        await book.deleteFolder(folderDialog.folder.id);
        showNotice(t('已删除目录'));
      }
    } else {
      const name = (folderDialog.name ?? '').trim();
      if (!name || name.length > 64) throw new Error(t('目录名必须为 1-64 个字符。'));
      const parentId = folderDialog.mode === 'create' ? folderDialog.parentId ?? null : folderDialog.folder?.parentId ?? null;
      if (book.folders.some((folder) => folder.parentId === parentId && folder.name === name && folder.id !== folderDialog.folder?.id)) {
        throw new Error(t('同一层已存在同名目录。'));
      }
      if (folderDialog.mode === 'create') {
        await book.createFolder(name, folderDialog.parentId ?? null);
        showNotice(t('已创建目录'));
      } else if (folderDialog.folder) {
        await book.renameFolder(folderDialog.folder.id, name);
        showNotice(t('已重命名目录'));
      }
    }
    closeFolderDialog();
  });
  const openNoteMenu = (noteId: string, trashed: boolean, x: number, y: number) =>
    setNoteContextMenu({ noteId, trashed, x, y });
  const closeNoteMenu = () => setNoteContextMenu((current) => {
    if (current) requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>(`[data-note-id="${current.noteId}"]`)?.focus();
    });
    return null;
  });
  const restoreFolderMenuFocus = () => requestAnimationFrame(() => {
    const trigger = folderMenuTrigger.current;
    (trigger?.isConnected ? trigger : document.querySelector<HTMLButtonElement>('.list-create-action'))?.focus();
  });
  const closeFolderDialog = () => { setFolderDialog(null); restoreFolderMenuFocus(); };
  const openFolderMenu = (folder: Folder | null, x: number, y: number, trigger?: HTMLButtonElement) => {
    folderMenuTrigger.current = trigger ?? document.querySelector<HTMLButtonElement>(
      folder ? `[data-folder-id="${folder.id}"] .folder-open` : '.list-create-action',
    );
    setNoteContextMenu(null);
    setFolderContextMenu({ folder, x, y });
  };
  const closeFolderMenu = () => { setFolderContextMenu(null); restoreFolderMenuFocus(); };
  const contextCopy = (noteId: string) => void run(async () => {
    const copied = await book.copyNote(noteId);
    showNotice(t('已复制笔记'));
    await openNote(copied.id);
  });
  const contextEdit = (noteId: string) => void run(async () => {
    await openNote(noteId);
    ensureEditingMode();
    // Focusing keeps the selection the editor already had; jumping to 0 would drop it.
    requestAnimationFrame(() => editor.current?.focus());
  });
  const contextDownload = (noteId: string) => void run(async () => {
    await exportNote(noteId, session.user?.id ?? '', (text) => showNotice(text));
    showNotice(t('笔记已下载'));
  });
  const contextTrash = (noteId: string, trashed: boolean) => {
    const ids = [noteId];
    if (trashed) void run(() => book.bulkUpdate(ids, () => ({ deletedAt: null })).then(() => showNotice(t('已恢复笔记'))));
    else void run(async () => { await moveToTrash(ids); showNotice(t('已移入回收站')); });
  };
  useEffect(() => {
    if (!noteContextMenu) return;
    const menu = document.querySelector<HTMLElement>('.note-context-menu');
    if (menu) {
      menu.style.left = `${Math.max(8, Math.min(noteContextMenu.x, innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(noteContextMenu.y, innerHeight - menu.offsetHeight - 8))}px`;
      menu.querySelector<HTMLButtonElement>('button')?.focus();
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest('.note-context-menu')) setNoteContextMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeNoteMenu(); }
      if (event.key === 'Tab') setNoteContextMenu(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [noteContextMenu]);
  useEffect(() => {
    if (!folderContextMenu) return;
    const menu = document.querySelector<HTMLElement>('.folder-context-menu');
    if (menu) {
      menu.style.left = `${Math.max(8, Math.min(folderContextMenu.x, innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(folderContextMenu.y, innerHeight - menu.offsetHeight - 8))}px`;
      (menu.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? menu).focus();
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest('.folder-context-menu, .list-create-action')) setFolderContextMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeFolderMenu(); }
      if (event.key === 'Tab') setFolderContextMenu(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [folderContextMenu]);
  const handleSaveEditTag = () => void run(async () => {
    if (!editingTag) return;
    const target = editingTagValue.trim();
    if (!target || target.length > 40 || target.includes(',') || target.includes('，')) {
      throw new Error(t('标签必须为 1-40 个字符，且不能包含逗号。'));
    }
    if (target === editingTag) {
      setEditingTag(null);
      return;
    }
    const count = await book.manageTag(editingTag, target);
    setEditingTag(null);
    showNotice(count ? t('已将 #{0} 重命名为 #{1}，更新了 {2} 篇笔记', editingTag, target, count) : t('已将 #{0} 重命名为 #{1}', editingTag, target));
  });
  const handleConfirmMergeTag = () => void run(async () => {
    if (!mergingTag || !mergingTarget) return;
    const from = mergingTag;
    const to = mergingTarget;
    const count = await book.manageTag(from, to);
    setMergingTag(null);
    showNotice(count ? t('已将 #{0} 合并到 #{1}，更新了 {2} 篇笔记', from, to, count) : t('已将 #{0} 合并到 #{1}', from, to));
  });
  const handleConfirmDeleteTag = () => void run(async () => {
    if (!deletingTag) return;
    const target = deletingTag;
    const count = await book.manageTag(target, null);
    setDeletingTag(null);
    showNotice(count ? t('已删除标签 #{0}，更新了 {1} 篇笔记', target, count) : t('已删除标签 #{0}', target));
  });
  const goToHeading = (offset: number) => {
    editAt(offset);
  };
  const transferAction = async <T,>(action: () => Promise<T>, success: string | ((result: T) => string)) => {
    if (book.pending.length || book.busy || uploading) { book.setError(t('还有未保存的内容，请先完成保存。')); return; }
    setTransfer(t('正在准备…'));
    try {
      const result = await action();
      showNotice(typeof success === 'function' ? success(result) : success);
      await book.refresh();
    }
    catch (e) { book.setError(String(e)); }
    finally { setTransfer(''); }
  };
  const exportDrafts = async () => {
    setTransfer(t('正在准备草稿…'));
    try {
      let count: number;
      try {
        count = await exportLocalDrafts(session.user!.id, setTransfer);
      } catch (error) {
        if (!(error instanceof MissingCachedFilesError)) throw error;
        if (!window.confirm(t('有 {0} 个附件未缓存。仍要导出仅含可用内容的不完整备份吗？', error.ids.length))) return;
        count = await exportLocalDrafts(session.user!.id, setTransfer, true);
        showNotice(t('已导出 {0} 篇草稿的不完整备份，请保留原设备上的附件。', count));
        return;
      }
      showNotice(t('drafts_exported', count));
    } catch (error) {
      book.setError(String(error));
    } finally {
      setTransfer('');
    }
  };
  const folderPath = (id: string | null): Folder[] => {
    const path: Folder[] = [];
    while (id && path.length < MAX_FOLDER_DEPTH) {
      const folder = book.folders.find((item) => item.id === id);
      if (!folder) break;
      path.unshift(folder);
      id = folder.parentId;
    }
    return path;
  };
  const currentPath = folderPath(book.folder);
  const viewName = book.view === 'trash' ? t('trash') : book.view === 'archive' ? t('归档笔记') : t('all_notes');
  const activeView = book.query ? t('搜索结果') : book.folder ? book.folders.find((item) => item.id === book.folder)?.name ?? viewName
    : book.tag ? `${viewName} · #${book.tag}` : viewName;
  const disabled = !!transfer || uploading || book.busy || syncing;
  const moveToFolder = (target: string | null) => void run(async () => {
    if (!moveNoteIds) return;
    const count = await book.moveNotes(moveNoteIds, target);
    if (moveNoteIds.length > 1) await book.reorderNotes(moveNoteIds, null, null);
    showNotice(t('已移动 {0} 篇笔记', count));
    setMoveNoteIds(null);
    exitSelectionMode();
  });
  const moveFolderTo = (target: string | null) => void run(async () => {
    const moving = folderDialog?.folder;
    if (!moving) return;
    if (moving.parentId === target) { closeFolderDialog(); return; }
    if (book.folders.some((folder) => folder.parentId === target && folder.name === moving.name && folder.id !== moving.id)) {
      throw new Error(t('同一层已存在同名目录。'));
    }
    await book.moveFolder(moving.id, target);
    showNotice(t('已移动目录'));
    closeFolderDialog();
  });
  const folderSubtree = (id: string): Set<string> => {
    const ids = new Set<string>([id]);
    const walk = (parent: string) => folderChildren(parent).forEach((child) => { ids.add(child.id); walk(child.id); });
    walk(id);
    return ids;
  };
  const renderMoveTargets = (parentId: string | null, depth: number, onPick: (target: string | null) => void, exclude?: Set<string>): ReactNode =>
    folderChildren(parentId).filter((folder) => !exclude?.has(folder.id)).map((folder) => (
      <div key={folder.id}>
        <button type="button" className="move-target-row" style={{ paddingLeft: 12 + depth * 16 }}
          onClick={() => onPick(folder.id)}><FolderIcon size={14} /><span>{folder.name}</span></button>
        {renderMoveTargets(folder.id, depth + 1, onPick, exclude)}
      </div>
    ));
  // Drag and drop uses HTML5 drag events only, so touch devices keep the existing menu path.
  const canDrag = book.online && !session.offline && book.view !== 'trash';
  const endDrag = () => { setDrag(null); setDrop(null); };
  // Dragging near an edge of a scrolling list continues the scroll.
  const edgeScroll = (event: { currentTarget: HTMLElement; clientY: number }) => {
    const box = event.currentTarget;
    const rect = box.getBoundingClientRect();
    const margin = 26;
    if (event.clientY < rect.top + margin) box.scrollBy({ top: -10 });
    else if (event.clientY > rect.bottom - margin) box.scrollBy({ top: 10 });
  };
  const moveDraggedNotes = (folderId: string | null) => {
    if (!drag || drag.kind !== 'note') return;
    const ids = drag.ids;
    endDrag();
    void run(async () => {
      await book.moveNotes(ids, folderId);
      await book.reorderNotes(ids, null, null);
      showNotice(t('已移动 {0} 篇笔记', ids.length));
      setSelected(new Set());
      setSelectionMode(false);
    });
  };
  const moveDraggedFolder = (parentId: string | null, anchor: { afterId?: string; beforeId?: string } = {}) => {
    if (!drag || drag.kind !== 'folder') return;
    const id = drag.ids[0];
    const moving = book.folders.find((item) => item.id === id);
    endDrag();
    if (!moving) return;
    if (parentId !== null && folderSubtree(id).has(parentId)) {
      book.setError(t('不能把目录移动到它自己的子目录里。'));
      return;
    }
    void run(async () => {
      if (moving.parentId === parentId && !anchor.afterId && !anchor.beforeId) return;
      if (book.folders.some((item) => item.parentId === parentId && item.name === moving.name && item.id !== id)) {
        throw new Error(t('同一层已存在同名目录。'));
      }
      await book.moveFolder(id, parentId, anchor);
      showNotice(t('已移动目录'));
    });
  };
  // Multi-selection keeps its display order, which is the order the server writes back.
  const draggedIds = (id: string) => {
    const wanted = selected.has(id) && selected.size > 1 ? selected : new Set([id]);
    return book.notes.filter((item) => wanted.has(item.id)).map((item) => item.id);
  };
  const manualList = book.folderOrder === 'manual' && book.view === 'all' && !book.query && !book.tag;
  const reorderable = canDrag && manualList;
  const reorderTo = (key: string, mode: 'before' | 'after') => {
    if (!drag || drag.kind !== 'note') return;
    const ids = drag.ids;
    endDrag();
    void run(async () => {
      await book.reorderNotes(ids, mode === 'after' ? key : null, mode === 'before' ? key : null);
      showNotice(t('已调整顺序'));
    });
  };
  // Alt+Arrow moves the focused note, or the whole selection, one slot in the manual order.
  const keyboardReorder = (id: string, delta: -1 | 1) => {
    if (!reorderable) return;
    const ids = draggedIds(id);
    const moving = new Set(ids);
    const indexes = book.notes.map((item, index) => moving.has(item.id) ? index : -1).filter((index) => index >= 0);
    const anchor = book.notes[delta < 0 ? indexes[0] - 1 : indexes[indexes.length - 1] + 1];
    if (!indexes.length || !anchor) return;
    const button = document.activeElement;
    void run(async () => {
      await book.reorderNotes(ids, delta > 0 ? anchor.id : null, delta < 0 ? anchor.id : null);
      if (button instanceof HTMLElement) button.focus();
    });
  };
  const commandMatch = (...labels: string[]) => {
    const query = commandQuery.trim().toLocaleLowerCase();
    return !query || labels.some((label) => label.toLocaleLowerCase().includes(query));
  };
  const commandActions = [
    {
      id: 'new', label: t('新建笔记'), aliases: ['新建', 'new', 'create'], icon: <Plus size={16} />, shortcut: 'Cmd/Ctrl+Enter',
      disabled: !!transfer || book.loading,
      action: () => { setCommandPalette(false); void createNote(); },
    },
    {
      id: 'save', label: t('sync_and_save_version'), aliases: ['保存', '同步', '保存并同步', 'save', 'sync'], icon: <Save size={16} />, shortcut: 'Cmd/Ctrl+S',
      disabled: disabled || (!note && !book.pending.length),
      action: () => { setCommandPalette(false); void syncNow(); },
    },
    {
      id: 'search', label: t('搜索笔记'), aliases: ['搜索', 'search', 'find'], icon: <Search size={16} />, shortcut: 'Cmd/Ctrl+K',
      disabled: false,
      action: () => {
        book.setQuery(commandQuery);
        setCommandPalette(false);
        openGlobalSearch();
      },
    },
    {
      id: 'layout', label: t('editing_reading_shortcut'),
      aliases: ['编辑', '阅读', '切换', 'edit', 'read'], icon: layout === 'read' ? <PenLine size={16} /> : <BookOpen size={16} />,
      shortcut: 'Cmd/Ctrl+E', disabled: !note || !!note.deletedAt,
      action: () => { setCommandPalette(false); toggleLayout(); },
    },
    {
      id: 'source-mode', label: t('switch_to_source_mode'), aliases: ['源码', 'source', 'markdown'],
      icon: <FileText size={16} />, shortcut: '', disabled: !note || !!note.deletedAt,
      action: () => { setCommandPalette(false); chooseMode('source'); },
    },
    {
      id: 'live-mode', label: t('switch_to_live_mode'), aliases: ['即时渲染', 'live', 'preview'],
      icon: <PenLine size={16} />, shortcut: '', disabled: !note || !!note.deletedAt,
      action: () => { setCommandPalette(false); chooseMode('live'); },
    },
    {
      id: 'read-mode', label: t('switch_to_read_mode'), aliases: ['阅读', 'read'],
      icon: <BookOpen size={16} />, shortcut: '', disabled: !note || !!note.deletedAt,
      action: () => { setCommandPalette(false); chooseMode('read'); },
    },
    {
      id: 'pin', label: note?.pinned ? t('取消置顶') : t('置顶笔记'), aliases: ['置顶', 'pin', 'unpin'],
      icon: <Pin size={16} />, shortcut: '', disabled: !note || !!note.deletedAt || !!transfer,
      action: () => { setCommandPalette(false); if (note) setNoteFields({ pinned: !note.pinned }); },
    },
    {
      id: 'archive', label: note?.archived ? t('取消归档') : t('归档笔记'), aliases: ['归档', 'archive', 'unarchive'],
      icon: note?.archived ? <ArchiveRestore size={16} /> : <Archive size={16} />, shortcut: '',
      disabled: !note || !!note.deletedAt || !!transfer,
      action: () => { setCommandPalette(false); if (note) setNoteFields({ archived: !note.archived }); },
    },
    {
      id: 'history', label: t('查看历史版本'), aliases: ['历史', '版本', 'history', 'version'], icon: <History size={16} />,
      shortcut: '', disabled: disabled || !note || note.revision === 0,
      action: () => { setCommandPalette(false); openHistory(); },
    },
    {
      id: 'outline', label: t('打开大纲与反向链接'), aliases: ['大纲', '反向链接', 'outline', 'backlinks'], icon: <ListTree size={16} />,
      shortcut: 'Cmd/Ctrl+.', disabled: !note,
      action: () => { setCommandPalette(false); setInspector((value) => !value); },
    },
    {
      id: 'tasks', label: t('打开任务中心'), aliases: ['任务', '待办', 'TODO', 'tasks', 'todo'], icon: <ClipboardList size={16} />,
      shortcut: '', disabled: false,
      action: () => { setCommandPalette(false); void openTaskCenter(); },
    },
    {
      id: 'share-management', label: t('打开分享管理'), aliases: ['分享', '分享管理', 'share', 'shares'], icon: <Share2 size={16} />,
      shortcut: '', disabled: !book.online || !!session.offline,
      action: () => { setCommandPalette(false); setShareManagement(true); },
    },
    {
      id: 'link', label: t('insert_internal_link'), aliases: ['链接', 'link', 'internal link'], icon: <Link2 size={16} />,
      shortcut: 'Cmd/Ctrl+Shift+K', disabled: !note || !!note.deletedAt || !!transfer,
      action: () => {
        setCommandPalette(false);
        ensureEditingMode();
        requestAnimationFrame(beginLinkInsertion);
      },
    },
    {
      id: 'pdf', label: t('导出当前笔记为 PDF'), aliases: ['PDF', '打印', '导出', 'pdf', 'export'], icon: <Printer size={16} />,
      shortcut: 'Cmd/Ctrl+P', disabled: !note || printing,
      action: () => { setCommandPalette(false); exportCurrentNote(); },
    },
    {
      id: 'share', label: t('创建只读分享链接'), aliases: ['分享', '只读链接', 'share', 'readonly'], icon: <Share2 size={16} />,
      shortcut: '', disabled: !note || note.revision === 0 || !!note.deletedAt || book.pending.some((item) => item.id === note.id),
      action: () => { setCommandPalette(false); setSharing(true); },
    },
    {
      id: 'settings', label: t('打开设置'), aliases: ['设置', 'settings', 'config'], icon: <Settings size={16} />,
      shortcut: 'Cmd/Ctrl+,', disabled: false,
      action: () => { setCommandPalette(false); setSettings(true); },
    },
    {
      id: 'navigation', label: t('切换导航侧栏'), aliases: ['侧栏', '导航', 'sidebar', 'navigation'], icon: <PanelLeftOpen size={16} />,
      shortcut: 'Cmd/Ctrl+\\', disabled: false,
      action: () => { setCommandPalette(false); toggleNavigation(); },
    },
    {
      id: 'theme', label: t('切换深浅外观'), aliases: ['主题', '外观', '深色', 'theme', 'dark', 'light'], icon: <Moon size={16} />,
      shortcut: 'Cmd/Ctrl+Shift+L', disabled: false,
      action: () => { setCommandPalette(false); setDark((value) => !value); },
    },
    {
      id: 'shortcuts', label: t('查看快捷键'), aliases: ['快捷键', '帮助', 'shortcuts', 'help'], icon: <Keyboard size={16} />,
      shortcut: 'Cmd/Ctrl+/', disabled: false, action: showShortcutHelp,
    },
  ].filter((command) => commandMatch(command.label, ...command.aliases));
  const focusCommand = (edge: 'first' | 'last' = 'first') => {
    const buttons = [...(commandList.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    buttons[edge === 'first' ? 0 : buttons.length - 1]?.focus();
  };
  const errorFeedback = book.error && <div className="error-strip" role="alert">
    <details><summary>{t('操作未完成')}</summary><pre>{book.error}</pre></details>
    <button onClick={() => void syncNow()} disabled={book.busy || syncing}>{syncing ? t('正在重试…') : t('retry')}</button>
    <IconButton label={t('关闭错误')} onClick={() => book.setError('')}><X size={15} /></IconButton>
  </div>;
  const noticeFeedback = notice && <div className="toast" role="status"><Check size={16} />{notice.text}</div>;
  const listFolders = book.view === 'all' && !book.query && !book.tag ? folderChildren(book.folder) : [];
  const listEntries = mixFolderEntries(book.notes, listFolders, manualList, book.nextOffset !== null);
  const visibleEntries = listEntries.slice(0, visibleEntryLimit);
  const hasHiddenEntries = visibleEntries.length < listEntries.length;
  return <DialogFeedbackContext.Provider value={registerDialogFeedback}>
    <div
      className={`app-shell ${sidebar ? '' : 'sidebar-hidden'} ${mobileNote ? 'mobile-note' : ''} ${resizingList ? 'resizing-list' : ''} ${inspector ? 'inspector-open' : ''}`}
      style={{ '--note-list-width': `${noteListWidth}px` } as CSSProperties}
    >
    <aside className="sidebar">
      <div className="brand"><BrandIcon size={25} /><span>EasyNote</span>
        <IconButton label="收起侧栏" onClick={() => setSidebar(false)}><PanelLeftClose size={16} /></IconButton>
      </div>
      <button className="new-note" disabled={!!transfer || book.loading} onClick={() => void createNote()}><Plus size={17} />{t('new_note')}</button>
      <nav className="folder-nav" aria-label={t('note_categories')} onDragOverCapture={edgeScroll}>
        <button className={`${!shareManagement && book.view === 'all' && !book.tag && !book.folder ? 'active' : ''} ${drop?.key === 'root' ? 'drop-inside' : ''}`} onClick={() => chooseView('all')}
          onDragOver={(event) => { if (!drag) return; event.preventDefault(); setDrop({ key: 'root', mode: 'inside' }); }}
          onDragLeave={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node)) return;
            setDrop((value) => value?.key === 'root' ? null : value);
          }}
          onDrop={(event) => {
            if (!drag) return;
            event.preventDefault();
            if (drag.kind === 'folder') moveDraggedFolder(null);
            else moveDraggedNotes(null);
          }}
          ><FileText size={17} />{t('all_notes')}</button>
        <button onClick={() => void openTaskCenter()}><ClipboardList size={17} />{t('task_center')}</button>
        <button className={!shareManagement && book.view === 'archive' ? 'active' : ''} onClick={() => chooseView('archive')}><Archive size={17} />{t('archive')}</button>
        <button className={shareManagement ? 'active' : ''} disabled={!book.online || !!session.offline}
          onClick={() => setShareManagement(true)}><Share2 size={17} />{t('sharing')}</button>
        <button className={!shareManagement && book.view === 'trash' ? 'active' : ''} onClick={() => chooseView('trash')}><Trash2 size={17} />{t('trash')}</button>
      </nav>
      <div className="section-label"><span>{t('tags')}</span><IconButton label="管理标签" onClick={() => setTagManager(true)}><Tags size={14} /></IconButton></div>
      <nav className="tag-nav" aria-label={t('tags')}>{book.tags.map((tag) =>
        <button key={tag} className={!shareManagement && book.tag === tag ? 'active' : ''} onClick={() => chooseView(book.view, tag)}><span className="tag-prefix" aria-hidden="true">#</span>{tag}</button>)}
      </nav>
      <div className="sidebar-bottom">
        <button className="account" onClick={() => setSettings(true)}><span className="avatar">{session.user!.username[0].toUpperCase()}</span><span>{session.user!.username}</span><Settings size={16} /></button>
      </div>
    </aside>
    <section className={`note-list${noteListWidth < 340 ? ' narrow' : ''}`}>
      <header className="list-header">
        <div className="list-heading">
          <IconButton label="打开导航菜单" className="icon-button mobile-menu-trigger" onClick={() => setMobileNavigation(true)}><Menu size={21} /></IconButton>
          {!sidebar && <IconButton label="展开侧栏" className="sidebar-toggle-action" onClick={() => setSidebar(true)}><PanelLeftOpen size={16} /></IconButton>}
          <h1 title={activeView}>{activeView}</h1>
          {!(mobileSearch || book.query) && (
            <IconButton label="搜索笔记" className="icon-button mobile-search-trigger" onClick={toggleMobileSearch}>
              <Search size={20} />
            </IconButton>
          )}
          <IconButton label="快速跳转" tooltip={`${t('快速跳转')} (Cmd/Ctrl+O)`} aria-keyshortcuts="Meta+O Control+O" className="icon-button list-command-action" onClick={() => { setCommandQuery(''); setCommandPalette(true); }}><Command size={16} /></IconButton>
          {book.view === 'all' && !book.query && !book.tag && <button type="button" className="sort-toggle" aria-label={t('排序方式')} title={t('排序方式')}
            onClick={() => book.setFolderOrder(book.folderOrder === 'manual' ? 'recent' : 'manual')}>
            {book.folderOrder === 'manual' ? <ArrowUpDown size={14} /> : <Clock size={14} />}
            <span>{book.folderOrder === 'manual' ? t('手动排序') : t('最近修改')}</span>
          </button>}
          {book.view !== 'trash' && <IconButton label={selectionMode ? '退出批量选择' : '批量选择'} className="icon-button list-bulk-action" aria-pressed={selectionMode} onClick={() => {
            if (selectionMode) exitSelectionMode();
            else setSelectionMode(true);
          }}>{selectionMode ? <CheckSquare size={16} /> : <Square size={16} />}</IconButton>}
          <IconButton label={syncing ? '正在同步全部' : '同步全部'} className="icon-button list-sync-action" onClick={() => void syncNow(false)} disabled={book.busy || syncing}>{syncing ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}</IconButton>
          {book.view === 'trash' && (book.notes.length > 0 || !!book.query || !!book.tag) &&
            <IconButton label="全部永久删除" className="icon-button danger-icon list-purge-action" onClick={() => setConfirmAction('purge-all')} disabled={disabled || book.pending.length > 0}><Trash2 size={17} /></IconButton>}
          <IconButton label="新建" tooltip={false} className="icon-button list-create-action" aria-haspopup="menu" aria-controls="folder-menu"
            aria-expanded={!!folderContextMenu && !folderContextMenu.folder} disabled={!!transfer || book.loading}
            onClick={(event) => {
              if (folderContextMenu && !folderContextMenu.folder) { closeFolderMenu(); return; }
              const rect = event.currentTarget.getBoundingClientRect();
              openFolderMenu(null, rect.left, rect.bottom, event.currentTarget);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowDown') return;
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              openFolderMenu(null, rect.left, rect.bottom, event.currentTarget);
            }}><Plus size={18} /></IconButton>
        </div>
        {/* At the plain root the heading already shows All Notes, so the row would only repeat it. */}
        {book.view === 'all' && (book.folder || book.query || book.tag) && <div className="folder-navigation">
          <nav className="folder-breadcrumbs" aria-label={t('目录路径')}>
          {[null, ...currentPath].map((folder) => <button key={folder?.id ?? 'root'} type="button"
            aria-current={book.folder === (folder?.id ?? null) ? 'page' : undefined}
            className={drop?.key === (folder?.id ?? 'root') ? 'drop-inside' : ''}
            onClick={() => chooseFolder(folder?.id ?? null)}
            onDragOver={(event) => { if (!drag) return; event.preventDefault(); setDrop({ key: folder?.id ?? 'root', mode: 'inside' }); }}
            onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDrop(null); }}
            onDrop={(event) => {
              if (!drag) return;
              event.preventDefault();
              if (drag.kind === 'note') moveDraggedNotes(folder?.id ?? null);
              else moveDraggedFolder(folder?.id ?? null);
            }}>{folder && <ChevronRight size={12} aria-hidden="true" />}<span>{folder?.name ?? t('all_notes')}</span></button>)}
          </nav>
        </div>}
        {selectionMode && <div className="bulk-toolbar">
          <div className="bulk-toolbar-header">
            <span aria-live="polite">{uiLanguage() === 'en' ? `${selected.size} selected` : `已选 ${selected.size} 篇`}</span>
            <div className="bulk-toolbar-selection">
              <button aria-label={allVisibleSelected ? t('clear_selection') : t('select_all')} disabled={!book.notes.length} onClick={toggleSelectAll}>
                {allVisibleSelected ? <Square size={14} /> : <CheckSquare size={14} />}{allVisibleSelected ? t('clear_selection') : t('select_all')}
              </button>
              <button aria-label={t('exit_selection')} onClick={exitSelectionMode}><X size={14} />{t('cancel')}</button>
            </div>
          </div>
          <div className="bulk-toolbar-actions">
            <button disabled={!selected.size || disabled} onClick={applyBulkArchive}>{book.view === 'archive' ? <ArchiveRestore size={14} /> : <Archive size={14} />}{book.view === 'archive' ? t('unarchive') : t('archive')}</button>
            <button disabled={!selected.size || disabled} onClick={() => setBulkTagOpen(true)}><Tag size={14} />{t('加标签')}</button>
            <button disabled={!selected.size || disabled || !book.online || !!session.offline}
              onClick={() => setMoveNoteIds(book.notes.filter((item) => selected.has(item.id)).map((item) => item.id))}><FolderInput size={14} />{t('移动笔记')}</button>
            <button className="danger" disabled={!selected.size || disabled} onClick={() => setConfirmAction('bulk-trash')}><Trash2 size={14} />{t('delete')}</button>
          </div>
        </div>}
        <div
          className={`search-field ${mobileSearch || book.query ? 'mobile-open' : ''}`}
          role="search"
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('.search-clear')) return;
            searchInput.current?.focus();
          }}
        >
          <Search size={15} />
          <input
            ref={searchInput}
            aria-label={t('搜索笔记')}
            aria-keyshortcuts="Meta+K Control+K"
            title={`${t('全局搜索')} (Cmd/Ctrl+K)`}
            placeholder={t('搜索笔记')}
            value={book.query}
            onChange={(e) => {
              const value = e.target.value;
              book.setQuery(value);
              setMobileSearch(!!value);
            }}
            onBlur={() => { if (!searchInput.current?.value) setMobileSearch(false); }}
            onKeyDown={(e) => { if (e.key === 'Escape') { book.setQuery(''); setMobileSearch(false); } }}
          />
          {book.query && (
            <button
              type="button"
              className="search-clear"
              aria-label={t('清空搜索')}
              title={t('清空搜索')}
              onMouseDown={(e) => {
                e.preventDefault();
              }}
              onClick={(e) => {
                e.stopPropagation();
                book.setQuery('');
                if (searchInput.current) {
                  searchInput.current.value = '';
                  searchInput.current.focus();
                }
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </header>
      <div className="list-scroll" aria-busy={book.loading || book.listLoading} onKeyDown={(event) => moveButtonFocus(event, '.note-row')} onDragOverCapture={edgeScroll}>
        {book.loading || book.listLoading ? <div className="list-skeleton" role="status" aria-label={t('loading')}>
          {[0, 1, 2].map((row) => <div className="list-skeleton-row" key={row} aria-hidden="true"><span /><span /><span /></div>)}
        </div> : book.listError ? <div className="empty-state"><span>{t('note_list_failed')}</span><button onClick={() => { book.setError(''); void run(book.refresh); }}>{t('retry')}</button></div>
          : !listEntries.length ? <div className="empty-state"><FileText size={28} /><span>{book.query ? t('no_matching_notes') : t('no_notes')}</span></div> : visibleEntries.map((entry) => {
          if (entry.kind === 'folder') {
            const folder = entry.item;
            return <div key={`folder-${folder.id}`} className={`folder-list-entry ${drop?.key === folder.id ? `drop-${drop.mode}` : ''}`}
              data-folder-id={folder.id}
              draggable={canDrag}
              onDragStart={(event) => {
                setDrag({ kind: 'folder', ids: [folder.id] });
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', folder.id);
              }}
              onDragEnd={endDrag}
              onDragOver={(event) => {
                if (!drag || (drag.kind === 'folder' && folderSubtree(drag.ids[0]).has(folder.id))) return;
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                const offset = (event.clientY - rect.top) / rect.height;
                const inside = drag.kind === 'note' || !manualList || (offset >= 0.25 && offset <= 0.75);
                setDrop({ key: folder.id, mode: inside ? 'inside' : offset < 0.25 ? 'before' : 'after' });
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node)) return;
                setDrop((value) => value?.key === folder.id ? null : value);
              }}
              onDrop={(event) => {
                if (!drag || (drag.kind === 'folder' && folderSubtree(drag.ids[0]).has(folder.id))) return;
                event.preventDefault();
                if (drag.kind === 'note') { moveDraggedNotes(folder.id); return; }
                const rect = event.currentTarget.getBoundingClientRect();
                const offset = (event.clientY - rect.top) / rect.height;
                if (manualList && offset < 0.25) moveDraggedFolder(folder.parentId, { beforeId: folder.id });
                else if (manualList && offset > 0.75) moveDraggedFolder(folder.parentId, { afterId: folder.id });
                else moveDraggedFolder(folder.id);
              }}
              onContextMenu={(event) => { event.preventDefault(); openFolderMenu(folder, event.clientX, event.clientY); }}>
              <button type="button" className="note-row folder-open" aria-label={folder.name} onClick={() => chooseFolder(folder.id)}
                onKeyDown={(event) => {
                  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    openFolderMenu(folder, rect.left, rect.bottom, event.currentTarget);
                  }
                  if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (!canDrag || !manualList) return;
                  const siblings = listEntries.filter((entry) => entry.kind === 'folder');
                  const delta = event.key === 'ArrowUp' ? -1 : 1;
                  const anchor = siblings[siblings.findIndex((entry) => entry.item.id === folder.id) + delta];
                  const button = event.currentTarget;
                  if (anchor) void run(async () => {
                    await book.moveFolder(folder.id, folder.parentId,
                      delta < 0 ? { beforeId: anchor.item.id } : { afterId: anchor.item.id });
                    button.focus();
                  });
                }}>
              <FolderIcon className="folder-icon" size={18} aria-hidden="true" />
              <div className="note-row-title"><span>{folder.name}</span></div>
              <div className="note-row-meta"><time>{new Date(folder.updatedAt).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })}</time></div>
              </button>
              <IconButton label="目录操作" className="folder-more" aria-haspopup="menu"
                aria-expanded={folderContextMenu?.folder?.id === folder.id}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  openFolderMenu(folder, rect.left, rect.bottom, event.currentTarget);
                }}><MoreHorizontal size={16} /></IconButton>
            </div>;
          }
          const item = entry.item;
          return (
          <button className={`note-row ${item.id === note?.id ? 'selected' : ''} ${selected.has(item.id) ? 'checked' : ''} ${drop?.key === item.id ? `drop-${drop.mode}` : ''}`} data-note-row data-note-id={item.id} key={`note-${item.id}`}
            title={t('双击在独立窗口中打开阅读')}
            aria-label={`${item.title || t('untitled_note')}，${new Date(item.updatedAt).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })}`}
            aria-pressed={selectionMode ? selected.has(item.id) : undefined}
            draggable={canDrag}
            onDragStart={(event) => {
              const ids = draggedIds(item.id);
              setDrag({ kind: 'note', ids });
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', ids.join('\n'));
            }}
            onDragEnd={endDrag}
            onDragOver={(event) => {
              // Rows inside the dragged selection already sit in the gap, so they take no drop.
              if (!reorderable || !drag || drag.kind !== 'note' || drag.ids.includes(item.id)) return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              setDrop({ key: item.id, mode: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after' });
            }}
            onDragLeave={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node)) return;
              setDrop((value) => value?.key === item.id ? null : value);
            }}
            onDrop={(event) => {
              if (!reorderable || !drag || drag.kind !== 'note' || drag.ids.includes(item.id)) return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              reorderTo(item.id, event.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
            }}
            onClick={(event) => {
              if (event.detail >= 2) return;
              if (selectionMode) toggleSelected(item.id);
              else void openNote(item.id);
            }}
            onContextMenu={(event) => {
              if (selectionMode) return;
              event.preventDefault();
              openNoteMenu(item.id, item.deletedAt !== null, event.clientX, event.clientY);
            }}
            onKeyDown={(event) => {
              if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                event.preventDefault();
                event.stopPropagation();
                keyboardReorder(item.id, event.key === 'ArrowUp' ? -1 : 1);
                return;
              }
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                openNoteMenu(item.id, item.deletedAt !== null, rect.left + 8, rect.bottom - 4);
              }
            }}
            onDoubleClick={(event) => {
              event.preventDefault();
              if (!selectionMode) void openPopoutReader(item.id);
            }}>
            <div className="note-row-title">{selectionMode && (selected.has(item.id) ? <CheckSquare size={14} /> : <Square size={14} />)}<span>{highlightMatches(item.title || t('untitled_note'), book.query)}</span>{item.pinned && <Pin size={12} />}</div>
            <div className="note-excerpt" aria-hidden="true">{highlightMatches(noteExcerptText(item.excerpt, book.query) || t('empty_note'), book.query)}</div>
            <div className="note-row-meta"><time>{new Date(item.updatedAt).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })}</time>{item.tags[0] && <span>#{item.tags[0]}</span>}{book.pending.some((n) => n.id === item.id) && <span className="local-dot" title={t('local_draft')} />}</div>
          </button>);
        })}
        {!book.loading && !book.listLoading && !book.listError && (hasHiddenEntries || book.nextOffset !== null) && <button className="load-more" onClick={() => {
          setVisibleEntryLimit((value) => value + 50);
          if (!hasHiddenEntries && book.nextOffset !== null) void run(book.loadMore);
        }}>{t('加载更多')}<ChevronDown size={14} /></button>}
      </div>
      <footer className="list-footer"><span>{book.notes.length} {uiLanguage() === 'en' ? 'notes' : '篇'}{book.nextOffset !== null ? '+' : ''}{listFolders.length > 0 && <> · {listFolders.length} {t('目录')}</>}</span>
        {(!book.online || session.offline) && <span><WifiOff size={11} />{t('offline')}</span>}
      </footer>
      <button className="mobile-compose" aria-label="新建笔记" disabled={!!transfer || book.loading} onClick={() => void createNote()}><PenLine size={23} /></button>
    </section>
    <div
      className="note-list-resizer"
      role="separator"
      aria-label="调整笔记列表宽度"
      aria-orientation="vertical"
      aria-valuemin={220}
      aria-valuemax={440}
      aria-valuenow={noteListWidth}
      tabIndex={0}
      title="拖动调整宽度，双击恢复默认"
      onPointerDown={beginNoteListResize}
      onPointerMove={moveNoteListResize}
      onPointerUp={finishNoteListResize}
      onPointerCancel={finishNoteListResize}
      onDoubleClick={() => {
        updateNoteListWidth(300);
        localStorage.setItem('easynote-note-list-width', '300');
      }}
      onKeyDown={resizeNoteListWithKeyboard}
    />
    <main className="workspace">
      <header className="workspace-toolbar">
        <IconButton label="返回笔记列表" className="icon-button mobile-back" onClick={() => setMobileNote(false)}><ArrowLeft size={18} /></IconButton>
        <span className={`save-status ${book.pending.length ? 'pending' : ''}`}><span className="status-dot" />{uploading ? t('uploading_files') : syncing ? t('syncing') : note ? book.status : t('note_workspace')}</span>
        <div className="toolbar-right">
          {note && <><div className="segmented editor-display-mode" role="group" aria-label={t('显示模式')}>
            <button type="button" data-tooltip={t('source_mode_title')} aria-label={t('source_mode')} aria-pressed={activeLayout === 'source'} disabled={!!note.deletedAt} onClick={() => chooseMode('source')}><FileText size={16} /></button>
            <button type="button" data-tooltip={t('live_mode_title')} aria-label={t('live_mode')} aria-pressed={activeLayout === 'live'} disabled={!!note.deletedAt} onClick={() => chooseMode('live')}><PenLine size={16} /></button>
            <button type="button" ref={readButton} data-tooltip={t('read_mode_title')} aria-label={t('read_mode')} aria-pressed={activeLayout === 'read'} onClick={() => chooseMode('read')}><BookOpen size={16} /></button>
          </div>
            <IconButton label="插入内部链接" className="icon-button toolbar-link-action" disabled={!!note.deletedAt || !!transfer} onClick={beginLinkInsertion}><Link2 size={17} /></IconButton>
            <IconButton label="大纲与反向链接" className="icon-button toolbar-outline-action" aria-pressed={inspector} onClick={() => setInspector((value) => !value)}><ListTree size={17} /></IconButton>
            <IconButton label={wideDocument ? '使用阅读宽度' : '使用宽屏'} className="icon-button document-width-toggle" aria-pressed={wideDocument} onClick={toggleDocumentWidth}>{wideDocument ? <Minimize2 size={17} /> : <Maximize2 size={17} />}</IconButton>
            <IconButton label={t('独立窗口阅读')} className="icon-button popout-reader-action" onClick={() => note && void openPopoutReader(note.id)}><ExternalLink size={17} /></IconButton>
            <IconButton label={syncing ? '正在同步并更新历史版本' : '同步并更新历史版本'} disabled={disabled} onClick={() => void syncNow()}>{syncing ? <LoaderCircle className="spin" size={17} /> : <Save size={17} />}</IconButton>
            <IconButton label={note.pinned ? '取消置顶' : '置顶'} disabled={!!note.deletedAt || !!transfer} onClick={() => setNoteFields({ pinned: !note.pinned })}><Pin size={17} fill={note.pinned ? 'currentColor' : 'none'} /></IconButton>
            <IconButton label={note.archived ? '取消归档' : '归档'} disabled={!!note.deletedAt || !!transfer} onClick={() => setNoteFields({ archived: !note.archived })}>{note.archived ? <ArchiveRestore size={17} /> : <Archive size={17} />}</IconButton>
            <IconButton label="只读分享" className="icon-button toolbar-share-action" disabled={disabled || note.revision === 0 || !!note.deletedAt || book.pending.some((item) => item.id === note.id)}
              onClick={() => setSharing(true)}><Share2 size={17} /></IconButton>
            <IconButton label={pdfProgress || '导出当前笔记为 PDF'} className="icon-button print-action" disabled={printing} onClick={exportCurrentNote}>{printing ? <LoaderCircle className="spin" size={17} /> : <Printer size={17} />}</IconButton>
            <IconButton label="历史版本" className="icon-button toolbar-history-action" disabled={disabled || note.revision === 0} onClick={openHistory}><History size={17} /></IconButton>
            {!note.deletedAt ? <IconButton label="移入回收站" className="toolbar-trash-action" disabled={disabled} onClick={() => setConfirmAction('trash')}><Trash2 size={17} /></IconButton> :
              <IconButton label="恢复笔记" className="toolbar-trash-action" disabled={disabled} onClick={() => setNoteFields({ deletedAt: null })}><RotateCcw size={17} /></IconButton>}
            <IconButton label="更多笔记操作" className="icon-button mobile-note-menu-trigger" onClick={() => setMobileNoteActions(true)}><MoreHorizontal size={20} /></IconButton>
          </>}
        </div>
      </header>
      {!dialogFeedbackTarget && errorFeedback}
      {note ? <>
        {note.deletedAt && <div className="trash-banner"><span>{t('已移入回收站')}</span><button onClick={() => setConfirmAction('purge')} disabled={disabled || book.pending.some((n) => n.id === note.id)}>{t('delete_permanently')}</button></div>}
        <div className="workspace-body">
          <div className="document-scroll">
            <div className={`document ${wideDocument ? 'wide' : ''}`}>
              <input className="note-title" aria-label={t('note_title')} placeholder={t('untitled_note')} maxLength={256} value={note.title} readOnly={!!note.deletedAt || !!transfer} onChange={(e) => setNoteFields({ title: e.target.value })} />
              <div className="document-meta"><time>{new Date(note.createdAt).toLocaleDateString(dateLocale(), { year: 'numeric', month: 'long', day: 'numeric' })}</time><span>{uiLanguage() === 'en' ? `Rev ${note.revision}` : `修订 ${note.revision}`}</span></div>
              {(layout === 'read' || note.deletedAt || transfer) &&
                <Preview content={note.content} name={note.title} onImage={openLightbox} onNote={(id) => void openNote(id)}
                  onFile={(id, href) => void run(() => downloadPrivateFile(id, href))}
                  onTask={!note.deletedAt && !transfer ? (sourceLine, checked) =>
                    setNoteFields({ content: toggleMarkdownTask(note.content, sourceLine, checked) }) : undefined}
                  resolveFile={book.offlineLibrary ? book.cachedFile : undefined}
                  searchQuery={book.query}
                  onEditLine={!note.deletedAt && !transfer ? (line) => editAt(sourceLineOffset(note.content, line)) : undefined} />}
              {!note.deletedAt && !transfer &&
                <Editor ref={editor} key={note.id} value={note.content}
                  mode={activeLayout === 'read' ? effectiveEditingMode(note?.id) : activeLayout}
                  active={layout !== 'read'}
                  maxNoteBytes={session.config.maxNoteBytes}
                  onChange={(content) => setNoteFields({ content })}
                  onImages={(files, insertion) => void insertFiles(files, insertion)}
                  onToggleReading={toggleLayout} onShowShortcuts={showShortcutHelp} searchQuery={book.query}
                  onImage={openLightbox}
                  onNote={(id) => void openNote(id)}
                  onFile={(id, href) => void run(() => downloadPrivateFile(id, href))}
                  resolveFile={book.offlineLibrary ? book.cachedFile : undefined}
                  onRenderFallback={handleRenderFallback} />}
            </div>
          </div>
          {inspector && <aside className="knowledge-panel" aria-label={t('笔记导航')}>
            <header><span>{t('outline_and_links')}</span><IconButton label="关闭笔记导航" onClick={() => setInspector(false)}><X size={15} /></IconButton></header>
            <section><h3>{t('outline')}</h3>{outline.length ? <nav>{outline.map((heading, index) =>
              <button key={`${heading.offset}-${index}`} style={{ paddingLeft: `${8 + Math.max(0, heading.level - 1) * 10}px` }} onClick={() => goToHeading(heading.offset)}>{heading.text}</button>)}</nav>
              : <div className="panel-empty">{t('no_headings')}</div>}</section>
            <section><h3>{t('backlinks')}</h3>{backlinks.length ? <nav>{backlinks.map((item) =>
              <button key={item.id} onClick={() => void openNote(item.id)}><Link2 size={13} />{item.title || t('untitled_note')}</button>)}</nav>
              : <div className="panel-empty">{t('no_backlinks')}</div>}</section>
          </aside>}
        </div>
        <footer className="document-footer">
          <div className="note-tags-bar">
            <Tag size={15} className="note-tags-icon" />
            <div className="note-tags-list">
              {note.tags.map((tag) => (
                <span key={tag} className="note-tag-chip">
                  <span className="note-tag-name">#{tag}</span>
                  <button
                    type="button"
                    className="note-tag-remove"
                    title={t('去除标签 #{0}', tag)}
                    aria-label={t('去除标签 {0}', tag)}
                    disabled={!!note.deletedAt || !!transfer}
                    onClick={() => {
                      const tags = note.tags.filter((t) => t !== tag);
                      setNoteFields({ tags });
                    }}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
            <details className="tag-picker" ref={tagPickerRef} onToggle={(e) => {
              if (e.currentTarget.open) e.currentTarget.querySelector('input')?.focus();
            }}>
              <summary className="tag-picker-summary" aria-label={t('添加标签')}>
                <Plus size={13} />
                <span>{note.tags.length ? t('add') : t('添加标签')}</span>
              </summary>
              <div className="tag-picker-popover" role="group" aria-label={t('选择或创建标签')}>
                <div className="tag-picker-search">
                  <input
                    placeholder={t('搜索或回车新建标签…')}
                    value={noteTagQuery}
                    onChange={(e) => setNoteTagQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (tagPickerRef.current) tagPickerRef.current.open = false;
                        return;
                      }
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const val = noteTagQuery.trim();
                        if (!val) return;
                        if (val.length > 40 || val.includes(',') || val.includes('，')) {
                          book.setError(t('标签必须为 1-40 个字符，且不能包含逗号。'));
                          return;
                        }
                        if (note.tags.includes(val)) {
                          setNoteTagQuery('');
                          return;
                        }
                        if (note.tags.length >= 20) {
                          book.setError(t('最多 20 个标签。'));
                          return;
                        }
                        book.addTag(val);
                        setNoteFields({ tags: [...note.tags, val] });
                        setNoteTagQuery('');
                      }
                    }}
                  />
                  {noteTagQuery.trim() && !book.tags.includes(noteTagQuery.trim()) && !note.tags.includes(noteTagQuery.trim()) && (
                    <button
                      type="button"
                      className="tag-picker-create-btn"
                      onClick={() => {
                        const val = noteTagQuery.trim();
                        if (val.length > 40 || val.includes(',') || val.includes('，')) {
                          book.setError(t('标签必须为 1-40 个字符，且不能包含逗号。'));
                          return;
                        }
                        if (note.tags.length >= 20) {
                          book.setError(t('最多 20 个标签。'));
                          return;
                        }
                        book.addTag(val);
                        setNoteFields({ tags: [...note.tags, val] });
                        setNoteTagQuery('');
                      }}
                    >
                      {t('新建并打标')}
                    </button>
                  )}
                  <IconButton
                    type="button"
                    label="close"
                    className="icon-button tag-picker-close-btn"
                    onClick={() => {
                      if (tagPickerRef.current) tagPickerRef.current.open = false;
                    }}
                  >
                    <X size={14} />
                  </IconButton>
                </div>
                <div className="tag-picker-options">
                  {[...new Set([...book.tags, ...note.tags])]
                    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
                    .filter((t) => !noteTagQuery.trim() || t.toLocaleLowerCase().includes(noteTagQuery.trim().toLocaleLowerCase()))
                    .map((tag) => (
                      <label key={tag} className="tag-picker-option">
                        <input
                          type="checkbox"
                          checked={note.tags.includes(tag)}
                          disabled={!!note.deletedAt || !!transfer || (!note.tags.includes(tag) && note.tags.length >= 20)}
                          onChange={(event) => {
                            const tags = event.target.checked
                              ? [...note.tags, tag]
                              : note.tags.filter((value) => value !== tag);
                            setNoteFields({ tags });
                          }}
                        />
                        <span>{tag}</span>
                      </label>
                    ))}
                  {![...new Set([...book.tags, ...note.tags])].filter((t) => !noteTagQuery.trim() || t.toLocaleLowerCase().includes(noteTagQuery.trim().toLocaleLowerCase())).length && (
                    <span className="tag-picker-empty">{noteTagQuery.trim() ? t('按回车创建新标签') : t('no_tags')}</span>
                  )}
                </div>
              </div>
            </details>
          </div>
          <span className="word-count">{t('{0} 字符', note.content.length.toLocaleString())}</span>
          <IconButton label={pdfProgress || t('导出当前笔记为 PDF')} className="icon-button mobile-pdf-action" disabled={printing}
            onClick={exportCurrentNote}>{printing ? <LoaderCircle className="spin" size={17} /> : <Printer size={17} />}</IconButton>
          <IconButton label={t('只读分享')} className="icon-button mobile-share-action"
            disabled={disabled || note.revision === 0 || !!note.deletedAt || book.pending.some((item) => item.id === note.id)}
            onClick={() => setSharing(true)}><Share2 size={17} /></IconButton>
          <IconButton label={t('插入附件')} disabled={uploading || !!note.deletedAt || !!transfer || !book.online} onClick={() => {
            pendingInsertion.current = editor.current?.markInsertion() ?? null;
            attachmentInput.current?.click();
          }}><Paperclip size={18} /></IconButton>
          <IconButton label={t('插入图片')} disabled={uploading || !!note.deletedAt || !!transfer || !book.online} onClick={() => {
            pendingInsertion.current = editor.current?.markInsertion() ?? null;
            imageInput.current?.click();
          }}><ImagePlus size={19} /></IconButton>
          <input hidden ref={attachmentInput} type="file" accept={[...attachmentExtensions.map((extension) => `.${extension}`), ...attachmentMimes].join(',')} multiple onChange={(e) => void insertFiles(Array.from(e.target.files ?? []))} />
          <input hidden ref={imageInput} type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={(e) => void insertFiles(Array.from(e.target.files ?? []))} />
        </footer>
      </> : <div className="workspace-empty"><PenLine size={36} /><h2>{t('你的笔记')}</h2><button className="primary" disabled={book.loading || !!transfer} onClick={() => void createNote()}><Plus size={16} />{t('新建笔记')}</button></div>}
    </main>
    {!dialogFeedbackTarget && noticeFeedback}
    {dialogFeedbackTarget && createPortal(<>{errorFeedback}{noticeFeedback}</>, dialogFeedbackTarget)}
    <input hidden ref={importInput} type="file" accept=".zip,.md,.markdown,.txt" multiple onChange={(e) => {
      const files = Array.from(e.target.files ?? []);
      if (files.length) void transferAction(() =>
        importExternalFiles(files, session.config, setTransfer, book.findDuplicates), ({ imported, skipped }) =>
        imported ? (skipped ? t('已导入 {0} 篇，跳过 {1} 篇重复笔记', imported, skipped) : t('已导入 {0} 篇笔记', imported)) : t('未导入：{0} 篇笔记已存在', skipped));
      e.target.value = '';
    }} />
    <input hidden ref={importFolderInput} type="file" multiple {...{ webkitdirectory: '' }} onChange={(e) => {
      const files = Array.from(e.target.files ?? []);
      if (files.length) void transferAction(() =>
        importExternalFiles(files, session.config, setTransfer, book.findDuplicates), ({ imported, skipped }) =>
        imported ? (skipped ? t('已导入 {0} 篇，跳过 {1} 篇重复笔记', imported, skipped) : t('已导入 {0} 篇笔记', imported)) : t('未导入：{0} 篇笔记已存在', skipped));
      e.target.value = '';
    }} />
    {mobileNavigation && <Modal title="EasyNote" className="mobile-navigation-dialog" close={() => setMobileNavigation(false)}>
      <nav className="mobile-navigation-list" aria-label={t('移动端笔记分类')}>
        <button className={!shareManagement && book.view === 'all' && !book.tag && !book.folder ? 'active' : ''} onClick={() => chooseView('all')}><FileText size={18} />{t('all_notes')}</button>
        <button onClick={() => { setMobileNavigation(false); void openTaskCenter(); }}><ClipboardList size={18} />{t('task_center')}</button>
        <button className={!shareManagement && book.view === 'archive' ? 'active' : ''} onClick={() => chooseView('archive')}><Archive size={18} />{t('archive')}</button>
        <button className={shareManagement ? 'active' : ''} disabled={!book.online || !!session.offline}
          onClick={() => { setMobileNavigation(false); setShareManagement(true); }}><Share2 size={18} />{t('sharing')}</button>
        <button className={!shareManagement && book.view === 'trash' ? 'active' : ''} onClick={() => chooseView('trash')}><Trash2 size={18} />{t('trash')}</button>
      </nav>
      {book.tags.length > 0 && <>
        <div className="mobile-navigation-label">{t('tags')}</div>
        <nav className="mobile-navigation-list" aria-label={t('mobile_tags')}>{book.tags.map((tag) =>
          <button key={tag} className={!shareManagement && book.tag === tag ? 'active' : ''} onClick={() => chooseView(book.view, tag)}><span className="tag-prefix" aria-hidden="true">#</span>{tag}</button>)}
        </nav>
      </>}
      <div className="mobile-navigation-actions">
        <button onClick={() => { setMobileNavigation(false); setCommandQuery(''); setCommandPalette(true); }}><Command size={18} />{t('quick_open')}</button>
        {book.view !== 'trash' && <button onClick={() => {
          setMobileNavigation(false);
          setSelectionMode(true);
          setSelected(new Set());
        }}><CheckSquare size={18} />{t('select_multiple')}</button>}
        <button disabled={book.busy || syncing} onClick={() => { setMobileNavigation(false); void syncNow(false); }}><RefreshCw size={18} />{t('sync_all')}</button>
        {book.view === 'trash' && (book.notes.length > 0 || !!book.query || !!book.tag) &&
          <button className="danger" disabled={disabled || book.pending.length > 0} onClick={() => { setMobileNavigation(false); setConfirmAction('purge-all'); }}><Trash2 size={18} />{t('全部永久删除')}</button>}
        <button onClick={() => { setMobileNavigation(false); setSettings(true); }}><Settings size={18} />{t('settings')}</button>
      </div>
    </Modal>}
    {mobileNoteActions && note && <Modal title="笔记操作" className="mobile-actions-dialog" close={() => setMobileNoteActions(false)}>
      <div className="mobile-action-list">
        <button disabled={disabled} onClick={() => { setMobileNoteActions(false); void syncNow(); }}><Save size={18} />{t('sync_and_save_version')}</button>
        <button disabled={disabled} onClick={() => { setMobileNoteActions(false); void contextCopy(note.id); }}><Copy size={18} />{t('复制笔记')}</button>
        <button disabled={disabled} onClick={() => { setMobileNoteActions(false); contextDownload(note.id); }}><Download size={18} />{t('下载笔记')}</button>
        <button disabled={disabled || !!note.deletedAt} onClick={() => { setMobileNoteActions(false); setMoveNoteIds([note.id]); }}><FolderInput size={18} />{t('移动笔记')}</button>
        <button disabled={!!note.deletedAt || !!transfer} onClick={() => { setMobileNoteActions(false); beginLinkInsertion(); }}><Link2 size={18} />{t('insert_internal_link')}</button>
        <button onClick={() => { setMobileNoteActions(false); setInspector((value) => !value); }}><ListTree size={18} />{t('outline_and_links')}</button>
        <button disabled={!!note.deletedAt || !!transfer} onClick={() => { setMobileNoteActions(false); setNoteFields({ pinned: !note.pinned }); }}><Pin size={18} fill={note.pinned ? 'currentColor' : 'none'} />{note.pinned ? t('取消置顶') : t('置顶')}</button>
        <button disabled={!!note.deletedAt || !!transfer} onClick={() => { setMobileNoteActions(false); setNoteFields({ archived: !note.archived }); }}>{note.archived ? <ArchiveRestore size={18} /> : <Archive size={18} />}{note.archived ? t('取消归档') : t('归档')}</button>
        <button className="mobile-share-action" disabled={disabled || note.revision === 0 || !!note.deletedAt || book.pending.some((item) => item.id === note.id)}
          onClick={() => { setMobileNoteActions(false); setSharing(true); }}><Share2 size={18} />{t('readonly_share')}</button>
        <button className="mobile-pdf-action" disabled={printing} onClick={() => { setMobileNoteActions(false); exportCurrentNote(); }}><Printer size={18} />{t('导出为 PDF')}</button>
        <button disabled={disabled || note.revision === 0} onClick={() => { setMobileNoteActions(false); openHistory(); }}><History size={18} />{t('version_history')}</button>
        {!note.deletedAt
          ? <button className="danger" disabled={disabled} onClick={() => { setMobileNoteActions(false); setConfirmAction('trash'); }}><Trash2 size={18} />{t('move_to_trash')}</button>
          : <button onClick={() => { setMobileNoteActions(false); setNoteFields({ deletedAt: null }); }}><RotateCcw size={18} />{t('restore_note')}</button>}
      </div>
    </Modal>}
    {settings && <Modal title="设置" close={() => { if (!transfer) setSettings(false); }}>
      <div className="setting-row"><span>语言/Language</span><select aria-label={t('language')} value={uiLanguage()} onChange={(event) => setUiLanguage(event.target.value as 'zh' | 'en')}>
        <option value="zh">中文</option><option value="en">English</option>
      </select></div>
      <div className="setting-row"><span>{t('深色外观')}</span><button role="switch" aria-checked={dark} aria-label={t('深色外观')} className={`switch ${dark ? 'on' : ''}`} onClick={() => setDark(!dark)}>{dark ? <Moon size={14} /> : <Sun size={14} />}</button></div>
      <div className="setting-row"><span>{t('离线笔记库')}{book.offlineLibrary ? (uiLanguage() === 'en' ? ` · ${book.offlineCount} notes` : ` · ${book.offlineCount} 篇`) : ''}</span><button role="switch" aria-checked={book.offlineLibrary} aria-label={t('离线笔记库')} className={`switch ${book.offlineLibrary ? 'on' : ''}`} disabled={disabled || session.offline} onClick={() => void run(() => book.configureOffline(!book.offlineLibrary))}>{book.offlineLibrary ? <Check size={14} /> : <WifiOff size={14} />}</button></div>
      <div className="setting-row"><span>{t('本机存储')}</span><span className="setting-value" role="status">{storagePersistent === null ? t('正在检查…') : storagePersistent ? t('持久保存已启用') : t('未启用持久保存')}</span></div>
      {storagePersistent === false && <p className="setting-value">{t('浏览器可能清理本机数据，未同步草稿请及时导出。')}</p>}
      {installApp && <div className="setting-row"><span>{t('app')}</span><button disabled={disabled} onClick={() => void run(installApp)}><Download size={16} />{t('安装 EasyNote')}</button></div>}
      <div className="setting-row"><span>{t('导出')}</span><div className="button-group">
        <button disabled={!!transfer || !book.online} onClick={() => void transferAction(() => exportArchive(setTransfer), t('备份已下载'))}><Download size={16} />{t('导出 ZIP')}</button>
        <button disabled={!!transfer || !book.pending.length} onClick={() => void exportDrafts()}><Download size={16} />{t('导出草稿')}</button>
      </div></div>
      <div className="setting-row"><span>{t('导入')}</span><div className="button-group">
        <button disabled={!!transfer || !book.online} onClick={() => importInput.current?.click()}><Upload size={16} />{t('导入文件')}</button>
        <button disabled={!!transfer || !book.online} onClick={() => importFolderInput.current?.click()}><FolderOpen size={16} />{t('导入目录')}</button>
      </div></div>
      <div className="setting-row"><span>{t('账户安全')}</span><button disabled={disabled || session.offline} onClick={() => { setSettings(false); setAccountSecurity(true); }}><ShieldCheck size={16} />{t('管理')}</button></div>
      {session.user!.role === 'admin' && <div className="setting-row"><span>{t('用户与注册')}</span><button disabled={disabled || session.offline}
        onClick={() => { setSettings(false); setUserManagement(true); }}><Users size={16} />{t('管理用户')}</button></div>}
      <AiAccess disabled={disabled || !book.online || !!session.offline} reportError={book.setError} notify={showNotice} />
      <details className="import-guide">
        <summary>{t('查看导入格式示例')}</summary>
        <p>{t('请选择 EasyNote 导出的完整 ZIP，不要解压后逐个选择笔记文件。')}</p>
        <p>{t('也可导入 Obsidian 目录、通用 Markdown/TXT ZIP 或多个 Markdown/TXT 文件；本地 Wiki 链接、相对链接和受支持附件会自动转换。')}</p>
        <pre>{uiLanguage() === 'en' ? `easynote-YYYY-MM-DD.zip
  manifest.json
  notes/
    sample-note.md
    untitled.md
  files/
    <file-id>-attachment-name` : `easynote-YYYY-MM-DD.zip
  manifest.json
  notes/
    示例笔记.md
    未命名.md
  files/
    <file-id>-附件名`}</pre>
        <p><code>manifest.json</code> {uiLanguage() === 'en' ? 'Example:' : '示例：'}</p>
        <pre>{uiLanguage() === 'en' ? `{
  "format": "easynote",
  "version": 3,
  "notes": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "path": "notes/sample-note.md",
      "title": "Sample Note",
      "tags": ["sample"],
      "pinned": false,
      "archived": false,
      "deletedAt": null,
      "position": 0
    }
  ],
  "files": []
}` : `{
  "format": "easynote",
  "version": 3,
  "notes": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "path": "notes/示例笔记.md",
      "title": "示例笔记",
      "tags": ["示例"],
      "pinned": false,
      "archived": false,
      "deletedAt": null,
      "position": 0
    }
  ],
  "files": []
}`}</pre>
        <p>{t('笔记文件优先使用标题命名，重名时自动编号；ZIP 根据清单恢复原标题。单独导入 Markdown 或 TXT 时，正文首个非空行作为标题。正文完全一致或完全空白的重复笔记会自动跳过。')}</p>
      </details>
      {transfer && <div className="transfer-progress" role="status">{transfer}</div>}
      <div className="setting-row"><span>{session.user!.username}</span><button disabled={disabled} onClick={() => void run(async () => {
        if (book.pending.length) throw new Error(t('本机还有未上传草稿，请先完成保存。'));
        if (book.online && !session.offline) await api.logout();
        await logout();
      })}><LogOut size={16} />{t('退出登录')}</button></div>
      <div className="setting-row"><span>{t('版本')}</span><span className="setting-value">EasyNote {__EASYNOTE_VERSION__}</span></div>
    </Modal>}
    {accountSecurity && <Modal title="账户安全" close={() => setAccountSecurity(false)}>
      <AccountSecurity username={session.user!.username} disabled={disabled || !!book.pending.length || !book.online || !!session.offline}
        notify={showNotice} reportError={book.setError} logout={logout} />
    </Modal>}
    {userManagement && <Modal title="用户与注册" close={() => setUserManagement(false)}>
      <UserManagement currentUserId={session.user!.id} registrationEnabled={registrationEnabled}
        onRegistrationChange={setRegistrationEnabled}
        disabled={disabled || !book.online || !!session.offline} notify={showNotice} reportError={book.setError} />
    </Modal>}
    {taskCenter && <Modal title="任务中心" close={() => setTaskCenter(false)}>
      <div className="task-center">
        {tasksLoading && !tasks.length ? <div className="panel-empty">{t('正在汇总待办…')}</div> : !tasks.length && tasksCursor === null
          ? <div className="panel-empty">{t('没有未完成的待办事项')}</div>
          : tasks.map((task) => <button key={`${task.noteId}:${task.offset}`} onClick={() => void openTask(task)}>
            <span className="task-center-copy">
              <span>{task.text}</span>
              <small>{task.noteTitle || t('untitled_note')} · {t('第 {0} 行', task.line)}{task.archived ? ` · ${t('已归档')}` : ''}</small>
            </span>
            <ChevronRight size={16} aria-hidden="true" />
          </button>)}
        {tasksCursor !== null && <button className="load-more" disabled={tasksLoading} onClick={() => void loadTasks(true)}>
          {tasksLoading ? t('正在汇总待办…') : t('加载更多')}
        </button>}
      </div>
    </Modal>}
    {shareManagement && <Modal title="分享管理" className="share-management-dialog" close={() => setShareManagement(false)}>
      <ShareManagement disabled={disabled || !book.online || !!session.offline}
        notify={showNotice} openNote={(share) => void openManagedShare(share)} reportError={book.setError} />
    </Modal>}
    {sharing && note && <Modal title="只读分享" close={() => setSharing(false)}>
      <NoteSharing noteId={note.id} disabled={disabled || !!note.deletedAt || book.pending.some((item) => item.id === note.id)}
        notify={showNotice} reportError={book.setError} />
    </Modal>}
    {commandPalette && <Modal title="快速跳转" close={() => setCommandPalette(false)}>
      <label className="command-search"><Search size={16} /><input data-autofocus aria-label={t('快速跳转搜索')} value={commandQuery}
        onChange={(event) => setCommandQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            focusCommand(event.key === 'ArrowDown' ? 'first' : 'last');
          } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            focusCommand();
            commandList.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.click();
          }
        }} /></label>
      <div ref={commandList} className="command-list" onKeyDown={(event) => moveButtonFocus(event, 'button')}>
        {commandActions.map((command) => <button key={command.id} disabled={command.disabled} onClick={command.action}>
          {command.icon}<span>{command.label}</span>{command.shortcut && <kbd>{command.shortcut}</kbd>}
        </button>)}
        {commandNotes.map((item) => <button key={item.id} onClick={() => void openNote(item.id)}><FileText size={16} /><span>{item.title || t('untitled_note')}</span></button>)}
      </div>
    </Modal>}
    {shortcutHelp && <Modal title="快捷键" close={() => setShortcutHelp(false)}>
      <div className="shortcut-list">
        <div><span>{t('全局搜索')}</span><kbd>Cmd/Ctrl+K</kbd></div>
        <div><span>{t('打开快速跳转')}</span><kbd>Cmd/Ctrl+O</kbd></div>
        <div><span>{t('新建笔记')}</span><kbd>Cmd/Ctrl+Enter</kbd></div>
        <div><span>{t('sync_and_save_version')}</span><kbd>Cmd/Ctrl+S</kbd></div>
        <div><span>{t('editing_reading_shortcut')}</span><kbd>Cmd/Ctrl+E</kbd></div>
        <div><span>{t('打开设置')}</span><kbd>Cmd/Ctrl+,</kbd></div>
        <div><span>{t('切换导航侧栏')}</span><kbd>Cmd/Ctrl+\</kbd></div>
        <div><span>{t('大纲与反向链接')}</span><kbd>Cmd/Ctrl+.</kbd></div>
        <div><span>{t('insert_internal_link')}</span><kbd>Cmd/Ctrl+Shift+K</kbd></div>
        <div><span>{t('切换深浅外观')}</span><kbd>Cmd/Ctrl+Shift+L</kbd></div>
        <div><span>{t('导出当前笔记为 PDF')}</span><kbd>Cmd/Ctrl+P</kbd></div>
        <div><span>{t('粗体')}</span><kbd>Cmd/Ctrl+B</kbd></div>
        <div><span>{t('斜体')}</span><kbd>Cmd/Ctrl+I</kbd></div>
        <div><span>{t('撤销编辑')}</span><kbd>Cmd/Ctrl+Z</kbd></div>
        <div><span>{t('重做编辑')}</span><kbd>Cmd/Ctrl+Shift+Z / Ctrl+Y</kbd></div>
        <div><span>{t('快捷键帮助')}</span><kbd>Cmd/Ctrl+/</kbd></div>
        <div><span>{t('关闭弹窗')}</span><kbd>Esc</kbd></div>
        <div><span>{t('命令或笔记列表导航')}</span><kbd>↑ / ↓</kbd></div>
        <div><span>{t('目录内调整笔记顺序')}</span><kbd>Alt+↑ / Alt+↓</kbd></div>
      </div>
    </Modal>}
    {linkPicker && <Modal title="插入内部链接" close={() => {
      if (pendingInsertion.current) editor.current?.releaseInsertion(pendingInsertion.current);
      pendingInsertion.current = null;
      setLinkPicker(false);
    }}>
      <label className="command-search"><Search size={16} /><input data-autofocus aria-label={t('搜索链接目标')} value={linkQuery} onChange={(event) => setLinkQuery(event.target.value)} /></label>
      <div className="command-list">{linkNotes.map((item) =>
        <button key={item.id} onClick={() => insertNoteLink(item)}><Link2 size={16} /><span>{item.title || t('untitled_note')}</span></button>)}</div>
    </Modal>}
    {tagManager && <Modal title="管理标签" className="tag-manager-dialog" close={() => {
      setTagManager(false);
      setEditingTag(null);
      setMergingTag(null);
      setDeletingTag(null);
    }}>
      <div className="tag-manager-content">
        <form className="tag-manager-add" onSubmit={(e) => {
          e.preventDefault();
          const val = newTagInput.trim();
          if (!val) return;
          if (val.length > 40 || val.includes(',') || val.includes('，')) {
            book.setError(t('标签必须为 1-40 个字符，且不能包含逗号。'));
            return;
          }
          if (book.tags.includes(val)) {
            book.setError(t('该标签已存在。'));
            return;
          }
          book.addTag(val);
          setNewTagInput('');
          showNotice(t('已新增标签 #{0}', val));
        }}>
          <input
            placeholder={t('输入新标签名称…')}
            maxLength={40}
            value={newTagInput}
            onChange={(e) => setNewTagInput(e.target.value)}
          />
          <button type="submit" className="primary" disabled={disabled || !newTagInput.trim()}>
            <Plus size={15} />{t('add')}
          </button>
        </form>

        <div className="tag-manager-list" role="list">
          {book.tags.length === 0 ? (
            <div className="tag-manager-empty">{t('暂无标签，在上方输入名称创建新标签')}</div>
          ) : (
            book.tags.map((tag) => {
              if (editingTag === tag) {
                return (
                  <div key={tag} className="tag-manager-row editing" role="listitem">
                    <input
                      autoFocus
                      maxLength={40}
                      value={editingTagValue}
                      onChange={(e) => setEditingTagValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleSaveEditTag();
                        if (e.key === 'Escape') setEditingTag(null);
                      }}
                    />
                    <div className="tag-manager-row-actions">
                      <button className="primary" disabled={disabled || !editingTagValue.trim()} onClick={() => void handleSaveEditTag()}>{t('save')}</button>
                      <button onClick={() => setEditingTag(null)}>{t('cancel')}</button>
                    </div>
                  </div>
                );
              }
              if (mergingTag === tag) {
                const targetOptions = book.tags.filter((t) => t !== tag);
                return (
                  <div key={tag} className="tag-manager-row merging" role="listitem">
                    <span className="tag-manager-label">{t('将 #{0} 合并到：', tag)}</span>
                    <select value={mergingTarget} onChange={(e) => setMergingTarget(e.target.value)}>
                      {targetOptions.map((t) => <option key={t} value={t}>#{t}</option>)}
                    </select>
                    <div className="tag-manager-row-actions">
                      <button className="primary" disabled={disabled || !mergingTarget} onClick={() => void handleConfirmMergeTag()}>{t('确认合并')}</button>
                      <button onClick={() => setMergingTag(null)}>{t('cancel')}</button>
                    </div>
                  </div>
                );
              }
              if (deletingTag === tag) {
                return (
                  <div key={tag} className="tag-manager-row deleting" role="listitem">
                    <span className="tag-manager-label danger-text">{t('从所有笔记中删除 #{0}？', tag)}</span>
                    <div className="tag-manager-row-actions">
                      <button className="danger" disabled={disabled} onClick={() => void handleConfirmDeleteTag()}>{t('确认删除')}</button>
                      <button onClick={() => setDeletingTag(null)}>{t('cancel')}</button>
                    </div>
                  </div>
                );
              }
              return (
                <div key={tag} className="tag-manager-row" role="listitem">
                  <span className="tag-manager-badge">#{tag}</span>
                  <div className="tag-manager-row-actions">
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setEditingTag(tag);
                        setEditingTagValue(tag);
                        setMergingTag(null);
                        setDeletingTag(null);
                      }}
                    >
                      <Pencil size={13} />{t('edit')}
                    </button>
                    <button
                      type="button"
                      disabled={disabled || book.tags.length <= 1}
                      onClick={() => {
                        const targets = book.tags.filter((t) => t !== tag);
                        setMergingTag(tag);
                        setMergingTarget(targets[0] || '');
                        setEditingTag(null);
                        setDeletingTag(null);
                      }}
                    >
                      <GitMerge size={13} />{t('merge')}
                    </button>
                    <button
                      type="button"
                      className="danger-btn"
                      disabled={disabled}
                      onClick={() => {
                        setDeletingTag(tag);
                        setEditingTag(null);
                        setMergingTag(null);
                      }}
                    >
                      <Trash2 size={13} />{t('delete')}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
      <div className="dialog-actions">
        <button onClick={() => {
          setTagManager(false);
          setEditingTag(null);
          setMergingTag(null);
          setDeletingTag(null);
        }}>{t('done')}</button>
      </div>
    </Modal>}
    {bulkTagOpen && <Modal title="批量添加标签" close={() => setBulkTagOpen(false)}>
      <label className="single-field">{t('tags')}<input data-autofocus maxLength={40} value={bulkTag} onChange={(event) => setBulkTag(event.target.value)} /></label>
      <div className="dialog-actions"><button onClick={() => setBulkTagOpen(false)}>{t('cancel')}</button><button className="primary" disabled={!bulkTag.trim() || disabled} onClick={applyBulkTag}>{t('add')}</button></div>
    </Modal>}
    {folderDialog && folderDialog.mode !== 'move' && <Modal title={folderDialog.mode === 'delete' ? t('删除目录') : folderDialog.mode === 'rename' ? t('重命名目录') : t('新建目录')} close={closeFolderDialog}>
      {folderDialog.mode === 'delete' ? (
        <>
          <div className="confirm-title">{folderDialog.folder?.name}</div>
          <p className="confirm-hint">{t('只能删除空目录；含子目录或笔记（包括回收站）时不可删除。')}</p>
          <div className="dialog-actions"><button onClick={closeFolderDialog}>{t('cancel')}</button><button className="danger" onClick={submitFolderDialog}>{t('delete')}</button></div>
        </>
      ) : (
        <>
          <label className="single-field">{t('目录名')}<input data-autofocus maxLength={64} value={folderDialog.name ?? ''} onChange={(event) => setFolderDialog({ ...folderDialog, name: event.target.value })} onKeyDown={(event) => { if (event.key === 'Enter') submitFolderDialog(); }} /></label>
          <div className="dialog-actions"><button onClick={closeFolderDialog}>{t('cancel')}</button><button className="primary" disabled={!(folderDialog.name ?? '').trim()} onClick={submitFolderDialog}>{folderDialog.mode === 'rename' ? t('rename') : t('create')}</button></div>
        </>
      )}
    </Modal>}
    {folderDialog?.mode === 'move' && folderDialog.folder && <Modal title={t('移动目录')} className="move-dialog" close={closeFolderDialog}>
      <div className="move-target-list">
        <button type="button" className="move-target-row" onClick={() => moveFolderTo(null)}><FolderIcon size={14} /><span>{t('根目录')}</span></button>
        {renderMoveTargets(null, 0, moveFolderTo, folderSubtree(folderDialog.folder.id))}
      </div>
    </Modal>}
    {moveNoteIds && <Modal title={t('移动笔记')} className="move-dialog" close={() => setMoveNoteIds(null)}>
      <div className="move-target-list">
        <button type="button" className="move-target-row" onClick={() => moveToFolder(null)}><FolderIcon size={14} /><span>{t('根目录')}</span></button>
        {renderMoveTargets(null, 0, moveToFolder)}
      </div>
    </Modal>}
    {noteContextMenu && createPortal(
      <div className="note-context-menu" role="menu" style={{ left: noteContextMenu.x, top: noteContextMenu.y }}
        onKeyDown={(event) => moveButtonFocus(event, '[role="menuitem"]')}
        onContextMenu={(event) => event.preventDefault()}>
        <button role="menuitem" onClick={() => { closeNoteMenu(); contextCopy(noteContextMenu.noteId); }}><Copy size={15} />{t('复制笔记')}</button>
        <button role="menuitem" onClick={() => { closeNoteMenu(); contextEdit(noteContextMenu.noteId); }}><Pencil size={15} />{t('编辑笔记')}</button>
        <button role="menuitem" onClick={() => { closeNoteMenu(); contextDownload(noteContextMenu.noteId); }}><Download size={15} />{t('下载笔记')}</button>
        <button role="menuitem" onClick={() => { closeNoteMenu(); setMoveNoteIds([noteContextMenu.noteId]); }}><FolderInput size={15} />{t('移动笔记')}</button>
        <button role="menuitem" className="danger" onClick={() => { closeNoteMenu(); contextTrash(noteContextMenu.noteId, noteContextMenu.trashed); }}>
          {noteContextMenu.trashed ? <RotateCcw size={15} /> : <Trash2 size={15} />}{noteContextMenu.trashed ? t('恢复') : t('delete')}
        </button>
      </div>,
      document.body,
    )}
    {folderContextMenu && createPortal(
      <div id="folder-menu" className="folder-context-menu" role="menu" tabIndex={-1} style={{ left: folderContextMenu.x, top: folderContextMenu.y }}
        onKeyDown={(event) => moveButtonFocus(event, '[role="menuitem"]')}
        onContextMenu={(event) => event.preventDefault()}>
        {!folderContextMenu.folder && <button role="menuitem" disabled={!!transfer || book.loading}
          onClick={() => { setFolderContextMenu(null); void createNote(); }}><FileText size={15} />{t('新建笔记')}</button>}
        <button role="menuitem" disabled={!book.online || !!session.offline || folderPath(folderContextMenu.folder?.id ?? book.folder).length >= MAX_FOLDER_DEPTH}
          onClick={() => { setFolderDialog({ mode: 'create', parentId: folderContextMenu.folder?.id ?? book.folder }); setFolderContextMenu(null); }}>
          <FolderPlus size={15} />{t(folderContextMenu.folder ? '新建子目录' : '新建目录')}</button>
        {folderContextMenu.folder && <>
          <button role="menuitem" disabled={!book.online || !!session.offline}
            onClick={() => { setFolderDialog({ mode: 'rename', folder: folderContextMenu.folder!, name: folderContextMenu.folder!.name }); setFolderContextMenu(null); }}><Pencil size={15} />{t('重命名目录')}</button>
          <button role="menuitem" disabled={!book.online || !!session.offline}
            onClick={() => { setFolderDialog({ mode: 'move', folder: folderContextMenu.folder! }); setFolderContextMenu(null); }}><FolderInput size={15} />{t('移动目录')}</button>
          <button role="menuitem" className="danger" disabled={!book.online || !!session.offline}
            onClick={() => { setFolderDialog({ mode: 'delete', folder: folderContextMenu.folder! }); setFolderContextMenu(null); }}><Trash2 size={15} />{t('删除目录')}</button>
        </>}
      </div>,
      document.body,
    )}
    {book.conflict && <Modal title="检测到版本冲突" className="conflict-dialog" close={() => book.setConflict(null)}>
      <div className="conflict-summary">
        <strong>{book.conflict.local.title || t('untitled_note')}</strong>
        <span>{book.conflict.remote
          ? t('本机基于修订 {0}，云端已到修订 {1}', book.conflict.base?.revision ?? book.conflict.local.revision, book.conflict.remote.revision)
          : t('云端笔记已永久删除，本机草稿仍然安全保留。')}</span>
      </div>
      {book.conflict.remote && <div className="conflict-fields">
        {book.conflict.fields.map((field) => <section key={field}>
          <h3>{t(conflictFieldName[field])}</h3>
          <div className="conflict-versions">
            <div><span>{t('本机修改')}</span><pre>{conflictFieldValue(book.conflict!.local, field, book.folders)}</pre></div>
            <div><span>{t('云端修改')}</span><pre>{conflictFieldValue(book.conflict!.remote!, field, book.folders)}</pre></div>
          </div>
        </section>)}
      </div>}
      <div className="dialog-actions conflict-actions">
        <button onClick={() => book.setConflict(null)}>{t('稍后处理')}</button>
        {book.conflict.remote
          ? <>
            <button onClick={() => void run(book.conflictCopy)}>{t('另存副本')}</button>
            <button onClick={() => void run(() => book.resolveConflict('remote'))}>{t('采用云端')}</button>
            <button className="primary" onClick={() => void run(() => book.resolveConflict('local'))}>{t('采用本机')}</button>
          </>
          : <>
            <button onClick={() => void run(book.discardConflict)}>{t('放弃草稿')}</button>
            <button className="primary" onClick={() => void run(book.conflictCopy)}>{t('另存为新笔记')}</button>
          </>}
      </div>
    </Modal>}
    {versionList && versionNoteId === note?.id && <Modal title="历史版本" close={() => { setVersionList(null); setChosenVersion(null); }}>
      <div className="version-list">{versionList.map((version) => <button key={version.revision} className={chosenVersion?.revision === version.revision ? 'selected' : ''} onClick={() => setChosenVersion(version)}><span>{t('修订 {0}', version.revision)} · {version.actorType === 'ai' ? `AI：${version.actorName}` : version.actorName}</span><time>{new Date(version.savedAt).toLocaleString(dateLocale())}</time></button>)}</div>
      {chosenVersion && <><div className="version-preview"><h3>{chosenVersion.title}</h3><Preview content={chosenVersion.content} name={chosenVersion.title} onImage={openLightbox} onFile={(id, href) => void run(() => downloadPrivateFile(id, href))} resolveFile={book.offlineLibrary ? book.cachedFile : undefined} /></div><div className="dialog-actions"><button className="primary" disabled={disabled || !!note?.deletedAt} onClick={() => void restoreVersion()}>
        <RotateCcw size={15} />{t('恢复此版本')}
      </button></div></>}
    </Modal>}
    {confirmAction && <Modal title={confirmAction === 'purge-all' ? t('永久删除全部笔记？') : confirmAction === 'purge' ? t('永久删除这篇笔记？') :
      confirmAction === 'bulk-trash' ? t('将 {0} 篇笔记移入回收站？', selected.size) : t('移入回收站？')} close={() => setConfirmAction(null)}>
      <div className="confirm-title">{confirmAction === 'purge-all' ? t('将永久删除回收站中的全部笔记，此操作无法撤销。') :
        confirmAction === 'bulk-trash' ? t('选中的 {0} 篇笔记将移入回收站，可稍后恢复。', selected.size) : note?.title || t('untitled_note')}</div>
      <div className="dialog-actions"><button onClick={() => setConfirmAction(null)}>{t('cancel')}</button><button className={confirmAction === 'trash' ? 'primary' : 'danger'} onClick={() => void run(async () => {
        if (confirmAction === 'purge-all') {
          const deleted = await book.purgeTrash();
          showNotice(t('已永久删除 {0} 篇笔记', deleted));
        } else if (confirmAction === 'purge') await book.purge();
        else if (confirmAction === 'bulk-trash') await applyBulkTrash();
        else await moveCurrentToTrash();
        setConfirmAction(null);
      })}>{confirmAction === 'purge-all' ? t('全部永久删除') : confirmAction === 'purge' ? t('永久删除') :
        confirmAction === 'bulk-trash' ? t('delete') : t('move_to_trash')}</button></div>
    </Modal>}
    {pdfExport && <Modal title="导出为 PDF" className="pdf-export-dialog" close={closePdfExport}>
      <div className="pdf-export-layout">
        <PdfPagePreview pages={pdfPreviewPages} progress={pdfProgress} error={pdfPreviewError} />
        <div className="pdf-export-sidebar">
          <div className="pdf-export-form">
            <label className="single-field"><span>{t('文件名')}</span><span className="pdf-name-input">
              <input aria-label={t('PDF 文件名')} maxLength={120} value={pdfName}
                onChange={(event) => setPdfName(event.target.value)} /><span>.pdf</span>
            </span></label>
            <div className="pdf-export-options">
              <label><span>{t('纸张')}</span><select aria-label={t('PDF 纸张')} value={pdfOptions.pageSize} disabled={printing}
                onChange={(event) => setPdfOptions((value) => ({ ...value, pageSize: event.target.value as PdfExportOptions['pageSize'] }))}>
                <option value="A4">A4</option>
                <option value="LETTER">Letter</option>
              </select></label>
              <label><span>{t('缩放')}</span><select aria-label={t('PDF 缩放')} value={pdfOptions.scale} disabled={printing}
                onChange={(event) => setPdfOptions((value) => ({ ...value, scale: Number(event.target.value) }))}>
                <option value="85">85%</option>
                <option value="100">100%</option>
                <option value="115">115%</option>
              </select></label>
            </div>
            <fieldset className="pdf-orientation" disabled={printing}>
              <legend>{t('方向')}</legend>
              <div className="segmented" aria-label={t('PDF 方向')}>
                <button type="button" aria-pressed={pdfOptions.orientation === 'portrait'}
                  onClick={() => setPdfOptions((value) => ({ ...value, orientation: 'portrait' }))}>{t('纵向')}</button>
                <button type="button" aria-pressed={pdfOptions.orientation === 'landscape'}
                  onClick={() => setPdfOptions((value) => ({ ...value, orientation: 'landscape' }))}>{t('横向')}</button>
              </div>
            </fieldset>
          </div>
          <div className="dialog-actions">
            <button disabled={printing} onClick={closePdfExport}>{t('cancel')}</button>
            <button className="primary" disabled={printing || !pdfPreviewFile || !pdfName.trim()}
              onClick={() => void confirmPdfExport()}>
              {printing ? <LoaderCircle className="spin" size={16} /> : <Download size={16} />}
              {t('导出 PDF')}
            </button>
          </div>
        </div>
      </div>
    </Modal>}
    {lightbox && <Modal title="图片" close={closeLightbox}><img className="lightbox-image" src={lightbox.src} alt={t('笔记图片')} /></Modal>}
    {printNote && <section className={`print-document ${pdfExport ? 'pdf-rendering' : ''}`} data-printing={pdfExport ? 'true' : 'false'} aria-hidden="true">
      <Preview content={printNote.content} name={printNote.title} onImage={() => undefined}
        resolveFile={book.offlineLibrary ? book.cachedFile : undefined} eagerImages />
    </section>}
    {popoutWindow && !popoutWindow.closed && activePopoutNote && createPortal(
      <div className="popout-reader-shell">
        <header
          className="popout-reader-toolbar"
          onDoubleClick={(e) => {
            if ((e.target as HTMLElement).closest('button, .icon-button, a, input')) return;
            togglePopoutMaximize();
          }}
        >
          <div className="popout-reader-title-area">
            <BookOpen size={16} className="popout-reader-icon" />
            <span className="popout-reader-title" title={activePopoutNote.title || t('untitled_note')}>
              {activePopoutNote.title || t('untitled_note')}
            </span>
            {activePopoutNote.pinned && <span className="popout-reader-pin-tag" title={t('置顶笔记')}><Pin size={12} fill="currentColor" /></span>}
          </div>
          <div className="popout-reader-actions">
            <IconButton
              label={t('深色外观')}
              className="icon-button"
              onClick={() => setDark((v) => !v)}
            >
              {dark ? <Moon size={15} /> : <Sun size={15} />}
            </IconButton>
            <IconButton
              label={t(popoutMaximized ? '向下还原' : '最大化')}
              className="icon-button popout-control-btn popout-control-maximize"
              onClick={togglePopoutMaximize}
            >
              {popoutMaximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </IconButton>
          </div>
        </header>
        <main className="popout-reader-content">
          <div className="popout-reader-document">
            <h1 className="popout-note-heading">{activePopoutNote.title || t('untitled_note')}</h1>
            <div className="popout-reader-meta">
              <time>{new Date(activePopoutNote.createdAt).toLocaleDateString(dateLocale(), { year: 'numeric', month: 'long', day: 'numeric' })}</time>
              <span>{uiLanguage() === 'en' ? `Rev ${activePopoutNote.revision}` : `修订 ${activePopoutNote.revision}`}</span>
              {activePopoutNote.tags.length > 0 && (
                <div className="popout-reader-tags">
                  {activePopoutNote.tags.map((tag) => (
                    <span key={tag} className="note-tag-chip">#{tag}</span>
                  ))}
                </div>
              )}
            </div>
            <Preview
              content={activePopoutNote.content}
              name={activePopoutNote.title}
              onImage={(src) => popoutWindow.open(src, '_blank', 'noopener,noreferrer')}
              onFile={(id, href) => void run(() => downloadPrivateFile(id, href))}
              onNote={(id) => void openPopoutReader(id)}
              onTask={!activePopoutNote.deletedAt && !transfer ? handlePopoutTask : undefined}
              resolveFile={book.offlineLibrary ? book.cachedFile : undefined}
              searchQuery={book.query}
            />
          </div>
        </main>
      </div>,
      popoutWindow.document.body
    )}
    </div>
  </DialogFeedbackContext.Provider>;
}
