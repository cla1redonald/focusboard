/**
 * FocusBoard's own addresses (issue #85). The capture processing call carries an
 * internal secret, so it is only made to a host listed here. A new domain must be
 * added, or captures on it will not be processed.
 */

const OWN_HOSTS = ["focusboard.roami.help", "focusboardapp.vercel.app"];

/** A deploy under Claire's Vercel team: `focusboard[...]-claire-donalds-projects.vercel.app`. */
const DEPLOYMENT_HOST = /^focusboard[a-z0-9-]*-claire-donalds-projects\.vercel\.app$/;

/**
 * The URL to send a capture to for processing, or null when the request's Host
 * header is not one of FocusBoard's own addresses. The whole header must match,
 * so one with a port, path or user name added is rejected.
 */
export function captureProcessUrl(host: string | undefined): string | null {
  const name = host?.toLowerCase();
  if (!name || !(OWN_HOSTS.includes(name) || DEPLOYMENT_HOST.test(name))) return null;
  return `https://${name}/api/capture/process`;
}
