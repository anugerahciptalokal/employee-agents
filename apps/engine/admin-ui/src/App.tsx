import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Bot,
  Check,
  Cpu,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  Users,
  X
} from 'lucide-react';
import { ApiError, ossAdminApi } from './api';
import { GovernanceExtension } from './extensions/governance-panel';
import {
  GATEWAY_SOURCE,
  GATEWAY_STATUS,
  ROLE_CODE,
  USER_STATUS,
  type OssAuditLog,
  type OssGateway,
  type OssGatewayResetPeriod,
  type OssOverview,
  type OssRoleCode,
  type OssSession,
  type OssUser,
  type OssUserStatusCode,
  type PlatformGatewayOption
} from './types';

type ParsedRoute =
  | { name: 'setup' }
  | { name: 'login' }
  | { name: 'overview' }
  | { name: 'users' }
  | { name: 'user-new' }
  | { name: 'user-detail'; userId: string }
  | { name: 'agents' }
  | { name: 'gateways' }
  | { name: 'gateway-new' }
  | { name: 'governance' }
  | { name: 'sessions' }
  | { name: 'audit-logs' };

function parseAdminRoute(pathname: string): ParsedRoute {
  const clean = pathname.replace(/\/+$/, '') || '/admin';
  if (clean === '/admin/setup') return { name: 'setup' };
  if (clean === '/admin/login') return { name: 'login' };
  if (clean === '/admin' || clean === '/admin/overview') return { name: 'overview' };
  if (clean === '/admin/users') return { name: 'users' };
  if (clean === '/admin/users/new') return { name: 'user-new' };
  const userDetailMatch = /^\/admin\/users\/([^/]+)$/.exec(clean);
  if (userDetailMatch) {
    return { name: 'user-detail', userId: decodeURIComponent(userDetailMatch[1]) };
  }
  if (clean === '/admin/agents') return { name: 'agents' };
  if (clean === '/admin/gateways') return { name: 'gateways' };
  if (clean === '/admin/gateways/new') return { name: 'gateway-new' };
  if (clean === '/admin/governance') return { name: 'governance' };
  if (clean === '/admin/sessions') return { name: 'sessions' };
  if (clean === '/admin/audit-logs') return { name: 'audit-logs' };
  return { name: 'overview' };
}

function formatEpoch(ms: number | null): string {
  if (!ms) return 'Never';
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(ms));
  } catch {
    return String(ms);
  }
}

const ACTION_LABELS: Record<string, string> = {
  setup_owner: 'Owner initialized',
  sso_admin_synced: 'Admin synced',
  admin_login: 'Admin sign in',
  user_created: 'User created',
  user_updated: 'User updated',
  user_role_changed: 'Role changed',
  user_suspended: 'User suspended',
  user_activated: 'User activated',
  password_reset: 'Password reset',
  user_deleted: 'User deleted',
  session_revoked: 'Session revoked',
  gateway_created: 'Gateway added',
  gateway_updated: 'Gateway updated',
  gateway_deleted: 'Gateway removed'
};

function formatRoleName(role: unknown): string {
  if (role === 1 || role === '1') return 'Owner';
  if (role === 2 || role === '2') return 'Co-Admin';
  if (role === 3 || role === '3') return 'Member';
  return String(role);
}

function formatAuditDetails(meta: Record<string, unknown>): string {
  const parts: string[] = [];
  if (meta.email) parts.push(String(meta.email));
  if (meta.name) parts.push(String(meta.name));
  if (meta.provider) parts.push(String(meta.provider));
  if (meta.previous_role !== undefined && meta.role !== undefined) {
    parts.push(`${formatRoleName(meta.previous_role)} -> ${formatRoleName(meta.role)}`);
  } else if (meta.role !== undefined) {
    parts.push(`Role: ${formatRoleName(meta.role)}`);
  }
  if (meta.status !== undefined && meta.previous_status !== undefined) {
    parts.push(Number(meta.status) === 1 ? 'Active' : 'Suspended');
  }
  if (meta.is_default === 1) parts.push('Default');
  return parts.length > 0 ? parts.join(' · ') : '-';
}

function canActorManageUser(actor: OssUser, target: OssUser): boolean {
  if (target.role === ROLE_CODE.OWNER) return false;
  if (actor.role === ROLE_CODE.OWNER) return true;
  if (actor.role === ROLE_CODE.COADMIN) return target.role === ROLE_CODE.MEMBER;
  return false;
}

function RoleTag({ role }: { role: OssRoleCode }) {
  if (role === ROLE_CODE.OWNER) {
    return <span className="role-tag role-owner">Owner</span>;
  }
  if (role === ROLE_CODE.COADMIN) {
    return <span className="role-tag role-coadmin">Co-Admin</span>;
  }
  return <span className="role-tag">Member</span>;
}

function StatusText({ status }: { status: OssUserStatusCode }) {
  if (status === USER_STATUS.ACTIVE) {
    return <span className="status-text status-ok">Active</span>;
  }
  return <span className="status-text status-err">Suspended</span>;
}

function PaginationBar({
  total,
  page,
  pageSize,
  onPageChange
}: {
  total: number;
  page: number;
  pageSize: number;
  onPageChange: (nextPage: number) => void;
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (total === 0) return null;
  const start = (page - 1) * pageSize + 1;
  const end = Math.min(total, page * pageSize);
  return (
    <div className="pagination-bar">
      <span>
        Showing {start}-{end} of {total}
      </span>
      <div className="inline-actions">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          Prev
        </button>
        <span>
          Page {page} / {totalPages}
        </span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          Next
        </button>
      </div>
    </div>
  );
}

function PasswordInput({
  id,
  value,
  onChange,
  placeholder,
  required,
  minLength
}: {
  id: string;
  value: string;
  onChange: (val: string) => void;
  placeholder?: string;
  required?: boolean;
  minLength?: number;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="password-wrap">
      <input
        id={id}
        className="input"
        type={visible ? 'text' : 'password'}
        required={required}
        minLength={minLength}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
      <button
        type="button"
        className="password-toggle"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? 'Hide secret' : 'Show secret'}
      >
        {visible ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
}

function AdminLink({
  to,
  className,
  onNavigate,
  children
}: {
  to: string;
  className?: string;
  onNavigate: (to: string) => void;
  children: React.ReactNode;
}) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
          return;
        }
        e.preventDefault();
        onNavigate(to);
      }}
    >
      {children}
    </a>
  );
}

export function App() {
  const [pathname, setPathname] = useState<string>(() => window.location.pathname);
  const [bootState, setBootState] = useState<
    'loading' | 'db-error' | 'sso-login' | 'forbidden' | 'ready'
  >('loading');
  const [bootError, setBootError] = useState<string>('');
  const [initialized, setInitialized] = useState<boolean>(true);
  const [ssoEnabled, setSsoEnabled] = useState<boolean>(false);
  const [currentUser, setCurrentUser] = useState<OssUser | null>(null);
  const [userMode, setUserMode] = useState<'oss' | 'workspace'>('oss');
  const [desktopOpen, setDesktopOpen] = useState<boolean>(true);
  const [mobileOpen, setMobileOpen] = useState<boolean>(false);

  const navigate = useCallback((to: string, replace = false) => {
    if (window.location.pathname !== to) {
      if (replace) {
        window.history.replaceState({}, '', to);
      } else {
        window.history.pushState({}, '', to);
      }
    }
    setPathname(to);
    setMobileOpen(false);
  }, []);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const route = useMemo(() => parseAdminRoute(pathname), [pathname]);

  useEffect(() => {
    const titles: Record<ParsedRoute['name'], string> = {
      setup: 'Initialize Owner',
      login: 'Sign In',
      overview: 'Dashboard',
      users: 'Users',
      'user-new': 'Add User',
      'user-detail': 'User Detail',
      agents: 'Agents & Channels',
      gateways: 'Gateways',
      'gateway-new': 'Add Gateway',
      governance: 'Governance',
      sessions: 'Sessions',
      'audit-logs': 'Audit Logs'
    };
    document.title = `${titles[route.name]} - Employee Agents User Admin`;
  }, [route.name]);

  const bootstrap = useCallback(async () => {
    setBootState('loading');
    setBootError('');
    try {
      const status = await ossAdminApi.getSetupStatus();
      setInitialized(status.initialized);
      setSsoEnabled(Boolean(status.sso_enabled));
      if (!status.initialized) {
        setCurrentUser(null);
        setBootState('ready');
        navigate('/admin/setup', true);
        return;
      }

      try {
        const me = await ossAdminApi.getMe();
        setCurrentUser(me.user);
        setUserMode(me.user_mode === 'workspace' ? 'workspace' : 'oss');
        setBootState('ready');
        if (
          window.location.pathname === '/admin' ||
          window.location.pathname === '/admin/' ||
          window.location.pathname === '/admin/login' ||
          window.location.pathname === '/admin/setup'
        ) {
          navigate('/admin/overview', true);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setCurrentUser(null);
          if (status.sso_enabled) {
            setBootState('sso-login');
            return;
          }
          setBootState('ready');
          navigate('/admin/login', true);
          return;
        }
        if (err instanceof ApiError && err.status === 403) {
          setCurrentUser(null);
          setBootError(err.message);
          setBootState('forbidden');
          return;
        }
        throw err;
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setCurrentUser(null);
        setSsoEnabled(true);
        setBootState('sso-login');
        return;
      }
      if (err instanceof ApiError && err.status === 403) {
        setCurrentUser(null);
        setBootError(err.message);
        setBootState('forbidden');
        return;
      }
      setBootState('db-error');
      setBootError(err instanceof Error ? err.message : 'Failed to connect to PostgreSQL.');
    }
  }, [navigate]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  if (bootState === 'loading') {
    return (
      <div className="login-wrap">
        <div className="login-form">
          <h1 className="login-heading">User Admin</h1>
          <p className="login-sub">Checking session and database connection...</p>
        </div>
      </div>
    );
  }

  if (bootState === 'sso-login') {
    return (
      <div className="login-wrap">
        <div className="login-form form-stack">
          <div>
            <h1 className="login-heading">Sign In Required</h1>
            <p className="login-sub">
              Sign in to your workspace account first to access User Admin.
            </p>
          </div>
          <a href="/" className="btn btn-primary btn-full">
            Sign In to Workspace
          </a>
        </div>
      </div>
    );
  }

  if (bootState === 'forbidden') {
    return (
      <div className="login-wrap">
        <div className="login-form form-stack">
          <div>
            <h1 className="login-heading">Access Restricted</h1>
            <p className="login-sub">
              Only Owner and Co-Admin accounts can access User Admin.
            </p>
          </div>
          <div className="notice notice-err">{bootError}</div>
          <a href="/workspace" className="btn btn-primary btn-full">
            Back to Workspace
          </a>
        </div>
      </div>
    );
  }

  if (bootState === 'db-error') {
    return (
      <div className="login-wrap">
        <div className="login-form form-stack">
          <div>
            <h1 className="login-heading">PostgreSQL Unavailable</h1>
            <p className="login-sub">
              Start PostgreSQL or configure <code className="mono">OSS_ADMIN_DATABASE_URL</code>,
              then retry.
            </p>
          </div>
          <div className="notice notice-err">{bootError}</div>
          <button type="button" className="btn btn-primary btn-full" onClick={() => void bootstrap()}>
            <RefreshCw size={15} />
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (!initialized || route.name === 'setup') {
    return (
      <SetupPage
        onComplete={(user) => {
          setInitialized(true);
          setCurrentUser(user);
          navigate('/admin/overview', true);
        }}
      />
    );
  }

  if (!currentUser || route.name === 'login') {
    return (
      <LoginPage
        onSuccess={(user) => {
          setCurrentUser(user);
          navigate('/admin/overview', true);
        }}
      />
    );
  }

  const handleLogout = async () => {
    await ossAdminApi.logout().catch(() => {});
    setCurrentUser(null);
    if (ssoEnabled || userMode === 'workspace') {
      window.location.href = '/';
      return;
    }
    navigate('/admin/login', true);
  };

  const breadcrumb =
    route.name === 'overview'
      ? ['User Admin', 'Dashboard']
      : route.name === 'users'
        ? ['User Admin', 'Users']
        : route.name === 'user-new'
          ? ['Users', 'Add User']
          : route.name === 'user-detail'
            ? ['Users', 'Account Detail']
            : route.name === 'agents'
              ? ['User Admin', 'Agents & Channels']
              : route.name === 'gateways'
                ? ['User Admin', 'Gateways']
                : route.name === 'gateway-new'
                  ? ['Gateways', 'Add Custom Gateway']
                  : route.name === 'governance'
                    ? ['User Admin', 'Governance']
                    : route.name === 'sessions'
                      ? ['User Admin', 'Sessions']
                      : ['User Admin', 'Audit Logs'];

  return (
    <div className="admin-layout">
      {mobileOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setMobileOpen(false)}
          aria-hidden="true"
        />
      )}

      <aside
        className={`sidebar ${desktopOpen ? 'is-desktop-open' : 'is-desktop-hidden'} ${
          mobileOpen ? 'is-mobile-open' : ''
        }`}
        aria-label="User admin navigation"
      >
        <div className="sidebar-head">
          <div className="sidebar-brand">
            <span className="brand-title">Employee Agents</span>
            <span className="brand-sub">User Admin</span>
          </div>
          <button
            type="button"
            className="icon-btn mobile-close-btn"
            onClick={() => setMobileOpen(false)}
            aria-label="Close menu"
          >
            <X size={16} />
          </button>
        </div>

        <nav className="sidebar-nav">
          <div className="sidebar-group-label">Menu</div>
          <AdminLink
            to="/admin/overview"
            onNavigate={navigate}
            className={`sidebar-link ${route.name === 'overview' ? 'is-active' : ''}`}
          >
            <LayoutDashboard size={16} />
            <span>Dashboard</span>
          </AdminLink>
          <AdminLink
            to="/admin/users"
            onNavigate={navigate}
            className={`sidebar-link ${
              route.name === 'users' || route.name === 'user-new' || route.name === 'user-detail'
                ? 'is-active'
                : ''
            }`}
          >
            <Users size={16} />
            <span>Users</span>
          </AdminLink>
          <AdminLink
            to="/admin/agents"
            onNavigate={navigate}
            className={`sidebar-link ${route.name === 'agents' ? 'is-active' : ''}`}
          >
            <Bot size={16} />
            <span>Agents &amp; Channels</span>
          </AdminLink>
          <AdminLink
            to="/admin/gateways"
            onNavigate={navigate}
            className={`sidebar-link ${
              route.name === 'gateways' || route.name === 'gateway-new' ? 'is-active' : ''
            }`}
          >
            <Cpu size={16} />
            <span>Gateways</span>
          </AdminLink>
          {GovernanceExtension && userMode === 'workspace' && (
            <AdminLink
              to="/admin/governance"
              onNavigate={navigate}
              className={`sidebar-link ${route.name === 'governance' ? 'is-active' : ''}`}
            >
              <Shield size={16} />
              <span>Governance</span>
            </AdminLink>
          )}
          {userMode !== 'workspace' && (
            <AdminLink
              to="/admin/sessions"
              onNavigate={navigate}
              className={`sidebar-link ${route.name === 'sessions' ? 'is-active' : ''}`}
            >
              <KeyRound size={16} />
              <span>Sessions</span>
            </AdminLink>
          )}
          <AdminLink
            to="/admin/audit-logs"
            onNavigate={navigate}
            className={`sidebar-link ${route.name === 'audit-logs' ? 'is-active' : ''}`}
          >
            <FileText size={16} />
            <span>Audit Logs</span>
          </AdminLink>
        </nav>

        <div className="sidebar-foot">
          <div className="sidebar-account">
            <div className="sidebar-account-row">
              <div className="sidebar-account-name">{currentUser.name}</div>
              <RoleTag role={currentUser.role} />
            </div>
            <div className="sidebar-account-email" title={currentUser.email}>
              {currentUser.email}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-full"
            onClick={() => void handleLogout()}
          >
            <LogOut size={15} />
            <span>Sign out</span>
          </button>
        </div>
      </aside>

      <div className="admin-workspace">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-btn desktop-toggle-btn"
              onClick={() => setDesktopOpen((prev) => !prev)}
              aria-label="Toggle sidebar"
            >
              <Menu size={16} />
            </button>
            <button
              type="button"
              className="icon-btn mobile-toggle-btn"
              onClick={() => setMobileOpen(true)}
              aria-label="Open menu"
            >
              <Menu size={16} />
            </button>
            <div className="topbar-crumb">
              <span>{breadcrumb[0]}</span>
              <span>/</span>
              <strong>{breadcrumb[1]}</strong>
            </div>
          </div>

          <div className="topbar-right">
            <a href="/workspace" className="btn btn-secondary btn-sm">
              Workspace
            </a>
          </div>
        </header>

        <main className="admin-main">
          {route.name === 'overview' && (
            <OverviewPage userMode={userMode} onNavigate={navigate} />
          )}
          {route.name === 'users' && <UsersPage userMode={userMode} onNavigate={navigate} />}
          {route.name === 'user-new' && (
            <CreateUserPage actor={currentUser} userMode={userMode} onNavigate={navigate} />
          )}
          {route.name === 'user-detail' && (
            <UserDetailPage
              actor={currentUser}
              userMode={userMode}
              userId={route.userId}
              onNavigate={navigate}
            />
          )}
          {route.name === 'agents' && <AgentsPage />}
          {route.name === 'gateways' && (
            <GatewaysPage actor={currentUser} onNavigate={navigate} />
          )}
          {route.name === 'gateway-new' && (
            <CreateGatewayPage actor={currentUser} onNavigate={navigate} />
          )}
          {route.name === 'governance' &&
            (GovernanceExtension && userMode === 'workspace' ? (
              <GovernanceExtension
                actorRole={currentUser.role}
                ownerRoleCode={ROLE_CODE.OWNER}
                formatEpoch={formatEpoch}
              />
            ) : (
              <OverviewPage userMode={userMode} onNavigate={navigate} />
            ))}
          {route.name === 'sessions' &&
            (userMode === 'workspace' ? (
              <OverviewPage userMode={userMode} onNavigate={navigate} />
            ) : (
              <SessionsPage actor={currentUser} />
            ))}
          {route.name === 'audit-logs' && <AuditLogsPage />}
        </main>
      </div>
    </div>
  );
}

function SetupPage({ onComplete }: { onComplete: (user: OssUser) => void }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password !== confirm) {
      setError('Password confirmation does not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await ossAdminApi.setupOwner({ name, email, password });
      onComplete(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Setup failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-wrap">
      <form className="login-form form-stack" onSubmit={handleSubmit}>
        <div>
          <h1 className="login-heading">Initialize Owner</h1>
          <p className="login-sub">
            Create the primary Owner account. Additional users can be assigned Co-Admin or Member.
          </p>
        </div>
        {error && <div className="notice notice-err">{error}</div>}
        <div className="field">
          <label htmlFor="setup-name">Name</label>
          <input
            id="setup-name"
            className="input"
            required
            minLength={2}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Your name"
          />
        </div>
        <div className="field">
          <label htmlFor="setup-email">Email</label>
          <input
            id="setup-email"
            className="input"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="owner@company.com"
          />
        </div>
        <div className="field">
          <label htmlFor="setup-password">Password</label>
          <PasswordInput
            id="setup-password"
            required
            minLength={8}
            value={password}
            onChange={setPassword}
            placeholder="Minimum 8 characters"
          />
        </div>
        <div className="field">
          <label htmlFor="setup-confirm">Confirm password</label>
          <PasswordInput
            id="setup-confirm"
            required
            minLength={8}
            value={confirm}
            onChange={setConfirm}
          />
        </div>
        <button type="submit" className="btn btn-primary btn-full" disabled={submitting}>
          {submitting ? 'Creating account...' : 'Create Owner Account'}
        </button>
      </form>
    </div>
  );
}

function LoginPage({ onSuccess }: { onSuccess: (user: OssUser) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const res = await ossAdminApi.login({ email, password });
      onSuccess(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-wrap">
      <form className="login-form form-stack" onSubmit={handleSubmit}>
        <div>
          <h1 className="login-heading">User Admin</h1>
          <p className="login-sub">Sign in with an Owner or Co-Admin account.</p>
        </div>
        {error && <div className="notice notice-err">{error}</div>}
        <div className="field">
          <label htmlFor="login-email">Email</label>
          <input
            id="login-email"
            className="input"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="owner@company.com"
          />
        </div>
        <div className="field">
          <label htmlFor="login-password">Password</label>
          <PasswordInput
            id="login-password"
            required
            value={password}
            onChange={setPassword}
          />
        </div>
        <button type="submit" className="btn btn-primary btn-full" disabled={submitting}>
          {submitting ? 'Signing in...' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}

function OverviewPage({
  userMode,
  onNavigate
}: {
  userMode: 'oss' | 'workspace';
  onNavigate: (to: string) => void;
}) {
  const [overview, setOverview] = useState<OssOverview | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const data = await ossAdminApi.getOverview();
      setOverview(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load overview.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
    return (
      <div className="page-container">
        <div className="notice notice-err">{error}</div>
      </div>
    );
  }
  if (!overview) {
    return (
      <div className="page-container muted">Loading dashboard...</div>
    );
  }

  return (
    <div className="page-container">
      <div className="page-head">
        <div>
          <h2 className="page-title">User Overview</h2>
          <p className="page-desc">Active accounts, role breakdown, and recent activity.</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
          <RefreshCw size={14} />
          Refresh
        </button>
      </div>

      <div className="stats-row">
        <div className="stat-box">
          <span className="stat-label">Total Users</span>
          <span className="stat-value">{overview.total_users}</span>
        </div>
        <div className="stat-box">
          <span className="stat-label">Active Accounts</span>
          <span className="stat-value">{overview.active_users}</span>
        </div>
        <div className="stat-box">
          <span className="stat-label">Suspended</span>
          <span className="stat-value">{overview.suspended_users}</span>
        </div>
        {userMode !== 'workspace' && (
          <div className="stat-box">
            <span className="stat-label">Active Sessions</span>
            <span className="stat-value">{overview.active_sessions}</span>
          </div>
        )}
      </div>

      <div className="overview-grid">
        <section className="panel">
          <div className="panel-head">
            <h3 className="panel-title">Roles</h3>
            <AdminLink to="/admin/users" onNavigate={onNavigate} className="text-btn">
              Manage users
            </AdminLink>
          </div>
          <div className="panel-body">
            <div className="kv-list">
              <div className="kv-row">
                <span className="muted">Owner</span>
                <span>{overview.owners}</span>
              </div>
              <div className="kv-row">
                <span className="muted">Co-Admin</span>
                <span>{overview.coadmins}</span>
              </div>
              <div className="kv-row">
                <span className="muted">Member</span>
                <span>{overview.members}</span>
              </div>
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h3 className="panel-title">Recent Activity</h3>
            <AdminLink to="/admin/audit-logs" onNavigate={onNavigate} className="text-btn">
              View all
            </AdminLink>
          </div>
          <div className="panel-body" style={{ padding: 0 }}>
            {overview.recent_logs.length === 0 ? (
              <div className="empty-cell">No activity recorded yet.</div>
            ) : (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Event</th>
                      <th>Actor</th>
                      <th>Details</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.recent_logs.map((log) => (
                      <tr key={log.id}>
                        <td>{ACTION_LABELS[log.action] || log.action}</td>
                        <td className="muted">{log.actor_email || 'System'}</td>
                        <td className="muted">{formatAuditDetails(log.metadata)}</td>
                        <td className="muted">{formatEpoch(log.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function UsersPage({
  userMode,
  onNavigate
}: {
  userMode: 'oss' | 'workspace';
  onNavigate: (to: string) => void;
}) {
  const [users, setUsers] = useState<OssUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [page, setPage] = useState(1);
  const pageSize = 10;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await ossAdminApi.listUsers();
      setUsers(res.users);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load users.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter((u) => {
      if (roleFilter !== 'all' && String(u.role) !== roleFilter) return false;
      if (statusFilter !== 'all' && String(u.status) !== statusFilter) return false;
      if (q && !u.name.toLowerCase().includes(q) && !u.email.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [users, search, roleFilter, statusFilter]);

  useEffect(() => {
    setPage(1);
  }, [search, roleFilter, statusFilter]);

  const pagedUsers = useMemo(
    () => filtered.slice((page - 1) * pageSize, page * pageSize),
    [filtered, page]
  );

  return (
    <div className="page-container">
      <div className="page-head">
        <div>
          <h2 className="page-title">Users</h2>
          <p className="page-desc">
            Manage workspace members, co-admin delegation, and account status.
          </p>
        </div>
        <AdminLink to="/admin/users/new" onNavigate={onNavigate} className="btn btn-primary">
          <Plus size={15} />
          {userMode === 'workspace' ? 'Invite Member' : 'Add User'}
        </AdminLink>
      </div>

      {error && (
        <div className="notice notice-err" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      <section className="panel">
        <div className="panel-head">
          <div className="toolbar">
            <input
              className="input"
              placeholder="Search name or email..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              className="select"
              aria-label="Filter by role"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value)}
            >
              <option value="all">All roles</option>
              <option value={String(ROLE_CODE.OWNER)}>Owner</option>
              <option value={String(ROLE_CODE.COADMIN)}>Co-Admin</option>
              <option value={String(ROLE_CODE.MEMBER)}>Member</option>
            </select>
            <select
              className="select"
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">All statuses</option>
              <option value={String(USER_STATUS.ACTIVE)}>Active</option>
              <option value={String(USER_STATUS.SUSPENDED)}>Suspended</option>
            </select>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
            <RefreshCw size={14} />
            Refresh
          </button>
        </div>

        <div className="panel-body" style={{ padding: 0 }}>
          {loading ? (
            <div className="empty-cell">Loading users...</div>
          ) : filtered.length === 0 ? (
            <div className="empty-cell">No users match the current filter.</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Role</th>
                    <th>Status</th>
                    <th>Created</th>
                    <th style={{ textAlign: 'right' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedUsers.map((u) => (
                    <tr key={u.id}>
                      <td>
                        <div className="account-cell">
                          <div className="avatar-chip">
                            {(u.name?.[0] || u.email?.[0] || 'U').toUpperCase()}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 500 }}>{u.name}</div>
                            <div className="muted" style={{ fontSize: 12 }}>
                              {u.email}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <RoleTag role={u.role} />
                      </td>
                      <td>
                        <StatusText status={u.status} />
                      </td>
                      <td className="muted">{formatEpoch(u.created_at)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <AdminLink
                          to={`/admin/users/${encodeURIComponent(u.id)}`}
                          onNavigate={onNavigate}
                          className="text-btn"
                        >
                          Manage
                        </AdminLink>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <PaginationBar
            total={filtered.length}
            page={page}
            pageSize={pageSize}
            onPageChange={setPage}
          />
        </div>
      </section>
    </div>
  );
}

function CreateUserPage({
  actor,
  userMode,
  onNavigate
}: {
  actor: OssUser;
  userMode: 'oss' | 'workspace';
  onNavigate: (to: string) => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<OssRoleCode>(ROLE_CODE.MEMBER);
  const [submitting, setSubmitting] = useState(false);
  const [inviteUrl, setInviteUrl] = useState('');
  const [createdUser, setCreatedUser] = useState<OssUser | null>(null);
  const [emailStatus, setEmailStatus] = useState<{ sent: boolean; message: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const isOwner = actor.role === ROLE_CODE.OWNER;
  const isWorkspaceMode = userMode === 'workspace';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setInviteUrl('');
    setCreatedUser(null);
    setEmailStatus(null);
    setSubmitting(true);
    try {
      const res = await ossAdminApi.createUser(
        isWorkspaceMode ? { email, role } : { name, email, password, role }
      );
      if (res.invite_url) {
        setInviteUrl(res.invite_url);
        setEmailStatus(
          res.email_sent
            ? { sent: true, message: `Invitation email sent to ${email}.` }
            : {
                sent: false,
                message:
                  res.email_error || 'Invite link created (SMTP not configured; share link manually).'
              }
        );
        return;
      }
      if (res.user) {
        setCreatedUser(res.user);
        setEmailStatus(
          res.email_sent
            ? { sent: true, message: `${email} added and notification email sent.` }
            : {
                sent: false,
                message: res.email_error
                  ? `${email} added, but email failed: ${res.email_error}`
                  : `${email} added to workspace (SMTP email not sent).`
              }
        );
        return;
      }
      onNavigate('/admin/users');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add user.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyInvite = () => {
    if (!inviteUrl) return;
    navigator.clipboard?.writeText(inviteUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div className="page-container-narrow">
      <div className="page-head">
        <div>
          <h2 className="page-title">{isWorkspaceMode ? 'Invite Member' : 'Add User'}</h2>
          <p className="page-desc">
            {isWorkspaceMode
              ? 'Add an existing user to this workspace or generate an invite link for a new teammate.'
              : 'Create a new Co-Admin or Member account.'}
          </p>
        </div>
        <AdminLink to="/admin/users" onNavigate={onNavigate} className="btn btn-secondary btn-sm">
          <ArrowLeft size={14} />
          Back to Users
        </AdminLink>
      </div>

      <section className="panel">
        <div className="panel-body">
          {inviteUrl ? (
            <div className="form-stack">
              <div className={`notice ${emailStatus?.sent ? 'notice-ok' : 'notice-err'}`}>
                {emailStatus?.message || `Invite link created for ${email}.`}
              </div>
              <div className="field">
                <label htmlFor="invite-link-out">Invite link</label>
                <input id="invite-link-out" className="input mono" readOnly value={inviteUrl} />
              </div>
              <div className="form-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setInviteUrl('');
                    setEmail('');
                    setEmailStatus(null);
                  }}
                >
                  Invite Another
                </button>
                <button type="button" className="btn btn-primary" onClick={handleCopyInvite}>
                  {copied ? 'Copied' : 'Copy Invite Link'}
                </button>
              </div>
            </div>
          ) : createdUser ? (
            <div className="form-stack">
              <div className={`notice ${emailStatus?.sent ? 'notice-ok' : 'notice-err'}`}>
                {emailStatus?.message || `${createdUser.email} added.`}
              </div>
              <div className="form-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setCreatedUser(null);
                    setEmail('');
                    setName('');
                    setPassword('');
                    setEmailStatus(null);
                  }}
                >
                  {isWorkspaceMode ? 'Invite Another' : 'Add Another'}
                </button>
                <AdminLink
                  to={`/admin/users/${encodeURIComponent(createdUser.id)}`}
                  onNavigate={onNavigate}
                  className="btn btn-primary"
                >
                  View Member
                </AdminLink>
              </div>
            </div>
          ) : (
            <form className="form-stack" onSubmit={handleSubmit}>
              {error && <div className="notice notice-err">{error}</div>}
              {emailStatus && (
                <div className={`notice ${emailStatus.sent ? 'notice-ok' : ''}`}>
                  {emailStatus.message}
                </div>
              )}
              {!isWorkspaceMode && (
                <div className="field">
                  <label htmlFor="create-name">Full name</label>
                  <input
                    id="create-name"
                    className="input"
                    required
                    minLength={2}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Jane Doe"
                  />
                </div>
              )}
              <div className="field">
                <label htmlFor="create-email">Email address</label>
                <input
                  id="create-email"
                  className="input"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="teammate@company.com"
                />
                {isWorkspaceMode && (
                  <span className="field-hint">
                    If this email already has an account, they will be added to this workspace
                    immediately without affecting their other workspaces.
                  </span>
                )}
              </div>
              {!isWorkspaceMode && (
                <div className="field">
                  <label htmlFor="create-password">Temporary password</label>
                  <PasswordInput
                    id="create-password"
                    required
                    minLength={8}
                    value={password}
                    onChange={setPassword}
                    placeholder="Minimum 8 characters"
                  />
                </div>
              )}
              <div className="field">
                <label htmlFor="create-role">Role</label>
                <select
                  id="create-role"
                  className="select"
                  value={String(role)}
                  onChange={(e) => setRole(Number(e.target.value) as OssRoleCode)}
                  disabled={!isOwner}
                >
                  {isOwner && <option value={String(ROLE_CODE.COADMIN)}>Co-Admin</option>}
                  <option value={String(ROLE_CODE.MEMBER)}>Member</option>
                </select>
                <span className="field-hint">
                  {role === ROLE_CODE.COADMIN
                    ? 'Co-Admins can manage Member accounts and view audit logs, but cannot modify the Owner or promote users.'
                    : 'Members can use the workspace and active gateways without access to User Admin.'}
                </span>
              </div>
              <div className="form-footer">
                <AdminLink to="/admin/users" onNavigate={onNavigate} className="btn btn-secondary">
                  Cancel
                </AdminLink>
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting
                    ? isWorkspaceMode
                      ? 'Sending invite...'
                      : 'Creating...'
                    : isWorkspaceMode
                      ? 'Invite Member'
                      : 'Create User'}
                </button>
              </div>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}

function UserDetailPage({
  actor,
  userMode,
  userId,
  onNavigate
}: {
  actor: OssUser;
  userMode: 'oss' | 'workspace';
  userId: string;
  onNavigate: (to: string) => void;
}) {
  const [user, setUser] = useState<OssUser | null>(null);
  const [sessions, setSessions] = useState<OssSession[]>([]);
  const [name, setName] = useState('');
  const [role, setRole] = useState<OssRoleCode>(ROLE_CODE.MEMBER);
  const [status, setStatus] = useState<OssUserStatusCode>(USER_STATUS.ACTIVE);
  const [newPassword, setNewPassword] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resendingInvite, setResendingInvite] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await ossAdminApi.getUser(userId);
      setUser(res.user);
      setSessions(res.sessions);
      setName(res.user.name);
      setRole(res.user.role);
      setStatus(res.user.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load user.');
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) return <div className="page-container muted">Loading user...</div>;
  if (!user) {
    return (
      <div className="page-container">
        <div className="panel">
          <div className="panel-body form-stack">
            <div className="notice notice-err">{error || 'User not found.'}</div>
            <div>
              <AdminLink
                to="/admin/users"
                onNavigate={onNavigate}
                className="btn btn-secondary btn-sm"
              >
                <ArrowLeft size={14} />
                Back to Users
              </AdminLink>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const editable = canActorManageUser(actor, user);
  const isOwner = actor.role === ROLE_CODE.OWNER;
  const isWorkspaceMode = userMode === 'workspace';

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setSaving(true);
    try {
      const payload: { name?: string; status?: OssUserStatusCode; role?: OssRoleCode } =
        isWorkspaceMode ? { role } : { name, status };
      if (!isWorkspaceMode && isOwner) payload.role = role;
      const res = await ossAdminApi.updateUser(user.id, payload);
      setUser(res.user);
      setMessage(isWorkspaceMode ? 'Workspace role updated.' : 'Account changes saved.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update user.');
    } finally {
      setSaving(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMessage('');
    setSaving(true);
    try {
      await ossAdminApi.resetPassword(user.id, newPassword);
      setNewPassword('');
      setMessage('Password reset and active sessions revoked.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset password.');
    } finally {
      setSaving(false);
    }
  };

  const handleResendInvite = async () => {
    setError('');
    setMessage('');
    setResendingInvite(true);
    try {
      const res = await ossAdminApi.resendInvite(user.id);
      if (res.email_sent) {
        setMessage(`Notification email sent to ${res.email}.`);
      } else {
        setError(res.email_error || 'Failed to send notification email.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send notification email.');
    } finally {
      setResendingInvite(false);
    }
  };

  const handleDelete = async () => {
    setError('');
    setSaving(true);
    try {
      await ossAdminApi.deleteUser(user.id);
      onNavigate('/admin/users');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete user.');
      setSaving(false);
    }
  };

  return (
    <div className="page-container">
      <div className="page-head">
        <div>
          <h2 className="page-title">{user.name}</h2>
          <p className="page-desc">{user.email}</p>
        </div>
        <div className="inline-actions">
          {editable && user.id !== actor.id && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={resendingInvite}
              onClick={() => void handleResendInvite()}
            >
              {resendingInvite ? 'Sending...' : 'Resend Invite Email'}
            </button>
          )}
          <AdminLink to="/admin/users" onNavigate={onNavigate} className="btn btn-secondary btn-sm">
            <ArrowLeft size={14} />
            Back to Users
          </AdminLink>
        </div>
      </div>

      {error && (
        <div className="notice notice-err" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}
      {message && (
        <div className="notice notice-ok" style={{ marginBottom: 14 }}>
          {message}
        </div>
      )}

      <div className={isWorkspaceMode ? 'page-container-narrow' : 'detail-grid'}>
        <section className="panel">
          <div className="panel-head">
            <h3 className="panel-title">
              {isWorkspaceMode ? 'Workspace Membership' : 'Account Settings'}
            </h3>
            <div className="inline-actions">
              <RoleTag role={user.role} />
              <StatusText status={user.status} />
            </div>
          </div>
          <div className="panel-body">
            <form className="form-stack" onSubmit={handleSave}>
              {!isWorkspaceMode && (
                <div className="field">
                  <label htmlFor="detail-name">Name</label>
                  <input
                    id="detail-name"
                    className="input"
                    value={name}
                    disabled={!editable}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
              )}
              <div className="field">
                <label htmlFor="detail-role">Role</label>
                <select
                  id="detail-role"
                  className="select"
                  value={String(role)}
                  disabled={!editable || !isOwner}
                  onChange={(e) => setRole(Number(e.target.value) as OssRoleCode)}
                >
                  {user.role === ROLE_CODE.OWNER && (
                    <option value={String(ROLE_CODE.OWNER)}>Owner</option>
                  )}
                  <option value={String(ROLE_CODE.COADMIN)}>Co-Admin</option>
                  <option value={String(ROLE_CODE.MEMBER)}>Member</option>
                </select>
              </div>
              {!isWorkspaceMode && (
                <div className="field">
                  <label htmlFor="detail-status">Status</label>
                  <select
                    id="detail-status"
                    className="select"
                    value={String(status)}
                    disabled={!editable}
                    onChange={(e) => setStatus(Number(e.target.value) as OssUserStatusCode)}
                  >
                    <option value={String(USER_STATUS.ACTIVE)}>Active</option>
                    <option value={String(USER_STATUS.SUSPENDED)}>Suspended</option>
                  </select>
                </div>
              )}
              <div className="kv-list">
                <div className="kv-row">
                  <span className="muted">{isWorkspaceMode ? 'Joined workspace' : 'Created'}</span>
                  <span>{formatEpoch(user.created_at)}</span>
                </div>
                {!isWorkspaceMode && (
                  <div className="kv-row">
                    <span className="muted">Last login</span>
                    <span>{formatEpoch(user.last_login_at)}</span>
                  </div>
                )}
              </div>
              {editable ? (
                <>
                  {isWorkspaceMode && (
                    <span className="field-hint">
                      Removing a member only revokes their access to this workspace. Their global
                      account and other workspaces are untouched.
                    </span>
                  )}
                  <div className="form-footer" style={{ justifyContent: 'space-between' }}>
                    {confirmDelete ? (
                      <div className="inline-actions">
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={saving}
                          onClick={() => void handleDelete()}
                        >
                          {isWorkspaceMode ? 'Confirm Remove' : 'Confirm Delete'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => setConfirmDelete(false)}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2 size={14} />
                        {isWorkspaceMode ? 'Remove from Workspace' : 'Delete'}
                      </button>
                    )}
                    <button type="submit" className="btn btn-primary" disabled={saving}>
                      Save Changes
                    </button>
                  </div>
                </>
              ) : (
                <div className="notice">
                  This account is protected under your current role permissions.
                </div>
              )}
            </form>
          </div>
        </section>

        {!isWorkspaceMode && (
          <div className="form-stack">
            <section className="panel">
              <div className="panel-head">
                <h3 className="panel-title">Reset Password</h3>
              </div>
              <div className="panel-body">
                {editable ? (
                  <form className="form-stack" onSubmit={handleResetPassword}>
                    <div className="field">
                      <label htmlFor="reset-password">New password</label>
                      <PasswordInput
                        id="reset-password"
                        required
                        minLength={8}
                        value={newPassword}
                        onChange={setNewPassword}
                        placeholder="Minimum 8 characters"
                      />
                    </div>
                    <div>
                      <button type="submit" className="btn btn-primary" disabled={saving}>
                        Reset Password
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="muted">Password reset is restricted for this account.</div>
                )}
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <h3 className="panel-title">Active Sessions ({sessions.length})</h3>
              </div>
              <div className="panel-body" style={{ padding: 0 }}>
                {sessions.length === 0 ? (
                  <div className="empty-cell">No active sessions for this user.</div>
                ) : (
                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>IP</th>
                          <th>Created</th>
                          <th>Expires</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sessions.map((s) => (
                          <tr key={s.id}>
                            <td className="mono">{s.ip_address || '-'}</td>
                            <td className="muted">{formatEpoch(s.created_at)}</td>
                            <td className="muted">{formatEpoch(s.expires_at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

const PROVIDER_OPTIONS: Array<{
  id: string;
  label: string;
  hint: string;
  baseUrl: string;
  model: string;
}> = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    hint: 'Multi-model gateway',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-3.7-sonnet'
  },
  {
    id: 'openai',
    label: 'OpenAI',
    hint: 'GPT-4o / o3 models',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o'
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    hint: 'Claude models',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-3-7-sonnet-20250219'
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    hint: 'Gemini OpenAI API',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-pro'
  },
  {
    id: 'custom',
    label: 'Custom Endpoint',
    hint: 'OpenAI-compatible',
    baseUrl: '',
    model: ''
  }
];

const PROVIDER_DEFAULTS: Record<string, { baseUrl: string; model: string }> = Object.fromEntries(
  PROVIDER_OPTIONS.map((p) => [p.id, { baseUrl: p.baseUrl, model: p.model }])
);

function formatTokenCount(n: number): string {
  if (!n || n <= 0) return 'Unlimited';
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M`;
  if (n >= 1_000) return `${Number((n / 1_000).toFixed(1))}K`;
  return String(n);
}

function formatGatewayQuotaSummary(gw: OssGateway): string {
  if (gw.reset_period === 'rolling') {
    const parts: string[] = [];
    if (gw.window_5h_max_tokens > 0) parts.push(`5h: ${formatTokenCount(gw.window_5h_max_tokens)}`);
    if (gw.weekly_max_tokens > 0) parts.push(`7d: ${formatTokenCount(gw.weekly_max_tokens)}`);
    if (gw.max_tokens_per_user > 0) parts.push(`30d: ${formatTokenCount(gw.max_tokens_per_user)}`);
    return parts.length > 0 ? parts.join(' · ') : 'Unlimited';
  }
  if (!gw.max_tokens_per_user || gw.max_tokens_per_user <= 0) return 'Unlimited';
  const label =
    gw.reset_period === 'monthly'
      ? 'Monthly'
      : gw.reset_period === 'daily'
        ? 'Daily'
        : 'Total';
  return `${label}: ${formatTokenCount(gw.max_tokens_per_user)}`;
}

function GatewaysPage({
  actor,
  onNavigate
}: {
  actor: OssUser;
  onNavigate: (to: string) => void;
}) {
  const [gateways, setGateways] = useState<OssGateway[]>([]);
  const [loading, setLoading] = useState(true);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [editingQuotaGw, setEditingQuotaGw] = useState<OssGateway | null>(null);
  const [editResetPeriod, setEditResetPeriod] = useState<OssGatewayResetPeriod>('rolling');
  const [edit5hMax, setEdit5hMax] = useState('0');
  const [edit7dMax, setEdit7dMax] = useState('0');
  const [editMaxTokens, setEditMaxTokens] = useState('0');
  const [savingQuota, setSavingQuota] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const isOwner = actor.role === ROLE_CODE.OWNER;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await ossAdminApi.listGateways();
      setGateways(res.gateways);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load gateways.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggleStatus = async (gw: OssGateway) => {
    setError('');
    setMessage('');
    try {
      const nextStatus =
        gw.status === GATEWAY_STATUS.ACTIVE ? GATEWAY_STATUS.DISABLED : GATEWAY_STATUS.ACTIVE;
      await ossAdminApi.updateGateway(gw.id, { status: nextStatus });
      setMessage(
        nextStatus === GATEWAY_STATUS.ACTIVE
          ? `${gw.name} enabled in workspace.`
          : `${gw.name} disabled in workspace.`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update gateway.');
    }
  };

  const handleSetDefault = async (gw: OssGateway) => {
    setError('');
    setMessage('');
    try {
      await ossAdminApi.updateGateway(gw.id, { is_default: 1 });
      setMessage(`${gw.name} set as default workspace gateway.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to set default gateway.');
    }
  };

  const handleDelete = async (gw: OssGateway) => {
    setError('');
    setMessage('');
    try {
      await ossAdminApi.deleteGateway(gw.id);
      setConfirmRemoveId(null);
      setMessage(`${gw.name} removed from workspace.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove gateway.');
    }
  };

  const openQuotaEditor = (gw: OssGateway) => {
    setEditingQuotaGw(gw);
    setEditResetPeriod(gw.reset_period || (gw.source_type === GATEWAY_SOURCE.PLATFORM ? 'monthly' : 'rolling'));
    setEdit5hMax(String(gw.window_5h_max_tokens || 0));
    setEdit7dMax(String(gw.weekly_max_tokens || 0));
    setEditMaxTokens(String(gw.max_tokens_per_user || 0));
    setError('');
    setMessage('');
  };

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingQuotaGw) return;
    setSavingQuota(true);
    setError('');
    setMessage('');
    try {
      await ossAdminApi.updateGateway(editingQuotaGw.id, {
        reset_period: editResetPeriod,
        window_5h_max_tokens: editResetPeriod === 'rolling' ? Number(edit5hMax) || 0 : 0,
        weekly_max_tokens: editResetPeriod === 'rolling' ? Number(edit7dMax) || 0 : 0,
        max_tokens_per_user: Number(editMaxTokens) || 0
      });
      setMessage(`Token quota updated for ${editingQuotaGw.name}.`);
      setEditingQuotaGw(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update token quota.');
    } finally {
      setSavingQuota(false);
    }
  };

  return (
    <div className="page-container">
      <div className="page-head">
        <div>
          <h2 className="page-title">AI Gateways</h2>
          <p className="page-desc">
            Custom or platform gateways synced directly to the active workspace.
          </p>
        </div>
        <div className="toolbar">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
            <RefreshCw size={14} />
            Refresh
          </button>
          {isOwner && (
            <AdminLink to="/admin/gateways/new" onNavigate={onNavigate} className="btn btn-primary">
              <Plus size={15} />
              Add Gateway
            </AdminLink>
          )}
        </div>
      </div>

      {error && (
        <div className="notice notice-err" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}
      {message && (
        <div className="notice notice-ok" style={{ marginBottom: 14 }}>
          {message}
        </div>
      )}

      {isOwner && editingQuotaGw && (
        <section className="panel" style={{ marginBottom: 18 }}>
          <div className="panel-head">
            <h3 className="panel-title">Edit Token Quota: {editingQuotaGw.name}</h3>
          </div>
          <div className="panel-body">
            <form className="form-stack" onSubmit={handleSaveQuota}>
              <div className="form-grid-2">
                <div className="field">
                  <label htmlFor="edit-gw-reset">Token Reset Schedule</label>
                  <select
                    id="edit-gw-reset"
                    className="select"
                    value={editResetPeriod}
                    onChange={(e) => setEditResetPeriod(e.target.value as OssGatewayResetPeriod)}
                  >
                    <option value="rolling">Rolling Windows (5h / 7d / 30d)</option>
                    <option value="monthly">Monthly (1st of each month)</option>
                    <option value="daily">Daily (00:00 UTC)</option>
                    <option value="manual">Manual reset only</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="edit-gw-max">
                    {editResetPeriod === 'monthly'
                      ? 'Monthly Limit (tokens, 0 = unlimited)'
                      : editResetPeriod === 'daily'
                        ? 'Daily Limit (tokens, 0 = unlimited)'
                        : editResetPeriod === 'manual'
                          ? 'Total Token Limit (tokens, 0 = unlimited)'
                          : '30-Day Rolling Limit (tokens, 0 = unlimited)'}
                  </label>
                  <input
                    id="edit-gw-max"
                    className="input"
                    type="number"
                    min={0}
                    value={editMaxTokens}
                    onChange={(e) => setEditMaxTokens(e.target.value)}
                  />
                </div>
              </div>
              {editResetPeriod === 'rolling' && (
                <div className="form-grid-2">
                  <div className="field">
                    <label htmlFor="edit-gw-5h">5-Hour Rolling Limit (tokens, 0 = unlimited)</label>
                    <input
                      id="edit-gw-5h"
                      className="input"
                      type="number"
                      min={0}
                      value={edit5hMax}
                      onChange={(e) => setEdit5hMax(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="edit-gw-7d">7-Day Rolling Limit (tokens, 0 = unlimited)</label>
                    <input
                      id="edit-gw-7d"
                      className="input"
                      type="number"
                      min={0}
                      value={edit7dMax}
                      onChange={(e) => setEdit7dMax(e.target.value)}
                    />
                  </div>
                </div>
              )}
              <div className="form-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setEditingQuotaGw(null)}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={savingQuota}>
                  {savingQuota ? 'Saving...' : 'Save Quota'}
                </button>
              </div>
            </form>
          </div>
        </section>
      )}

      <section className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head">
          <h3 className="panel-title">Workspace Gateways ({gateways.length})</h3>
        </div>
        <div className="panel-body" style={{ padding: 0 }}>
          {loading ? (
            <div className="empty-cell">Loading gateways...</div>
          ) : gateways.length === 0 ? (
            <div className="empty-cell">
              No gateways configured yet. Add a custom gateway or enable a platform gateway below.
            </div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Gateway</th>
                    <th>Source</th>
                    <th>Model</th>
                    <th>Token Limit</th>
                    <th>Key</th>
                    <th>Status</th>
                    {isOwner && <th style={{ textAlign: 'right' }}>Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {gateways.map((gw) => (
                    <tr key={gw.id}>
                      <td>
                        <div style={{ fontWeight: 500 }}>
                          {gw.name}{' '}
                          {gw.is_default === 1 && <span className="role-tag role-owner">Default</span>}
                        </div>
                        <div className="mono muted">{gw.base_url}</div>
                      </td>
                      <td>
                        <span
                          className={`role-tag ${
                            gw.source_type === GATEWAY_SOURCE.PLATFORM ? 'role-coadmin' : ''
                          }`}
                        >
                          {gw.source_type === GATEWAY_SOURCE.PLATFORM ? 'Platform' : 'Custom'}
                        </span>
                      </td>
                      <td>
                        <div>{gw.provider}</div>
                        <div className="mono muted">{gw.model}</div>
                      </td>
                      <td className="mono muted">{formatGatewayQuotaSummary(gw)}</td>
                      <td className="mono muted">
                        {gw.source_type === GATEWAY_SOURCE.PLATFORM
                          ? 'Managed'
                          : gw.api_key_masked || 'None'}
                      </td>
                      <td>
                        <span
                          className={`status-text ${
                            gw.status === GATEWAY_STATUS.ACTIVE ? 'status-ok' : 'status-err'
                          }`}
                        >
                          {gw.status === GATEWAY_STATUS.ACTIVE ? 'Active' : 'Disabled'}
                        </span>
                      </td>
                      {isOwner && (
                        <td style={{ textAlign: 'right' }}>
                          {confirmRemoveId === gw.id ? (
                            <div className="inline-actions" style={{ justifyContent: 'flex-end' }}>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                onClick={() => void handleDelete(gw)}
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => setConfirmRemoveId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div className="inline-actions" style={{ justifyContent: 'flex-end' }}>
                              {gw.is_default === 0 && gw.status === GATEWAY_STATUS.ACTIVE && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => void handleSetDefault(gw)}
                                >
                                  Set Default
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => openQuotaEditor(gw)}
                              >
                                Quota
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => void handleToggleStatus(gw)}
                              >
                                {gw.status === GATEWAY_STATUS.ACTIVE ? 'Disable' : 'Enable'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                onClick={() => setConfirmRemoveId(gw.id)}
                              >
                                Remove
                              </button>
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

const MONTHLY_TOKEN_PRESETS: Array<{ label: string; value: string }> = [
  { label: 'Unlimited', value: '0' },
  { label: '500K', value: '500000' },
  { label: '1M', value: '1000000' },
  { label: '5M', value: '5000000' },
  { label: '10M', value: '10000000' }
];

const CUSTOM_RESET_OPTIONS: Array<{
  value: OssGatewayResetPeriod;
  label: string;
  hint: string;
  limitLabel: string;
}> = [
  {
    value: 'rolling',
    label: 'Rolling',
    hint: 'Sliding 5-hour, 7-day, and 30-day usage windows.',
    limitLabel: '30-Day Rolling Limit (tokens per user)'
  },
  {
    value: 'monthly',
    label: 'Monthly',
    hint: 'Resets automatically on the 1st of each month.',
    limitLabel: 'Monthly Limit (tokens per user)'
  },
  {
    value: 'daily',
    label: 'Daily',
    hint: 'Resets automatically every day at 00:00 UTC.',
    limitLabel: 'Daily Limit (tokens per user)'
  },
  {
    value: 'manual',
    label: 'Manual',
    hint: 'Only resets when manually cleared by an admin.',
    limitLabel: 'Total Token Limit (tokens per user)'
  }
];

function CreateGatewayPage({
  actor,
  onNavigate
}: {
  actor: OssUser;
  onNavigate: (to: string) => void;
}) {
  const [sourceMode, setSourceMode] = useState<'platform' | 'custom'>('platform');
  const [platformGateways, setPlatformGateways] = useState<PlatformGatewayOption[]>([]);
  const [existingGatewayIds, setExistingGatewayIds] = useState<Set<string>>(new Set());
  const [loadingPlatforms, setLoadingPlatforms] = useState(true);
  const [selectedPlatform, setSelectedPlatform] = useState<PlatformGatewayOption | null>(null);
  const [name, setName] = useState('');
  const [provider, setProvider] = useState('openrouter');
  const [baseUrl, setBaseUrl] = useState(PROVIDER_DEFAULTS.openrouter.baseUrl);
  const [model, setModel] = useState(PROVIDER_DEFAULTS.openrouter.model);
  const [apiKey, setApiKey] = useState('');
  const [resetPeriod, setResetPeriod] = useState<OssGatewayResetPeriod>('monthly');
  const [window5hMaxTokens, setWindow5hMaxTokens] = useState('0');
  const [weeklyMaxTokens, setWeeklyMaxTokens] = useState('0');
  const [maxTokensPerUser, setMaxTokensPerUser] = useState('0');
  const [isDefault, setIsDefault] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setLoadingPlatforms(true);
    void ossAdminApi
      .listGateways()
      .then((res) => {
        if (!active) return;
        const platforms = res.platform_gateways || [];
        const existing = new Set((res.gateways || []).map((g) => g.id));
        setPlatformGateways(platforms);
        setExistingGatewayIds(existing);
        const firstAvailable = platforms.find((opt) => !existing.has(opt.id)) || null;
        if (firstAvailable) {
          setSelectedPlatform(firstAvailable);
          setSourceMode('platform');
          setResetPeriod('monthly');
        } else if (platforms.length === 0) {
          setSourceMode('custom');
          setResetPeriod('rolling');
        }
      })
      .catch(() => {
        if (active) {
          setSourceMode('custom');
          setResetPeriod('rolling');
        }
      })
      .finally(() => {
        if (active) setLoadingPlatforms(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (actor.role !== ROLE_CODE.OWNER) {
    return (
      <div className="page-container-narrow">
        <div className="notice notice-err">Only Owner can add gateways.</div>
      </div>
    );
  }

  const availablePlatformCount = platformGateways.filter(
    (opt) => !existingGatewayIds.has(opt.id)
  ).length;
  const activeResetOption =
    CUSTOM_RESET_OPTIONS.find((opt) => opt.value === resetPeriod) || CUSTOM_RESET_OPTIONS[0];

  const handleSwitchMode = (mode: 'platform' | 'custom') => {
    setSourceMode(mode);
    setError('');
    if (mode === 'platform' && !selectedPlatform) {
      const firstAvailable = platformGateways.find((opt) => !existingGatewayIds.has(opt.id)) || null;
      setSelectedPlatform(firstAvailable);
    }
  };

  const handleSelectPlatform = (opt: PlatformGatewayOption) => {
    if (existingGatewayIds.has(opt.id)) return;
    setSelectedPlatform(opt);
    setError('');
  };

  const handleProviderChange = (nextProvider: string) => {
    setProvider(nextProvider);
    const preset = PROVIDER_DEFAULTS[nextProvider];
    if (preset) {
      setBaseUrl(preset.baseUrl);
      setModel(preset.model);
    }
    setError('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (sourceMode === 'platform' && !selectedPlatform) {
      setError('Select an available platform model to add.');
      return;
    }
    setSubmitting(true);
    try {
      if (sourceMode === 'platform' && selectedPlatform) {
        await ossAdminApi.createGateway({
          id: selectedPlatform.id,
          name: selectedPlatform.name,
          provider: selectedPlatform.provider,
          source_type: GATEWAY_SOURCE.PLATFORM,
          base_url: selectedPlatform.base_url,
          model: selectedPlatform.model,
          is_default: isDefault ? 1 : 0,
          reset_period: resetPeriod,
          window_5h_max_tokens: resetPeriod === 'rolling' ? Number(window5hMaxTokens) || 0 : 0,
          weekly_max_tokens: resetPeriod === 'rolling' ? Number(weeklyMaxTokens) || 0 : 0,
          max_tokens_per_user: Number(maxTokensPerUser) || 0
        });
      } else {
        await ossAdminApi.createGateway({
          name,
          provider,
          source_type: GATEWAY_SOURCE.CUSTOM,
          base_url: baseUrl,
          model,
          api_key: apiKey,
          is_default: isDefault ? 1 : 0,
          reset_period: resetPeriod,
          window_5h_max_tokens: resetPeriod === 'rolling' ? Number(window5hMaxTokens) || 0 : 0,
          weekly_max_tokens: resetPeriod === 'rolling' ? Number(weeklyMaxTokens) || 0 : 0,
          max_tokens_per_user: Number(maxTokensPerUser) || 0
        });
      }
      onNavigate('/admin/gateways');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create gateway.');
    } finally {
      setSubmitting(false);
    }
  };

  const showQuotaControls =
    sourceMode === 'custom' || (platformGateways.length > 0 && availablePlatformCount > 0);

  return (
    <div className="page-container-narrow">
      <div className="page-head">
        <div>
          <h2 className="page-title">Add Gateway</h2>
          <p className="page-desc">
            Connect your own provider API key or select an available model gateway.
          </p>
        </div>
        <AdminLink
          to="/admin/gateways"
          onNavigate={onNavigate}
          className="btn btn-secondary btn-sm"
        >
          <ArrowLeft size={14} />
          Back to Gateways
        </AdminLink>
      </div>

      <section className="panel">
        <div className="gw-tabs" role="tablist" aria-label="Gateway provider type">
          <button
            type="button"
            role="tab"
            aria-selected={sourceMode === 'platform'}
            className={`gw-tab ${sourceMode === 'platform' ? 'is-active' : ''}`}
            onClick={() => handleSwitchMode('platform')}
          >
            <span>Platform Models</span>
            {platformGateways.length > 0 && (
              <span className="gw-tab-count">{availablePlatformCount}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sourceMode === 'custom'}
            className={`gw-tab ${sourceMode === 'custom' ? 'is-active' : ''}`}
            onClick={() => handleSwitchMode('custom')}
          >
            <span>Custom Provider</span>
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="gw-panel-body">
            {error && <div className="notice notice-err">{error}</div>}

            {sourceMode === 'platform' ? (
              <div className="gw-section">
                <div className="gw-section-head">
                  <h3 className="gw-section-title">Select Platform Model</h3>
                  <p className="gw-section-sub">
                    Managed by the platform. No API key or endpoint configuration needed.
                  </p>
                </div>

                {loadingPlatforms ? (
                  <div className="gw-empty-box">Loading available platform models...</div>
                ) : platformGateways.length === 0 ? (
                  <div className="gw-empty-box">
                    <p style={{ margin: 0 }}>
                      No platform models are enabled for this workspace yet.
                    </p>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleSwitchMode('custom')}
                    >
                      Switch to Custom Provider
                    </button>
                  </div>
                ) : (
                  <div className="gw-platform-list" role="radiogroup" aria-label="Platform models">
                    {platformGateways.map((opt) => {
                      const alreadyAdded = existingGatewayIds.has(opt.id);
                      const isSelected = !alreadyAdded && selectedPlatform?.id === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          disabled={alreadyAdded}
                          className={`gw-platform-option ${isSelected ? 'is-selected' : ''} ${alreadyAdded ? 'is-added' : ''}`}
                          onClick={() => handleSelectPlatform(opt)}
                        >
                          <div className="gw-platform-info">
                            <div className="gw-platform-title-row">
                              <span className="gw-platform-name">{opt.name}</span>
                              <span className="gw-platform-id mono">{opt.model}</span>
                            </div>
                            {opt.description && (
                              <span className="gw-platform-desc">{opt.description}</span>
                            )}
                          </div>
                          <div className="gw-platform-indicator">
                            {alreadyAdded ? (
                              <span className="gw-added-tag">Added</span>
                            ) : (
                              <span className={`gw-radio-circle ${isSelected ? 'is-selected' : ''}`}>
                                {isSelected && <Check size={12} strokeWidth={3} />}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <>
                <div className="gw-section">
                  <div className="gw-section-head">
                    <h3 className="gw-section-title">Provider</h3>
                    <p className="gw-section-sub">
                      Choose an OpenAI-compatible or native API provider.
                    </p>
                  </div>
                  <div className="provider-grid">
                    {PROVIDER_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`provider-card ${provider === opt.id ? 'is-selected' : ''}`}
                        onClick={() => handleProviderChange(opt.id)}
                      >
                        <span className="provider-card-title">{opt.label}</span>
                        <span className="provider-card-sub">{opt.hint}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="gw-divider" />

                <div className="gw-section">
                  <div className="gw-section-head">
                    <h3 className="gw-section-title">Connection & Credentials</h3>
                  </div>
                  <div className="form-grid-2">
                    <div className="field">
                      <label htmlFor="gw-name">Display name</label>
                      <input
                        id="gw-name"
                        className="input"
                        required
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="OpenRouter Production"
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="gw-model">Default model</label>
                      <input
                        id="gw-model"
                        className="input"
                        required
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        placeholder="anthropic/claude-3.7-sonnet"
                      />
                    </div>
                  </div>
                  <div className="field">
                    <label htmlFor="gw-url">Base URL</label>
                    <input
                      id="gw-url"
                      className="input"
                      required
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="https://openrouter.ai/api/v1"
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="gw-key">API key</label>
                    <PasswordInput
                      id="gw-key"
                      value={apiKey}
                      onChange={setApiKey}
                      placeholder="sk-..."
                    />
                    <span className="field-hint">
                      Encrypted with AES-256-GCM at rest and never exposed to workspace members.
                    </span>
                  </div>
                </div>
              </>
            )}

            {showQuotaControls && (
              <>
                <div className="gw-divider" />

                <div className="gw-section">
                  <div className="gw-section-head">
                    <h3 className="gw-section-title">Token Reset & Quota</h3>
                    <p className="gw-section-sub">{activeResetOption.hint}</p>
                  </div>

                  <div className="field">
                    <label>Token Reset Schedule</label>
                    <div className="gw-reset-tabs" role="radiogroup" aria-label="Token Reset Schedule">
                      {CUSTOM_RESET_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={resetPeriod === opt.value}
                          className={`gw-reset-tab ${resetPeriod === opt.value ? 'is-active' : ''}`}
                          onClick={() => setResetPeriod(opt.value)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="field">
                    <label htmlFor="gw-max-tokens">{activeResetOption.limitLabel}</label>
                    <input
                      id="gw-max-tokens"
                      className="input"
                      type="number"
                      min={0}
                      value={maxTokensPerUser}
                      onChange={(e) => setMaxTokensPerUser(e.target.value)}
                      placeholder="0 (unlimited)"
                    />
                    <div className="gw-preset-row">
                      {MONTHLY_TOKEN_PRESETS.map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          className={`gw-preset-btn ${maxTokensPerUser === preset.value ? 'is-active' : ''}`}
                          onClick={() => setMaxTokensPerUser(preset.value)}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {resetPeriod === 'rolling' && (
                    <div className="form-grid-2">
                      <div className="field">
                        <label htmlFor="gw-5h-limit">5-Hour Rolling Limit (tokens, 0 = unlimited)</label>
                        <input
                          id="gw-5h-limit"
                          className="input"
                          type="number"
                          min={0}
                          value={window5hMaxTokens}
                          onChange={(e) => setWindow5hMaxTokens(e.target.value)}
                          placeholder="0 (unlimited)"
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="gw-7d-limit">7-Day Rolling Limit (tokens, 0 = unlimited)</label>
                        <input
                          id="gw-7d-limit"
                          className="input"
                          type="number"
                          min={0}
                          value={weeklyMaxTokens}
                          onChange={(e) => setWeeklyMaxTokens(e.target.value)}
                          placeholder="0 (unlimited)"
                        />
                      </div>
                    </div>
                  )}
                </div>

                <div className="gw-divider" />

                <label className="gw-default-row">
                  <input
                    type="checkbox"
                    checked={isDefault}
                    onChange={(e) => setIsDefault(e.target.checked)}
                  />
                  <span className="gw-check-copy">
                    <span className="gw-check-title">Set as default workspace gateway</span>
                    <span className="gw-check-sub">
                      Workspace agents will route requests to this gateway by default.
                    </span>
                  </span>
                </label>
              </>
            )}
          </div>

          <div className="gw-panel-footer">
            <AdminLink to="/admin/gateways" onNavigate={onNavigate} className="btn btn-secondary">
              Cancel
            </AdminLink>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || (sourceMode === 'platform' && !selectedPlatform)}
            >
              {submitting
                ? 'Saving...'
                : sourceMode === 'platform'
                  ? 'Add Platform Gateway'
                  : 'Save Gateway'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function SessionsPage({ actor }: { actor: OssUser }) {
  const [sessions, setSessions] = useState<OssSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await ossAdminApi.listSessions();
      setSessions(res.sessions);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load sessions.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRevoke = async (sessionId: string) => {
    setError('');
    try {
      await ossAdminApi.revokeSession(sessionId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke session.');
    }
  };

  return (
    <div className="page-container">
      <div className="page-head">
        <div>
          <h2 className="page-title">Sessions</h2>
          <p className="page-desc">Active admin sign-in sessions and manual revocation.</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
          <RefreshCw size={14} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="notice notice-err" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      <section className="panel">
        <div className="panel-body" style={{ padding: 0 }}>
          {loading ? (
            <div className="empty-cell">Loading sessions...</div>
          ) : sessions.length === 0 ? (
            <div className="empty-cell">No active sessions.</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Role</th>
                    <th>IP</th>
                    <th>Created</th>
                    <th>Expires</th>
                    <th style={{ textAlign: 'right' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {sessions.map((s) => {
                    const canRevoke =
                      s.user_id === actor.id ||
                      (actor.role === ROLE_CODE.OWNER && s.user_role !== ROLE_CODE.OWNER);
                    return (
                      <tr key={s.id}>
                        <td>
                          <div style={{ fontWeight: 500 }}>{s.user_name}</div>
                          <div className="muted" style={{ fontSize: 12 }}>
                            {s.user_email}
                          </div>
                        </td>
                        <td>
                          <RoleTag role={s.user_role} />
                        </td>
                        <td className="mono">{s.ip_address || '-'}</td>
                        <td className="muted">{formatEpoch(s.created_at)}</td>
                        <td className="muted">{formatEpoch(s.expires_at)}</td>
                        <td style={{ textAlign: 'right' }}>
                          {canRevoke ? (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => void handleRevoke(s.id)}
                            >
                              Revoke
                            </button>
                          ) : (
                            <span className="muted">Protected</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function AgentsPage() {
  const [agents, setAgents] = useState<
    Array<{ id: string; name: string; model: string; systemPrompt?: string }>
  >([]);
  const [channels, setChannels] = useState<
    Array<{ id: string; name: string; description?: string; agentIds: string[] }>
  >([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [model, setModel] = useState('gpt-4o');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [confirmDeleteAgentId, setConfirmDeleteAgentId] = useState<string | null>(null);
  const [confirmDeleteChannelId, setConfirmDeleteChannelId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await ossAdminApi.getWorkspaceAgentsAndChannels();
      setAgents(Array.isArray(res.agents) ? res.agents : []);
      setChannels(Array.isArray(res.channels) ? res.channels : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load workspace agents.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreateForm = () => {
    setEditingId(null);
    setName('');
    setModel('gpt-4o');
    setSystemPrompt('');
    setShowForm(true);
    setError('');
    setMessage('');
  };

  const openEditForm = (agent: { id: string; name: string; model: string; systemPrompt?: string }) => {
    setEditingId(agent.id);
    setName(agent.name);
    setModel(agent.model || 'gpt-4o');
    setSystemPrompt(agent.systemPrompt || '');
    setShowForm(true);
    setError('');
    setMessage('');
  };

  const handleSaveAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const id =
        editingId ||
        `agent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await ossAdminApi.saveAgent({
        id,
        name: name.trim(),
        model: model.trim() || 'gpt-4o',
        systemPrompt: systemPrompt.trim()
      });
      setShowForm(false);
      setEditingId(null);
      setMessage(editingId ? 'Agent updated.' : 'Agent created.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save agent.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAgent = async (id: string) => {
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await ossAdminApi.deleteAgent(id);
      setConfirmDeleteAgentId(null);
      setMessage('Agent removed from workspace.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove agent.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteChannel = async (id: string) => {
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await ossAdminApi.deleteChannel(id);
      setConfirmDeleteChannelId(null);
      setMessage('Channel removed from workspace.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove channel.');
    } finally {
      setSaving(false);
    }
  };

  const agentNameById = useMemo(
    () => new Map(agents.map((a) => [a.id, a.name])),
    [agents]
  );

  return (
    <div className="page-container">
      <div className="page-head">
        <div>
          <h2 className="page-title">Agents &amp; Channels</h2>
          <p className="page-desc">
            Manage workspace AI employees, model assignments, and team channels.
          </p>
        </div>
        <div className="toolbar">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
            <RefreshCw size={14} />
            Refresh
          </button>
          <button type="button" className="btn btn-primary" onClick={openCreateForm}>
            <Plus size={15} />
            New Agent
          </button>
        </div>
      </div>

      {error && (
        <div className="notice notice-err" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}
      {message && (
        <div className="notice notice-ok" style={{ marginBottom: 14 }}>
          {message}
        </div>
      )}

      {showForm && (
        <section className="panel" style={{ marginBottom: 18 }}>
          <div className="panel-head">
            <h3 className="panel-title">{editingId ? 'Edit Agent' : 'Create Agent'}</h3>
          </div>
          <div className="panel-body">
            <form className="form-stack" onSubmit={handleSaveAgent}>
              <div className="form-grid-2">
                <div className="field">
                  <label htmlFor="agent-name">Name</label>
                  <input
                    id="agent-name"
                    className="input"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Backend Engineer"
                  />
                </div>
                <div className="field">
                  <label htmlFor="agent-model">Model</label>
                  <input
                    id="agent-model"
                    className="input mono"
                    required
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="gpt-4o"
                  />
                </div>
              </div>
              <div className="field">
                <label htmlFor="agent-prompt">System instructions</label>
                <textarea
                  id="agent-prompt"
                  className="input"
                  rows={4}
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  placeholder="Describe this agent's role, responsibilities, and guidelines..."
                />
              </div>
              <div className="form-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setShowForm(false);
                    setEditingId(null);
                  }}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? 'Saving...' : editingId ? 'Save Agent' : 'Create Agent'}
                </button>
              </div>
            </form>
          </div>
        </section>
      )}

      <section className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head">
          <h3 className="panel-title">Agents ({agents.length})</h3>
        </div>
        <div className="panel-body" style={{ padding: 0 }}>
          {loading ? (
            <div className="empty-cell">Loading agents...</div>
          ) : agents.length === 0 ? (
            <div className="empty-cell">No agents configured in this workspace yet.</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>Model</th>
                    <th>Instructions</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {agents.map((a) => (
                    <tr key={a.id}>
                      <td style={{ fontWeight: 500 }}>{a.name}</td>
                      <td className="mono muted">{a.model || '-'}</td>
                      <td className="muted">
                        {a.systemPrompt
                          ? a.systemPrompt.length > 90
                            ? `${a.systemPrompt.slice(0, 90)}...`
                            : a.systemPrompt
                          : '-'}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {confirmDeleteAgentId === a.id ? (
                          <div className="inline-actions" style={{ justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={saving}
                              onClick={() => void handleDeleteAgent(a.id)}
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => setConfirmDeleteAgentId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <div className="inline-actions" style={{ justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => openEditForm(a)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => setConfirmDeleteAgentId(a.id)}
                            >
                              Remove
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3 className="panel-title">Channels ({channels.length})</h3>
        </div>
        <div className="panel-body" style={{ padding: 0 }}>
          {loading ? (
            <div className="empty-cell">Loading channels...</div>
          ) : channels.length === 0 ? (
            <div className="empty-cell">No team channels created in this workspace yet.</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Channel</th>
                    <th>Description</th>
                    <th>Assigned Agents</th>
                    <th style={{ textAlign: 'right' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {channels.map((ch) => (
                    <tr key={ch.id}>
                      <td style={{ fontWeight: 500 }}>#{ch.name}</td>
                      <td className="muted">{ch.description || '-'}</td>
                      <td className="muted">
                        {ch.agentIds.length > 0
                          ? ch.agentIds.map((id) => agentNameById.get(id) || id).join(', ')
                          : 'None'}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {confirmDeleteChannelId === ch.id ? (
                          <div className="inline-actions" style={{ justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={saving}
                              onClick={() => void handleDeleteChannel(ch.id)}
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => setConfirmDeleteChannelId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() => setConfirmDeleteChannelId(ch.id)}
                          >
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function AuditLogsPage() {
  const [logs, setLogs] = useState<OssAuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await ossAdminApi.listAuditLogs(100);
      setLogs(res.logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load audit logs.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="page-container">
      <div className="page-head">
        <div>
          <h2 className="page-title">Audit Logs</h2>
          <p className="page-desc">Chronological record of user and gateway changes.</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
          <RefreshCw size={14} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="notice notice-err" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      <section className="panel">
        <div className="panel-body" style={{ padding: 0 }}>
          {loading ? (
            <div className="empty-cell">Loading audit logs...</div>
          ) : logs.length === 0 ? (
            <div className="empty-cell">No audit logs recorded yet.</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Event</th>
                    <th>Actor</th>
                    <th>Target</th>
                    <th>Details</th>
                    <th>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((log) => (
                    <tr key={log.id}>
                      <td>{ACTION_LABELS[log.action] || log.action}</td>
                      <td className="muted">{log.actor_email || 'System'}</td>
                      <td className="muted">{log.target_email || '-'}</td>
                      <td className="muted">{formatAuditDetails(log.metadata)}</td>
                      <td className="muted">{formatEpoch(log.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
