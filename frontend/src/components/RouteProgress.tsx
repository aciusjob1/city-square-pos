import { useLocation } from 'react-router-dom';

/** Thin animated bar on every route change — instant feedback that the app is working. */
export function RouteProgress() {
  const { pathname } = useLocation();
  return <div className="route-progress" key={pathname} aria-hidden="true" />;
}
