export type Application = 'studio' | 'live' | 'workspace';
export const application = (process.env.NEXT_PUBLIC_MYMIO_APP || 'workspace') as Application;
export const applicationName = application === 'studio' ? 'Mymio Studio' : application === 'live' ? 'Mymio Live' : 'Mymio';

// Cross-app links use normal browser navigation: each app has its own Next build.
export function appUrl(app: 'studio' | 'live', path = '/voices/') {
  if (application === 'workspace') return path === '/editor/' ? '/studio/' : path;
  return `/${app}${path}`;
}
export function applicationLink(href: string): { href: string; external: boolean } {
  if (application === 'workspace' || !href.startsWith('/')) return { href, external: false };
  if (application === 'live' && /^\/studio\/(?:[?#]|$)/.test(href))
    return { href: href.replace(/^\/studio\//, '/studio/editor/'), external: true };
  if (application === 'studio' && /^\/studio\/(?:[?#]|$)/.test(href))
    return { href: href.replace(/^\/studio\//, '/editor/'), external: false };
  if (/^\/(streamer|connections|overlay|launchpad|addons)\//.test(href) && application === 'studio') return { href: `/live${href}`, external: true };
  return { href, external: false };
}
