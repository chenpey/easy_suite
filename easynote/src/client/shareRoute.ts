// Share codes are 16 case-sensitive base62 characters; only the directory is matched loosely so a
// mistyped or truncated link shows the unavailable notice instead of the login page.
const shareCodePath = /^\/s\/([0-9A-Za-z]{16})$/;
const sharePath = /^\/(?:s|shared)(?:\/|$)/i;

export type ShareRoute = { status: 'shared'; code: string } | { status: 'invalid' } | null;

export function shareRoute(pathname: string): ShareRoute {
  const code = shareCodePath.exec(pathname)?.[1];
  if (code) return { status: 'shared', code };
  return sharePath.test(pathname) ? { status: 'invalid' } : null;
}
