'use strict';
// LaTeX source handling without a DOM: lines, portable output, alignment at = and the standalone
// document. The app's EquationDocument.swift mirrors splitLines, alignmentIndex and standaloneTeX.
window.VTLatex = (() => {
  const LINE_BREAK = '\n\\\\\n'; // Between document lines, on a line of its own as classic editors write it.

  /** Inserting `right` after `left` needs a space when it would extend a command name (\alpha x). */
  const glue = (left, right) => (/\\[a-zA-Z]+$/.test(left) && /^[a-zA-Z]/.test(right) ? ' ' : '');

  /** Strips one outer $…$, $$…$$, \[…\] or \(…\). */
  function cleanLatex(latex) {
    const source = latex.trim();
    if (source.startsWith('$$') && source.endsWith('$$') && source.length >= 4) return source.slice(2, -2).trim();
    if (source.startsWith('$') && source.endsWith('$') && source.length >= 2) return source.slice(1, -1).trim();
    if (/^\\\[[^]*\\\]$|^\\\([^]*\\\)$/.test(source)) return source.slice(2, -2).trim();
    return source;
  }

  /**
   * A document's lines. Lines are separated by \\ on a line of its own (or, in older documents, at
   * the end of a line); a newline inside braces or an environment does not end a line.
   */
  function splitLines(latex) {
    const finish = line => line.replace(/\s*\\\\\s*$/, '');
    const result = [];
    let current = null;
    let depth = 0;
    let brokenAtEnd = false; // The previous line ended with \\.
    for (const raw of latex.split('\n')) {
      if (current === null && raw.trim() === '\\\\' && result.length && !brokenAtEnd) {
        brokenAtEnd = true;
        continue;
      }
      current = current === null ? raw : `${current}\n${raw}`;
      const code = raw.replace(/\\\\/g, '').replace(/\\[{}%]/g, '').replace(/%.*$/, '');
      const count = pattern => (code.match(pattern) || []).length;
      depth += count(/\{/g) - count(/\}/g) + count(/\\begin\{/g) - count(/\\end\{/g);
      if (depth <= 0) {
        brokenAtEnd = /\\\\\s*$/.test(current);
        result.push(finish(current));
        current = null;
        depth = 0;
      }
    }
    if (current !== null) result.push(finish(current));
    return result.length ? result : [''];
  }

  /** Empty slots are an editing aid: in LaTeX they are empty groups (nothing at all beside \right). */
  const withoutPlaceholders = latex => latex
    .replace(/\{\\placeholder\{\}\}/g, '{}')
    .replace(/\\placeholder\{\}(?=\s*\\(?:right|middle)(?![a-zA-Z]))/g, '')
    .replace(/\\placeholder\{\}/g, '{}');

  /** Raw text left in the equation (\vtraw) as literal upright text. */
  const literalRaw = latex => latex.replace(/\\vtraw(?![a-zA-Z])/g, '\\mathrm');

  /** Rewrites MathLive output that standard LaTeX (and MathJax) rejects. */
  const portableLatex = latex => latex
    .replace(/\\bm(?![a-zA-Z])/g, '\\boldsymbol')
    .replace(/\\operatorname\{\\mathrm\{([^{}]*)\}\}/g, '\\operatorname{$1}')
    .replace(/\\differentialD(?![a-zA-Z])/g, '\\mathrm{d}').replace(/\\capitalDifferentialD(?![a-zA-Z])/g, '\\mathrm{D}')
    .replace(/\\exponentialE(?![a-zA-Z])/g, '\\mathrm{e}').replace(/\\imaginaryI(?![a-zA-Z])/g, '\\mathrm{i}')
    .replace(/\\imaginaryJ(?![a-zA-Z])/g, '\\mathrm{j}')
    .replace(/\\doubleprime(?![a-zA-Z])/g, '\\prime\\prime')
    .replace(/\\middle\{(\\[a-zA-Z]+|\\?[^{}\s])\}/g, (_, delimiter) => `\\middle${delimiter}${/^\\[a-zA-Z]+$/.test(delimiter) ? ' ' : ''}`);

  const FONT_COMMANDS = new Set(['mathrm', 'mathit', 'mathbf', 'boldsymbol', 'bm', 'mathsf', 'mathtt', 'mathcal',
    'mathscr', 'mathfrak', 'mathbb', 'mathbfit', 'mathnormal']);

  /** Removes font commands (\mathbf{…}…), keeping their contents. */
  function stripFonts(latex) {
    let result = '';
    for (let index = 0; index < latex.length;) {
      const match = /^\\([a-zA-Z]+)\s*\{/.exec(latex.slice(index));
      if (!match || !FONT_COMMANDS.has(match[1])) {
        result += latex[index];
        index += 1;
        continue;
      }
      let depth = 1;
      let end = index + match[0].length;
      for (; end < latex.length && depth > 0; end += 1) {
        if (latex[end] === '\\') end += 1;
        else if (latex[end] === '{') depth += 1;
        else if (latex[end] === '}') depth -= 1;
      }
      result += stripFonts(latex.slice(index + match[0].length, end - 1));
      index = end;
    }
    return result;
  }

  // AxMath's Align At Equal Symbols: a line stands at its first relation of the equals kind (not ∈, ⊂,
  // ∝, →, ⊥ or a negated one but ≠) at its top level, beside plain brackets but not inside a structure.
  const ALIGN_RELATIONS = new Set(['=', '<', '>', '\\lt', '\\gt', '\\ne', '\\neq', '\\le', '\\leq', '\\ge', '\\geq',
    '\\leqslant', '\\geqslant', '\\leqq', '\\geqq', '\\ll', '\\gg', '\\approx', '\\thickapprox', '\\approxeq', '\\equiv',
    '\\sim', '\\thicksim', '\\backsim', '\\backsimeq', '\\simeq', '\\cong', '\\doteq', '\\doteqdot', '\\Doteq',
    '\\risingdotseq', '\\fallingdotseq', '\\eqcirc', '\\circeq', '\\triangleq', '\\prec', '\\succ', '\\preceq', '\\succeq',
    '\\preccurlyeq', '\\succcurlyeq', '\\curlyeqprec', '\\curlyeqsucc', '\\precsim', '\\succsim', '\\precapprox',
    '\\succapprox', '\\lesssim', '\\gtrsim', '\\lessapprox', '\\gtrapprox', '\\lessgtr', '\\gtrless', '\\lesseqgtr',
    '\\gtreqless', '\\lesseqqgtr', '\\gtreqqless', '\\lessdot', '\\gtrdot', '\\eqslantless', '\\eqslantgtr',
    ...'≠≤≥⩽⩾≦≧≪≫≈≊≡∼∽⋍≃≅≐≑≓≒≖≗≜≺≻⪯⪰≼≽⋞⋟≾≿⪷⪸≲≳⪅⪆≶≷⋚⋛⪋⪌⋖⋗⪕⪖']);
  // A delimiter or script follows these, so what follows is no relation of the line (\left<, x_=).
  const TAKES_TOKEN = /^(?:\\(?:left|right|middle|[bB]igg?[lmr]?)|[_^])$/;

  /** Where the line's alignment relation starts, or -1. \not= counts as ≠. */
  function alignmentIndex(line) {
    let depth = 0; // Braces.
    let nested = 0; // \left…\right and \begin…\end.
    let skip = false;
    let previous = null;
    for (const match of line.matchAll(/\\[a-zA-Z]+|\\.|\s+|[\s\S]/gu)) {
      const token = match[0];
      if (/^\s/.test(token)) continue;
      if (token === '{') {
        if (depth === 0) skip = false; // The group is what the delimiter or script takes.
        depth += 1;
      } else if (token === '}') depth -= 1;
      else if (depth === 0 && skip) skip = false;
      else if (depth === 0) {
        if (token === '\\left' || token === '\\begin') nested += 1;
        else if (token === '\\right' || token === '\\end') nested -= 1;
        const negated = previous?.[0] === '\\not';
        if (TAKES_TOKEN.test(token)) skip = true;
        else if (nested === 0 && (negated ? token === '=' : ALIGN_RELATIONS.has(token))) return negated ? previous.index : match.index;
      }
      previous = match;
    }
    return -1;
  }

  /**
   * The whole document as one TeX expression for MathJax: several lines become a left-aligned
   * array, or one aligned at = whose first column ends where each line's relation starts.
   */
  function documentTeX(latex, displayStyle, alignment = 'left') {
    const trim = line => line.replace(/^\s+/, '').replace(/(?<!\\)\s+$/, ''); // Keeps a typed "\ ".
    const rows = splitLines(cleanLatex(latex)).map(line => trim(portableLatex(line)));
    // Blank lines between equations stay, one line high; blank lines around them go.
    while (rows.length && !rows[0]) rows.shift();
    while (rows.length && !rows.at(-1)) rows.pop();
    const parts = rows.map(line => (line || '\\strut')
      .replace(/\\text\{\\placeholder\{\}\}/g, '\\placeholder{}')); // No math symbol in text mode.
    if (parts.length <= 1) return parts[0] ?? '';
    const style = displayStyle ? '\\displaystyle ' : '';
    const splits = parts.map(alignmentIndex);
    if (alignment === 'equals' && splits.some(at => at >= 0)) {
      // An empty relation after the left side keeps TeX's space before the relation. MathJax has no
      // @{} between columns: the right side moves back over the 1em between them.
      const aligned = parts.map((line, index) => {
        const at = Math.max(0, splits[index]);
        const left = line.slice(0, at).trim();
        const right = line.slice(at);
        return `${left ? `${style}${left}\\mathrel{}` : ''}&${right === '\\strut' ? right : `${style}\\mkern-18mu ${right}`}`;
      });
      return `\\begin{array}{rl}${aligned.join(' \\\\[0.4em] ')}\\end{array}`;
    }
    return `\\begin{array}{l}${parts.map(line => style + line).join(' \\\\[0.4em] ')}\\end{array}`;
  }

  /** A standalone LaTeX document holding the equation (the web edition's; the app writes its own). */
  function standaloneTeX({ latex, color, fontSize, displayStyle, alignment }) {
    const packages = ['amsmath', 'amssymb', 'xcolor', 'fix-cm'];
    if (/\\(?:a|b)?contract(?:ion|ed)\b|\\nomathglue\b/.test(latex)) packages.push('simplewick');
    if (/\\wick\b/.test(latex)) packages.push('simpler-wick');
    if (/\\slashed\b/.test(latex)) packages.push('slashed');
    return [
      '\\documentclass[preview,border=2pt]{standalone}',
      `\\usepackage{${packages.join(',')}}`,
      '\\setcounter{MaxMatrixCols}{20}',
      '\\providecommand{\\placeholder}[1]{\\square}',
      '\\providecommand{\\vtraw}[1]{\\mathrm{#1}}',
      `\\definecolor{ink}{HTML}{${color.slice(1)}}`,
      '\\begin{document}',
      `\\color{ink}\\fontsize{${fontSize}}{${fontSize * 1.2}}\\selectfont`,
      `\\everymath{${displayStyle ? '\\displaystyle' : '\\textstyle'}}`,
      `$${documentTeX(latex, displayStyle, alignment)}$`,
      '\\end{document}',
      '',
    ].join('\n');
  }

  return {
    LINE_BREAK, glue, cleanLatex, splitLines, withoutPlaceholders, literalRaw, portableLatex, FONT_COMMANDS, stripFonts,
    ALIGN_RELATIONS, alignmentIndex, documentTeX, standaloneTeX,
  };
})();
