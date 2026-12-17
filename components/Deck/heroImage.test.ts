import { describe, expect, it } from 'vitest';

import { HERO_WIDTHS, isOptimisable, optimisedHero } from './heroImage';
import imageHosts from './imageHosts.json';

const nextConfig = require('../../next.config.js');
const { imageConfigDefault } = require('next/dist/shared/lib/image-config');

const CID = 'bafkreiddigqkx7vj5emm7zynqo5zvkozl7oculu56f3a2ro25xaat5pjxq';

describe('hero image optimiser', () => {
  it('next.config allows exactly the listed hosts, no wildcard, no SVG', () => {
    expect(nextConfig.images.domains).toEqual(imageHosts.hosts);
    for (const h of nextConfig.images.domains) {
      expect(h).toMatch(/^[a-z0-9.-]+$/);
      expect(h).not.toContain('*');
    }
    expect(nextConfig.images.dangerouslyAllowSVG).toBeFalsy();
    expect(nextConfig.images.formats).toEqual(['image/webp']);
  });

  it('every requested width is one the optimiser accepts', () => {
    const allowed = [
      ...(nextConfig.images.deviceSizes ?? imageConfigDefault.deviceSizes),
      ...(nextConfig.images.imageSizes ?? imageConfigDefault.imageSizes),
    ];
    for (const w of HERO_WIDTHS) expect(allowed).toContain(w);
  });

  it('optimises https images on the IXO hosts', () => {
    const url = `https://cellnode.ixo.world/public/${CID}`;
    const o = optimisedHero(url);
    expect(o).not.toBeNull();
    expect(o!.src).toBe(`/_next/image?url=${encodeURIComponent(url)}&w=828&q=75`);
    expect(o!.srcSet.split(', ')).toHaveLength(HERO_WIDTHS.length);
    expect(o!.srcSet).toContain(`&w=640&q=75 640w`);
    expect(o!.srcSet).toContain(`&w=1080&q=75 1080w`);
    expect(isOptimisable(`https://ipfs.gateway.ixo.world/ipfs/${CID}`)).toBe(true);
    expect(isOptimisable(`https://cellnode-pandora.ixo.earth/public/${CID}`)).toBe(true);
    // Matrix media: no file extension, so an SVG there is refused by the optimiser and HeroImg loads the original.
    expect(isOptimisable('https://mx.ixo.earth/_matrix/media/v3/download/mx.ixo.earth/abc')).toBe(true);
    expect(isOptimisable('https://testmx.ixo.earth/_matrix/media/v3/download/testmx.ixo.earth/abc')).toBe(true);
  });

  it('keeps the original URL for everything else', () => {
    for (const url of [
      undefined,
      '',
      'not a url',
      `http://cellnode.ixo.world/public/${CID}`, // not https
      `https://${CID}.ipfs.w3s.link/`, // per-CID subdomain: not allowable in Next 12.1.6
      `https://devnet-cellnode.ixo.earth/public/${CID}`, // devnet: left out on purpose
      'https://example.com/a.png',
      'https://cellnode.ixo.world.evil.example/a.png', // suffix trick
      'https://evil.example/?u=https://cellnode.ixo.world/a.png',
      'https://mx.ixo.earth/_matrix/media/v3/download/matrix.org/abc', // another server's file
      'https://mx.ixo.earth/_matrix/media/v3/thumbnail/mx.ixo.earth/abc',
      'https://cellnode.ixo.world/public/logo.svg', // SVG
      'https://cellnode.ixo.world/public/LOGO.SVG',
      'https://user:pw@cellnode.ixo.world/public/a.png',
      'https://cellnode.ixo.world:8443/public/a.png',
    ]) {
      expect(optimisedHero(url as string)).toBeNull();
    }
  });
});
