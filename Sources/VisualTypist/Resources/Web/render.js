'use strict';
// MathJax typesetting: palette glyphs and exports (SVG, and from it PNG and PDF, and MathML).
window.VTRender = (() => {
  const plainError = error => String(error?.message || error || 'Unable to typeset this equation.').replace(/^Error:\s*/, '');

  /** MathJax keeps \newcommand definitions between conversions: every conversion starts clean. */
  let texMaps = null;
  function resetTeXState() {
    if (!texMaps) {
      const { handlers } = MathJax.startup.document.inputJax.find(jax => jax.name === 'TeX').parseOptions;
      texMaps = ['new-Command', 'new-Delimiter', 'new-Environment'].map(name => handlers.retrieve(name))
        .filter(map => map?.map instanceof Map);
    }
    for (const map of texMaps) map.map.clear();
    MathJax.texReset();
  }

  let host = null;
  /** An off-screen element that lays out what is put in it, to be measured. */
  function offscreen() {
    if (!host) {
      host = document.createElement('div');
      host.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden;pointer-events:none';
      document.body.append(host);
    }
    return host;
  }

  /** An svg's view box as [x, y, width, height], or null. */
  function viewBoxOf(svg) {
    const bounds = svg.getAttribute('viewBox')?.trim().split(/\s+/).map(Number);
    return bounds?.length === 4 && bounds.every(Number.isFinite) ? bounds : null;
  }

  /**
   * The box of what an svg draws, in view box units; null if nothing. Not getBBox(): MathJax draws a
   * stretched delimiter (vmatrix's bars) as a glyph scaled far past its size in an inner svg that
   * clips it, which getBBox ignores. Each shape is cut to the inner svgs around it instead.
   */
  function inkOf(svg) {
    const [parent, next] = [svg.parentNode, svg.nextSibling];
    offscreen().append(svg);
    let ink = null;
    try {
      const toRoot = svg.getScreenCTM().inverse();
      // [left, top, right, bottom] in the root's units of a rectangle in `element`'s user space.
      const inRoot = (element, [x, y, width, height]) => {
        const matrix = toRoot.multiply(element.getScreenCTM());
        const corners = [[x, y], [x + width, y], [x, y + height], [x + width, y + height]]
          .map(([cx, cy]) => new DOMPoint(cx, cy).matrixTransform(matrix));
        const xs = corners.map(point => point.x);
        const ys = corners.map(point => point.y);
        return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      };
      for (const shape of svg.querySelectorAll('path, rect, line, polyline, polygon, circle, ellipse, text, image, use')) {
        const own = shape.getBBox();
        if (!(own.width > 0 || own.height > 0)) continue;
        let [left, top, right, bottom] = inRoot(shape, [own.x, own.y, own.width, own.height]);
        for (let inner = shape.parentElement.closest('svg'); inner && inner !== svg; inner = inner.parentElement.closest('svg')) {
          if (getComputedStyle(inner).overflow === 'visible') continue;
          const [clipLeft, clipTop, clipRight, clipBottom] =
            inRoot(inner, viewBoxOf(inner) || [0, 0, inner.width.baseVal.value, inner.height.baseVal.value]);
          [left, top, right, bottom] = [Math.max(left, clipLeft), Math.max(top, clipTop), Math.min(right, clipRight), Math.min(bottom, clipBottom)];
        }
        if (right < left || bottom < top) continue; // Clipped away.
        ink = ink ? [Math.min(ink[0], left), Math.min(ink[1], top), Math.max(ink[2], right), Math.max(ink[3], bottom)]
          : [left, top, right, bottom];
      }
    } catch (_) { ink = null; /* Not rendered. */ }
    if (parent) parent.insertBefore(svg, next); else svg.remove();
    return ink && ink[2] > ink[0] && ink[3] > ink[1] ? [ink[0], ink[1], ink[2] - ink[0], ink[3] - ink[1]] : null;
  }

  /**
   * The view box widened to what the svg draws: MathJax measures some accents and stretched arrows
   * narrower than they are (\dddot over a slot, the head of \overrightarrow{x}).
   */
  function drawnBounds(svg) {
    const bounds = viewBoxOf(svg);
    const ink = bounds && inkOf(svg);
    if (!ink) return bounds;
    const left = Math.min(bounds[0], ink[0]);
    const top = Math.min(bounds[1], ink[1]);
    return [left, top, Math.max(bounds[0] + bounds[2], ink[0] + ink[2]) - left, Math.max(bounds[1] + bounds[3], ink[1] + ink[3]) - top];
  }

  /** `latex` typeset as an svg element, or null. */
  function typeset(latex) {
    try {
      resetTeXState();
      const output = MathJax.tex2svg(latex, { display: false, em: 16, ex: 7 });
      const svg = output.querySelector('svg');
      if (svg && viewBoxOf(svg) && !output.querySelector('[data-mml-node="merror"]')) return svg;
    } catch (_) { /* The caller falls back to text. */ }
    return null;
  }

  function textGlyph(latex) {
    const span = document.createElement('span');
    span.textContent = latex;
    return span;
  }

  // Glyphs keep a margin of about a pixel around their ink: a browser clips an svg to its box snapped
  // to whole pixels, shaving strokes along the edge (the foot of \mathbb{R}). In thousandths of an em.
  const GLYPH_MARGIN = 50;

  /** An inline glyph for `latex`, scaled with the text around it, its baseline kept. */
  function glyph(latex) {
    const svg = typeset(latex);
    if (!svg) return textGlyph(latex);
    const old = viewBoxOf(svg);
    const [x, y, width, height] = drawnBounds(svg);
    const bounds = [x - GLYPH_MARGIN, y - GLYPH_MARGIN, width + 2 * GLYPH_MARGIN, height + 2 * GLYPH_MARGIN];
    const exPerUnit = parseFloat(svg.getAttribute('width')) / old[2];
    if (Number.isFinite(exPerUnit)) {
      svg.setAttribute('viewBox', bounds.join(' '));
      svg.setAttribute('width', `${bounds[2] * exPerUnit}ex`);
      svg.setAttribute('height', `${bounds[3] * exPerUnit}ex`);
      svg.style.verticalAlign = `${-(bounds[1] + bounds[3]) * exPerUnit}ex`;
    }
    return svg;
  }

  /**
   * A palette glyph: TILE_EM pixels to the em, its math axis (fraction bars, =) on the centre line so
   * that the glyphs of a row line up. One reaching far above or below the axis moves just enough to
   * stay within the `room` (pixels) of its tile; one taller than that is centred in it.
   */
  const TILE_EM = 19;
  const MATH_AXIS = -250; // In view box units: y runs down from the baseline.
  function tileGlyph(latex, room) {
    const svg = typeset(latex);
    if (!svg) return textGlyph(latex);
    const unitsPerPixel = 1000 / TILE_EM;
    const [x, y, width, height] = inkOf(svg) || viewBoxOf(svg);
    const top = y - GLYPH_MARGIN;
    const bottom = y + height + GLYPH_MARGIN;
    const span = Math.min(2 * Math.max(MATH_AXIS - top, bottom - MATH_AXIS), Math.max(room * unitsPerPixel, bottom - top));
    const spanTop = Math.min(Math.max(MATH_AXIS - span / 2, bottom - span), top);
    const spanWidth = width + 2 * GLYPH_MARGIN;
    svg.setAttribute('viewBox', [x - GLYPH_MARGIN, spanTop, spanWidth, span].join(' '));
    svg.setAttribute('width', `${spanWidth / unitsPerPixel}px`);
    svg.setAttribute('height', `${span / unitsPerPixel}px`);
    svg.removeAttribute('style'); // The tile centres the glyph.
    return svg;
  }

  /** The document `snapshot` typeset for export: { valid, svg, width, height, mathml } or { valid: false, error }. */
  async function build(snapshot) {
    const latex = VTLatex.documentTeX(snapshot.latex, snapshot.displayStyle, snapshot.alignment);
    if (!latex) return { valid: false, empty: true, error: 'The equation is empty.' };
    try {
      resetTeXState();
      const output = await MathJax.tex2svgPromise(latex, {
        display: snapshot.displayStyle, em: snapshot.fontSize, ex: snapshot.fontSize * 0.442,
        containerWidth: 100000, lineWidth: 100000,
      });
      const source = output.querySelector('svg');
      if (!source || output.querySelector('[data-mml-node="merror"]')) throw new Error('The equation could not be typeset.');
      if (source.querySelector('foreignObject, image')) throw new Error('The equation contains unsupported content.');
      const svg = source.cloneNode(true);
      const bounds = drawnBounds(source);
      if (!bounds?.every(Number.isFinite) || bounds[2] <= 0 || bounds[3] <= 0) throw new Error('The equation has no visible content.');
      const padding = 2;
      const unitsPerPixel = 1000 / snapshot.fontSize;
      const width = Math.ceil(bounds[2] / unitsPerPixel + padding * 2);
      const height = Math.ceil(bounds[3] / unitsPerPixel + padding * 2);
      svg.setAttribute('viewBox', `${bounds[0] - padding * unitsPerPixel} ${bounds[1] - padding * unitsPerPixel} ${width * unitsPerPixel} ${height * unitsPerPixel}`);
      svg.setAttribute('width', String(width));
      svg.setAttribute('height', String(height));
      svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      svg.setAttribute('role', 'img');
      svg.setAttribute('color', snapshot.color);
      svg.setAttribute('fill', snapshot.color);
      svg.removeAttribute('style');
      svg.removeAttribute('focusable');
      // currentColor resolved, so the file looks the same outside this page.
      for (const element of [svg, ...svg.querySelectorAll('*')]) {
        for (const attribute of ['fill', 'stroke', 'color']) {
          if (/currentColor/i.test(element.getAttribute(attribute) || '')) element.setAttribute(attribute, snapshot.color);
        }
        const style = element.getAttribute('style');
        if (style) element.setAttribute('style', style.replace(/currentColor/gi, snapshot.color));
      }
      resetTeXState();
      const mathml = await MathJax.tex2mmlPromise(latex, { display: snapshot.displayStyle });
      return { valid: true, svg: new XMLSerializer().serializeToString(svg), width, height, mathml };
    } catch (error) {
      return { valid: false, empty: false, error: plainError(error) };
    }
  }

  // MathJax's TeX input has shared state: conversions run one at a time.
  let queue = Promise.resolve();
  const render = snapshot => (queue = queue.catch(() => {}).then(() => build(snapshot)));

  return { plainError, offscreen, glyph, tileGlyph, render };
})();
