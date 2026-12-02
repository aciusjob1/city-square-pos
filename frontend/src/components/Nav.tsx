import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { homePathForRole, useAuth } from '../auth/AuthContext';
import { DEFAULT_LOGO, useBranding } from '../branding/BrandingContext';
import { loginPathForTerminal } from '../lib/terminal';
import { useConnectivity } from '../connectivity/ConnectivityContext';

const ROLE_LABEL: Record<string, string> = {
  ADMIN: 'Administrator',
  MANAGER: 'Manager',
  CASHIER: 'Cashier',
  WAITER: 'Waiter',
  KITCHEN: 'Kitchen',
};

const ICONS = {
  tables: 'M4 4h7v7H4V4Zm9 0h7v7h-7V4ZM4 13h7v7H4v-7Zm9 0h7v7h-7v-7Z',
  orders: 'M6 3h12a1 1 0 0 1 1 1v17l-3-2-2 2-2-2-2 2-2-2-3 2V4a1 1 0 0 1 1-1Zm2 5v2h8V8H8Zm0 4v2h8v-2H8Z',
  reports: 'M4 20V10h4v10H4Zm6 0V4h4v16h-4Zm6 0v-7h4v7h-4Z',
  users: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-8 8a8 8 0 0 1 16 0H4Z',
  categories: 'M3 4h8l10 10-7 7L3 12V4Zm4.5 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z',
  products: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 2.3L6.5 8.4 12 11.5l5.5-3.1L12 5.3Z',
  soldout: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 2a7 7 0 0 1 4.9 12L7 7.1A7 7 0 0 1 12 5Zm0 14a7 7 0 0 1-4.9-12L17 16.9A7 7 0 0 1 12 19Z',
  stock: 'M12 3l9 5-9 5-9-5 9-5Zm0 2.3L6.4 8 12 10.7 17.6 8 12 5.3ZM3 12l9 5 9-5v2l-9 5-9-5v-2Z',
  print: 'M7 3h10v4H7V3Zm-2 6h14a2 2 0 0 1 2 2v5h-4v4H7v-4H3v-5a2 2 0 0 1 2-2Zm4 7v2h6v-2H9Z',
  settings: 'M4 6h16v2H4V6Zm0 5h10v2H4v-2Zm0 5h16v2H4v-2Z',
  about: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4a1.2 1.2 0 1 1 0 2.4A1.2 1.2 0 0 1 12 7Zm-1 4h2v6h-2v-6Z',
  home: 'M12 3l9 8h-3v9h-5v-6h-2v6H6v-9H3l9-8Z',
  kitchen: 'M4 11h16a8 8 0 0 1-16 0Zm2 9h12v2H6v-2Zm3-17c1.2 1.8.5 2.6 1.5 4.2.4.7.4 1.8-.5 2.3l-.9-1.2c.5-.4.4-1 .2-1.4C8.2 5.6 8.9 4.8 9 3Z',
  chevron: 'M17.5 6.5 12 12l5.5 5.5M11.5 6.5 6 12l5.5 5.5',
} as const;

interface RailItem {
  to: string;
  label: string;
  icon: string;
}

function railLinksForRole(role: string): RailItem[] {
  switch (role) {
    case 'WAITER':
      return [
        { to: '/waiter', label: 'Tables', icon: ICONS.tables },
        { to: '/waiter/orders', label: 'My Orders', icon: ICONS.orders },
        { to: '/waiter/sales', label: 'My Sales', icon: ICONS.reports },
        { to: '/print-jobs', label: 'Print Jobs', icon: ICONS.print },
        { to: '/about', label: 'About', icon: ICONS.about },
      ];
    case 'CASHIER':
      return [
        { to: '/cashier', label: 'Home', icon: ICONS.home },
        { to: '/cashier/orders', label: 'Orders', icon: ICONS.orders },
        { to: '/cashier/sold-out', label: 'Sold Out', icon: ICONS.soldout },
        { to: '/reports', label: 'Reports', icon: ICONS.reports },
        { to: '/print-jobs', label: 'Print Jobs', icon: ICONS.print },
        { to: '/about', label: 'About', icon: ICONS.about },
      ];
    case 'KITCHEN':
      return [
        { to: '/kitchen', label: 'Kitchen Display', icon: ICONS.kitchen },
        { to: '/about', label: 'About', icon: ICONS.about },
      ];
    case 'MANAGER':
    case 'ADMIN':
      return [
        { to: '/manager', label: 'Dashboard', icon: ICONS.tables },
        { to: '/manager/orders', label: 'Orders', icon: ICONS.orders },
        { to: '/manager/reports', label: 'Reports', icon: ICONS.reports },
        { to: '/manager/users', label: 'Users', icon: ICONS.users },
        { to: '/manager/categories', label: 'Categories', icon: ICONS.categories },
        { to: '/manager/products', label: 'Products', icon: ICONS.products },
        { to: '/manager/sold-out', label: 'Sold Out', icon: ICONS.soldout },
        { to: '/manager/stock', label: 'Stock', icon: ICONS.stock },
        { to: '/manager/print-jobs', label: 'Print Jobs', icon: ICONS.print },
        { to: '/manager/settings', label: 'Settings', icon: ICONS.settings },
        { to: '/about', label: 'About', icon: ICONS.about },
      ];
    default:
      return [];
  }
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function isNavActive(path: string, to: string): boolean {
  // '/waiter/orders' is its own page; only a single order (/waiter/order/:id)
  // belongs to the Tables section.
  if (to === '/waiter') return path === '/waiter' || path.startsWith('/waiter/order/');
  if (to === '/cashier' || to === '/manager' || to === '/kitchen') return path === to;
  return path === to || path.startsWith(to + '/');
}

const COLLAPSE_KEY = 'cspos.nav.collapsed';

export function Nav() {
  const { user, logout } = useAuth();
  const { branding } = useBranding();
  const { status: connStatus } = useConnectivity();
  const navigate = useNavigate();
  const location = useLocation();
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Managers own their rail inside the manager shell. Waiters use a compact
  // top nav so they never hunt for a drawer mid-order; other staff get the rail.
  const isWaiter = user?.role === 'WAITER';
  const hasRail = !!user && !isWaiter && !location.pathname.startsWith('/manager');

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0');
    } catch {
      /* storage unavailable — keep in-memory state */
    }
  }, [collapsed]);

  useEffect(() => {
    const body = document.body;
    if (!hasRail) {
      body.classList.remove('has-app-rail', 'rail-collapsed', 'rail-open');
      return;
    }
    body.classList.add('has-app-rail');
    body.classList.toggle('rail-collapsed', collapsed);
    body.classList.toggle('rail-open', drawerOpen);
    return () => {
      body.classList.remove('has-app-rail', 'rail-collapsed', 'rail-open');
    };
  }, [hasRail, collapsed, drawerOpen]);

  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname]);

  if (!user) return null;

  const links = hasRail ? railLinksForRole(user.role) : [];
  const topLinks = isWaiter ? railLinksForRole(user.role) : [];
  const current = hasRail ? links.find((l) => isNavActive(location.pathname, l.to)) : undefined;

  const onLogout = () => {
    logout();
    navigate(loginPathForTerminal(), { replace: true });
  };

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          {hasRail && (
            <button
              type="button"
              className="topbar-burger"
              onClick={() => setDrawerOpen((v) => !v)}
              aria-label={drawerOpen ? 'Close navigation' : 'Open navigation'}
              aria-expanded={drawerOpen}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M4 7h16M4 12h16M4 17h16" strokeLinecap="round" />
              </svg>
            </button>
          )}
          <Link to={homePathForRole(user.role)} className="topbar-brand">
            <img
              src={branding.restaurantLogo ?? DEFAULT_LOGO}
              alt=""
              className="topbar-logo topbar-logo-img"
            />
            <span className="topbar-brand-text">
              {branding.restaurantName}
              <span className="topbar-brand-sub">Point of Sale</span>
            </span>
          </Link>

          {topLinks.length > 0 && (
            <nav className="topnav" aria-label="Waiter sections">
              {topLinks.map((item) => {
                const active = isNavActive(location.pathname, item.to);
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    title={item.label}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    className={'topnav-link' + (active ? ' active' : '')}
                  >
                    <span className="topnav-icon" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="currentColor">
                        <path d={item.icon} />
                      </svg>
                    </span>
                    <span className="topnav-label">{item.label}</span>
                  </Link>
                );
              })}
            </nav>
          )}

          {current && (
            <span className="topbar-crumb" aria-hidden="true">
              <span className="topbar-crumb-sep">/</span>
              {current.label}
            </span>
          )}

          <div className="topbar-account">
            <span
              className={`topbar-conn topbar-conn--${connStatus}`}
              title={
                connStatus === 'online'
                  ? 'Connected to the server'
                  : connStatus === 'checking'
                    ? 'Checking server connection'
                    : 'Server unreachable — reconnecting'
              }
              aria-label={
                connStatus === 'online'
                  ? 'Online'
                  : connStatus === 'checking'
                    ? 'Checking connection'
                    : 'Offline'
              }
            />
            <span className={`topbar-role-pill role-${user.role.toLowerCase()}`}>
              {ROLE_LABEL[user.role] ?? user.role}
            </span>
            <span className="topbar-avatar" aria-hidden="true">{initials(user.fullName)}</span>
            <span className="topbar-account-text">
              <span className="topbar-name">{user.fullName}</span>
              <span className="topbar-role">{ROLE_LABEL[user.role] ?? user.role}</span>
            </span>
            <button className="topbar-signout" onClick={onLogout} type="button" title="Sign out">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M15 12H5m4-4-4 4 4 4M14 5h4a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>Sign out</span>
            </button>
          </div>
        </div>
      </header>

      {hasRail && (
        <>
          <aside
            className={`app-rail${collapsed ? ' collapsed' : ''}`}
            aria-label={`${ROLE_LABEL[user.role] ?? user.role} navigation`}
          >
            <div className="app-rail-head">
              <span className="app-rail-eyebrow">
                <span className="app-rail-dot" aria-hidden="true" />
                {ROLE_LABEL[user.role] ?? user.role} terminal
              </span>
              <button
                type="button"
                className="app-rail-toggle"
                onClick={() => setCollapsed((v) => !v)}
                aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
                aria-expanded={!collapsed}
                title={collapsed ? 'Expand navigation' : 'Collapse navigation'}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d={ICONS.chevron} strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <button
                type="button"
                className="app-rail-close"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close navigation"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M6 6l12 12M18 6 6 18" strokeLinecap="round" />
                </svg>
              </button>
            </div>

            <nav className="app-rail-links">
              {links.map((item, index) => {
                const active = isNavActive(location.pathname, item.to);
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    title={collapsed ? item.label : undefined}
                    aria-current={active ? 'page' : undefined}
                    style={{ animationDelay: `${Math.min(index, 10) * 28}ms` }}
                    className={'app-rail-link' + (active ? ' active' : '')}
                  >
                    <span className="app-rail-icon" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="currentColor">
                        <path d={item.icon} />
                      </svg>
                    </span>
                    <span className="app-rail-label">{item.label}</span>
                  </Link>
                );
              })}
            </nav>

            <div className="app-rail-foot">
              <span className="app-rail-foot-avatar" aria-hidden="true">
                {initials(user.fullName)}
              </span>
              <span className="app-rail-foot-text">
                <strong>{user.fullName}</strong>
                <small>{ROLE_LABEL[user.role] ?? user.role}</small>
              </span>
            </div>
          </aside>
          <div
            className={`app-rail-scrim${drawerOpen ? ' show' : ''}`}
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
        </>
      )}
    </>
  );
}
