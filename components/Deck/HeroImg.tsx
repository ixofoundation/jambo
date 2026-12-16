import { CSSProperties, FC, useMemo, useState } from 'react';

import { optimisedHero } from './heroImage';

interface Props {
  src: string;
  className?: string;
  style?: CSSProperties;
  draggable?: boolean;
  /** Called when the image cannot be shown at all (original URL failed too). */
  onFail?: () => void;
}

/**
 * A plain <img> (same element and styling as before) that asks the image
 * optimiser for a device-sized WebP when the host allows it. If the optimiser
 * answers with an error (quota, upstream failure, unsupported type), it
 * switches to the original URL once; only when that fails too is onFail called.
 */
export const HeroImg: FC<Props> = ({ src, className, style, draggable, onFail }) => {
  const optimised = useMemo(() => optimisedHero(src), [src]);
  // Keyed by URL, so a new image gets a fresh optimiser attempt.
  const [originalFor, setOriginalFor] = useState<string | null>(null);
  const active = optimised && originalFor !== src ? optimised : null;

  const onError = () => {
    if (active) setOriginalFor(src);
    else onFail?.();
  };

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={active ? active.src : src}
      srcSet={active ? active.srcSet : undefined}
      sizes={active ? active.sizes : undefined}
      alt=''
      className={className}
      style={style}
      draggable={draggable}
      onError={onError}
    />
  );
};

export default HeroImg;
