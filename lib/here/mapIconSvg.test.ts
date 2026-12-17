import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import MapIcon from './MapIcon';
import { MAP_ICON_SVG } from './mapIconSvg';

// The SurveyJS toolbox icon used to be rendered with react-dom/server at load time, which put
// react-dom/server in the shared framework chunk of every page. The string must stay identical.
describe('MAP_ICON_SVG', () => {
  it('is exactly what renderToString(<MapIcon />) produced', () => {
    expect(MAP_ICON_SVG).toBe(renderToString(createElement(MapIcon)));
  });
});
