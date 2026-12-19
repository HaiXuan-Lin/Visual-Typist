'use strict';
// Corrections to MathLive's layout, made by wrapping its atom classes' render methods (the bundled
// version is pinned). They change how the editor draws, never the LaTeX.
window.VTLayout = (() => {
  const SLOT = { width: 0.42, height: 0.69 }; // An empty slot's block, in em.
  const FRACTION_ROW = { height: 0.75, depth: 0.25 }; // A bracket's extent, in em.
  const CANCEL_PAD = 0.2; // em
  const rowMetrics = new WeakMap(); // A row's 'first' atom → its { height, depth } in em, as laid out.
  const number = value => String(Math.round(value * 1000) / 1000);

  /** Replaces `object[name]` by `wrapper(original, ...args)`, called with the same `this`. */
  function wrap(object, name, wrapper) {
    const original = object[name];
    object[name] = function (...args) { return wrapper.call(this, original, ...args); };
  }

  /**
   * An empty slot is laid out with its ▢ glyph's fallback metrics (0.8em wide, 0.2em deep), so an
   * empty structure jumped when filled. It gets a classic editor's block: narrow, on the baseline,
   * as tall as a letter with an ascender, drawn so from the start (.vt-slot in editor.js).
   */
  function sizeSlots(Placeholder) {
    wrap(Placeholder.prototype, 'render', function (render, context) {
      const box = render.call(this, context);
      Object.assign(box, { height: SLOT.height, depth: 0, width: SLOT.width, classes: `${box.classes ?? ''} vt-slot` });
      return box;
    });
  }

  /**
   * MathLive sets \begin{array} on its first row's baseline and pads it like a table, so in
   * \left(…\right) it sat low in oversized brackets. As in TeX it is laid out as a matrix, centred
   * on the math axis.
   */
  function centerArrays(ArrayAtom) {
    wrap(ArrayAtom.prototype, 'render', function (render, context) {
      if (this.environmentName !== 'array') return render.call(this, context);
      const saved = [this.environmentName, this.leftDelim, this.rightDelim];
      this.environmentName = 'matrix';
      if (!this.leftDelim) [this.leftDelim, this.rightDelim] = ['.', '.'];
      try {
        return render.call(this, context);
      } finally {
        [this.environmentName, this.leftDelim, this.rightDelim] = saved;
      }
    });
  }

  /**
   * A fraction is as tall as its numerator and as deep as its denominator, so typing a taller or
   * deeper character in one moved the whole line. As in classic editors, both rows are laid out at
   * least as tall and deep as a bracket.
   */
  function steadyFractions(Genfrac, Atom) {
    let rows = 0; // Rows still to come of the fraction being laid out: its numerator, then denominator.
    wrap(Atom, 'createBox', function (createBox, ...args) {
      const row = rows > 0;
      const pending = rows;
      rows = 0; // Not what the row holds.
      try {
        const box = createBox.apply(this, args);
        if (row && box) {
          const scale = box.scale || 1;
          box.height = Math.max(box.height / scale, FRACTION_ROW.height);
          box.depth = Math.max(box.depth / scale, FRACTION_ROW.depth);
        }
        return box;
      } finally {
        rows = row ? pending - 1 : pending;
      }
    });
    wrap(Genfrac.prototype, 'render', function (render, context) {
      const outer = rows;
      rows = 2;
      try {
        return render.call(this, context);
      } finally {
        rows = outer;
      }
    });
  }

  /**
   * Notes every row's extent for the caret, which spans its row. A row (a slot, or a whole line,
   * led by its 'first' atom) is laid out as one box; unscaled, its size is in em of the row's size.
   * Installed after steadyFractions, to see fraction rows as they make them.
   */
  function measureRows(Atom) {
    wrap(Atom, 'createBox', function (createBox, ...args) {
      const box = createBox.apply(this, args);
      const atoms = args[1];
      if (box && Array.isArray(atoms) && atoms[0]?.type === 'first') {
        const scale = box.scale || 1;
        rowMetrics.set(atoms[0], { height: box.height / scale, depth: box.depth / scale });
      }
      return box;
    });
  }

  /**
   * MathLive draws \cancel, \bcancel and \xcancel short and low, in a box padded below the content.
   * They are drawn as MathJax draws them (and so the exports): corner to corner of the content padded
   * by CANCEL_PAD, the padding taking room.
   */
  function drawCancels(Enclose) {
    wrap(Enclose.prototype, 'render', function (render, context) {
      const box = render.call(this, context);
      const notations = Object.keys(this.notation ?? {}).filter(key => this.notation[key]);
      const [overlay, body] = box?.children ?? [];
      if (!notations.length || !notations.every(key => /^(up|down)diagonalstrike$/.test(key)) || !overlay?.svgOverlay || !body) return box;
      const { width, height, depth } = body;
      const [w, h] = [width + 2 * CANCEL_PAD, height + depth + 2 * CANCEL_PAD];
      // The overlay is placed from a strip on the baseline as wide as the content, taking no room: where
      // the content's box starts is up to the browser, and MathLive's widths can be too large.
      Object.assign(overlay, { width: w, height: height + CANCEL_PAD, depth: depth + CANCEL_PAD });
      for (const [property, value] of [['left', `${-CANCEL_PAD}em`], ['top', `${number(-height - CANCEL_PAD)}em`],
        ['width', `calc(100% + ${2 * CANCEL_PAD}em)`], ['height', `${number(h)}em`]]) overlay.setStyle(property, value);
      overlay.svgOverlay = (this.notation.updiagonalstrike ? this.line('0', number(h), number(w), '0') : '') +
        (this.notation.downdiagonalstrike ? this.line('0', '0', number(w), number(h)) : '');
      overlay.svgStyle = `${overlay.svgStyle ?? ''} preserveAspectRatio="none"`;
      const baseline = new overlay.constructor([overlay], { type: 'ignore' });
      for (const [property, value] of [['display', 'inline-block'], ['position', 'relative'], ['width', '100%'],
        ['margin-right', '-100%'], ['height', '0'], ['vertical-align', 'baseline']]) baseline.setStyle(property, value);
      baseline.parent = box;
      box.children[0] = baseline;
      delete body.cssProperties?.width;
      delete box.cssProperties?.height;
      Object.assign(box, { width, hasExplicitWidth: false, height: height + CANCEL_PAD, depth: depth + CANCEL_PAD,
        left: CANCEL_PAD, right: CANCEL_PAD });
      return box;
    });
  }

  /** Installs every correction; `classOf(latex, type)` gives the class of an atom of that type in `latex`. */
  function install(classOf) {
    const Placeholder = classOf('\\placeholder{}', 'placeholder');
    const ArrayAtom = classOf('\\begin{array}{c}x\\end{array}', 'array');
    const Enclose = classOf('\\cancel{x}', 'enclose');
    const Genfrac = classOf('\\frac{x}{y}', 'genfrac');
    const Atom = classOf('x', 'first');
    const isAtom = value => typeof value?.createBox === 'function';
    if (Placeholder) sizeSlots(Placeholder);
    if (ArrayAtom) centerArrays(ArrayAtom);
    if (Enclose) drawCancels(Enclose);
    if (Genfrac && isAtom(Object.getPrototypeOf(Genfrac))) steadyFractions(Genfrac, Object.getPrototypeOf(Genfrac));
    if (isAtom(Atom)) measureRows(Atom);
    return Placeholder;
  }

  return { SLOT, rowMetrics, install };
})();
