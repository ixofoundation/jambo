const withTM = require('next-transpile-modules')([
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

    // --- perf-matrix: Matrix crypto wasm without debug sections ---------------------------------
    // The crypto wasm (@matrix-org/matrix-sdk-crypto-wasm, IXO build) ships a 2.6 MB `name`
    // section that nothing reads at run time. The loader points the package's wasm URL at a
    // stripped, validated copy (scripts/build/crypto-wasm-loader.js, wasm-strip.js).
    if (!isServer) {
      config.module.rules.push({
        test: /[\\/]@matrix-org[\\/]matrix-sdk-crypto-wasm[\\/]index\.mjs$/,
        use: [
          {
            loader: require.resolve('./scripts/build/crypto-wasm-loader.js'),
            options: { cacheDir: require('path').join(__dirname, 'node_modules', '.cache', 'jambo-crypto-wasm') },
          },
        ],
      });
    }
    // --- end perf-matrix -------------------------------------------------------------------------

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

    // --- One React (perf-claim, D3) ---------------------------------------------------------
    // survey-react-ui installs its own react + react-dom 18.3.1 next to it, so the claim form
    // shipped a second React (about 45 kB gzip) and its questions rendered with a different
    // React than the app. Point every import of react / react-dom (incl. subpaths such as
    // react/jsx-runtime and react-dom/client) at the app's copy. survey-react-ui's peer range
    // is ^16.5 || ^17 || ^18.1, so the app's 18.1.0 is supported.
    if (!isServer) {
      const path = require('path');
      config.resolve.alias = {
        ...(config.resolve.alias || {}),
        react: path.dirname(require.resolve('react/package.json')),
        'react-dom': path.dirname(require.resolve('react-dom/package.json')),
      };
    }
    // --- end One React ------------------------------------------------------------------------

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
