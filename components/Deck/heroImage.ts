import imageHosts from './imageHosts.json';

/**
 * Entity hero images go through the Next image optimiser (resized to the
 * device, WebP) when they live on one of the IXO hosts in imageHosts.json.
 * Anything else (other hosts, SVG, http, unparsable URLs) keeps its original
 * URL, and the <img> falls back to the original URL when the optimiser fails
 * (see HeroImg).
 */

const HOSTS = new Set<string>(imageHosts.hosts);

const OWN_MATRIX_MEDIA = /^\/_matrix\/media\/(?:v3|r0)\/download\/(?:test)?mx\.ixo\.earth\/[A-Za-z0-9_-]+$/;

/** Card widths: the app column is at most 400 CSS px (--max-width). Every
 *  value is one of Next's default `deviceSizes`, or the optimiser answers 400. */
export const HERO_WIDTHS = [640, 750, 828, 1080] as const;
export const HERO_SIZES = '(min-width: 400px) 400px, 100vw';
export const HERO_QUALITY = 75;
const DEFAULT_WIDTH = 828;

export interface OptimisedImage {
  src: string;
  srcSet: string;
  sizes: string;
}

function optimiserUrl(url: string, width: number): string {
  // Same shape as next/image's default loader in Next 12.1.6.
  return `/_next/image?url=${encodeURIComponent(url)}&w=${width}&q=${HERO_QUALITY}`;
}

export function isOptimisable(url: string | undefined | null): url is string {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.port) return false;
  if (!HOSTS.has(parsed.hostname)) return false;
  // Our Matrix servers also serve other servers' files: only their own go through
  // the optimiser. /_next/image itself cannot check the path (Next 12 allows whole hosts).
  if (/mx\.ixo\.earth$/.test(parsed.hostname) && !OWN_MATRIX_MEDIA.test(parsed.pathname)) return false;
  // The optimiser refuses SVG (dangerouslyAllowSVG is off), so do not even try.
  if (/\.svg$/i.test(parsed.pathname)) return false;
  return true;
}

/** Optimiser src/srcSet/sizes for a hero image, or null to use the original URL. */
export function optimisedHero(url: string | undefined | null): OptimisedImage | null {
  if (!isOptimisable(url)) return null;
  return {
    src: optimiserUrl(url, DEFAULT_WIDTH),
    srcSet: HERO_WIDTHS.map((w) => `${optimiserUrl(url, w)} ${w}w`).join(', '),
    sizes: HERO_SIZES,
  };
}
