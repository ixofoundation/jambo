const withTM = require('next-transpile-modules')([
  '@veramo/core',
  '@veramo/key-manager',
  '@veramo/kms-local',
  '@veramo/did-manager',
  '@veramo/did-resolver',
  '@veramo/credential-w3c',
  '@veramo/credential-ld',
  '@veramo/utils',
  '@veramo/core-types',
  'react-pdf',
  'pdfjs-dist',
  '@ixo/names-client',
]);

const imageHosts = require('./components/Deck/imageHosts.json');

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  /**
   * The World Cleanup Day youth app (Openhands Network, `wcd/`) is served
   * under this domain as a sub-route: every request to /cleanup and below is
   * proxied server-side to the standalone deployment, whose own build carries
   * the same `/cleanup` prefix, so its pages, scripts, API routes and service
   * worker all resolve here too. Same origin as Jambo is the point: shared
   * browser storage, and one login once the session adapter lands.
   *
   * CLEANUP_APP_ORIGIN is read at build time (rewrites are compiled into the
   * routes manifest), one value per Vercel environment. Unset, the route
   * simply does not exist.
   */
  async rewrites() {
    const origin = (process.env.CLEANUP_APP_ORIGIN || '').replace(/\/$/, '');
    // Blank: no proxy, and pages/cleanup/[[...path]].tsx answers instead.
    if (!origin) return { beforeFiles: [] };
    // beforeFiles, so the proxy wins over that page wherever it is configured.
    return {
      beforeFiles: [
        { source: '/cleanup', destination: `${origin}/cleanup` },
        { source: '/cleanup/:path*', destination: `${origin}/cleanup/:path*` },
      ],
    };
  },
  // The auth hub's return lands on /auth/callback with a one-time code in the
  // URL. The page removes it at once (lib/authHub/callbackUrl); this makes
  // sure no request from that page ever sends the URL as a referrer.
  async headers() {
    return [{ source: '/auth/callback', headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }] }];
  },
  swcMinify: false,
  experimental: {
    esmExternals: 'loose',
  },
  webpack(config, { isServer }) {
    config.module.rules.push({
      test: /\.svg$/i,
      issuer: /\.[jt]sx?$/,
      use: ['@svgr/webpack'],
    });

    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        crypto: false,
        stream: false,
        buffer: false,
      };
      // pdfjs-dist has an optional dependency on node-canvas that webpack
      // otherwise tries to resolve for browser builds.
      config.resolve.alias = {
        ...(config.resolve.alias || {}),
        canvas: false,
      };
    }

    return config;
  },
  typescript: {
    // !! WARN !!
    // Dangerously allow production builds to successfully complete even if
    // your project has type errors.
    // !! WARN !!
    ignoreBuildErrors: true,
  },
  /**
   * Image optimiser (/_next/image; on Vercel it is Vercel Image Optimization
   * and counts against the project's image quota). Used only for entity hero
   * images (components/Deck/heroImage.ts), which fall back to the original URL
   * on any optimiser error. Next 12.1.6 matches `domains` exactly (no
   * wildcards, no remotePatterns), so only the IXO hosts that store entity
   * profile media are listed; nothing else can be fetched through it. The
   * three former hosts were not used by any code (no next/image anywhere) and
   * let anyone resize files from any GitHub repo or S3 bucket through us.
   * SVG stays refused (dangerouslyAllowSVG off). Profile media on these hosts
   * is content addressed (IPFS CIDs, cellnode /public/<cid>), so a long cache
   * time is safe; WebP only (AVIF costs more CPU per transform).
   */
  images: {
    domains: imageHosts.hosts,
    formats: ['image/webp'],
    minimumCacheTTL: 60 * 60 * 24 * 30,
  },
};

module.exports = withTM(nextConfig);
