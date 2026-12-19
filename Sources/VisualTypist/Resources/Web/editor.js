'use strict';

(() => {
  const { LINE_BREAK, glue, cleanLatex, splitLines, withoutPlaceholders, literalRaw, portableLatex, FONT_COMMANDS, stripFonts,
    ALIGN_RELATIONS } = VTLatex;
  const { glyph, tileGlyph, plainError } = VTRender;
  const $ = id => document.getElementById(id);
  const canvas = $('canvas');
  const fieldHost = $('field-host');
  const codeArea = $('code');
  const codeStatus = $('code-status');
  const strip = $('strip');
  const tabs = $('tabs');

  const FONT_SIZES = [12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 80, 96];
  const EDIT_SCALE = 1.25; // The canvas shows equations a little larger than exported.
  const DEFAULT_INK = '#17191D'; // Drawn in the theme's text color, so it reads in dark mode.
  const ZOOM_RANGE = [0.5, 4];

  // `alignment`: 'left', or 'equals' (at each line's first relation; see alignLines).
  const state = { latex: '', fontSize: 32, color: DEFAULT_INK, displayStyle: true, alignment: 'left' };
  const ui = { mode: 'symbols', zoom: 1 }; // `zoom` magnifies the canvas (pinch) on top of EDIT_SCALE.
  const paletteById = new Map(VT_PALETTE.flatMap(category => category.items.map(item => [item.id, item])));

  let lines = []; // One field per document line.
  let mathfield = null; // The line with the caret.
  let scratchField = null; // Off screen, for parsing and comparing LaTeX.
  let loading = false; // Filling the editor from LaTeX: edits are not reported.
  // A selection across lines (a drag over several lines, ⇧-arrows, ⌘A), or null: `from` and `to` are
  // {line, offset} at the top level of their lines, `anchor` and `focus` where it was made, `all` ⌘A.
  let span = null;
  let overrides = {};
  let keymap = {};
  let greekPending = false;
  let recording = null;
  let codeTimer = null;
  let validationTimer = null;

  // ---------------------------------------------------------------- helpers

  const IN_APP = !!window.webkit?.messageHandlers?.vt; // Else the web edition (web.js).
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

  function post(type, payload = {}) {
    if (!IN_APP) { window.VTWebBridge?.(type, payload); return; }
    try { window.webkit.messageHandlers.vt.postMessage({ type, ...payload }); }
    catch (error) { console.warn('Native bridge unavailable:', error); }
  }
  const notifyChange = () => post('change', { ...state });

  const store = (key, value) => { try { localStorage.setItem(key, value); } catch (_) { /* Optional. */ } };
  const stored = key => { try { return localStorage.getItem(key); } catch (_) { return null; } };

  const plain = event => !event.metaKey && !event.ctrlKey && !event.altKey;
  /** Ends an event the editor has handled. */
  const consume = event => { event.preventDefault(); event.stopImmediatePropagation(); };
  /** The line an event happened in, or null. */
  const lineOf = event => lines.find(field => event.composedPath().includes(field)) ?? null;
  /** Buttons that act on the equation keep its caret. */
  const keepFocus = element => element.addEventListener('mousedown', event => event.preventDefault());

  /** A new element with `props` (`dataset` included) and children. */
  function h(tag, { dataset, ...props } = {}, ...children) {
    const element = Object.assign(document.createElement(tag), props);
    Object.assign(element.dataset, dataset);
    element.append(...children);
    return element;
  }

  // ---------------------------------------------------------------- key combos

  const CODE_KEYS = {
    Quote: "'", Comma: ',', Minus: '-', Period: '.', Slash: '/', Semicolon: ';', Equal: '=',
    BracketLeft: '[', BracketRight: ']', Backslash: '\\', Backquote: '`', Tab: 'tab', Enter: 'enter',
    NumpadEnter: 'enter', Space: 'space', Backspace: 'backspace', Delete: 'forwarddelete', Escape: 'escape',
    ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', Home: 'home', End: 'end',
  };
  const KEY_ALIASES = { return: 'enter', esc: 'escape', delete: 'backspace', quote: "'", apostrophe: "'" };
  const KEY_NAMES = new Set([...'abcdefghijklmnopqrstuvwxyz0123456789', ...Object.values(CODE_KEYS)]);
  const MODIFIERS = [['ctrl', '⌃'], ['alt', '⌥'], ['shift', '⇧'], ['cmd', '⌘']];
  const MODIFIER_ALIASES = { control: 'ctrl', option: 'alt', opt: 'alt', command: 'cmd' };
  const KEY_SYMBOLS = {
    left: '←', right: '→', up: '↑', down: '↓', tab: '⇥', enter: '↩', space: 'Space', backspace: '⌫',
    forwarddelete: '⌦', escape: '⎋', home: '↖', end: '↘',
  };
  // Menu and system commands a recorded shortcut may not take over.
  const RESERVED = new Set(['cmd+c', 'cmd+v', 'cmd+x', 'cmd+z', 'shift+cmd+z', 'cmd+s', 'cmd+w', 'cmd+,', 'cmd+tab',
    'cmd+space', 'cmd+t', 'shift+cmd+n', 'shift+cmd+o', 'alt+shift+cmd+s']);

  /** A key by its position on the keyboard (see KeyCombo.swift), whatever character it types. */
  function keyName(event) {
    if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3).toLowerCase();
    if (/^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
    return CODE_KEYS[event.code] || null;
  }

  const comboOf = (modifiers, key) => [...MODIFIERS.map(([name]) => modifiers.has(name) && name).filter(Boolean), key].join('+');

  function comboFromEvent(event) {
    const key = keyName(event);
    if (!key) return null;
    // Off a Mac, Ctrl plays the part of ⌘.
    const modifiers = IS_MAC ? [event.ctrlKey && 'ctrl', event.altKey && 'alt', event.shiftKey && 'shift', event.metaKey && 'cmd']
      : [event.altKey && 'alt', event.shiftKey && 'shift', (event.ctrlKey || event.metaKey) && 'cmd'];
    return comboOf(new Set(modifiers), key);
  }

  /** The canonical form of a combo ("Option+K" → "alt+k"), or null. */
  function normalizeCombo(text) {
    const parts = String(text).toLowerCase().split('+').map(part => part.trim());
    const key = KEY_ALIASES[parts.at(-1)] || parts.at(-1);
    const modifiers = new Set(parts.slice(0, -1).map(part => MODIFIER_ALIASES[part] || part));
    if (!KEY_NAMES.has(key) || [...modifiers].some(name => !MODIFIERS.some(([modifier]) => modifier === name))) return null;
    return comboOf(modifiers, key);
  }

  function displayCombo(combo) {
    const parts = combo.split('+');
    const key = KEY_SYMBOLS[parts.at(-1)] || parts.at(-1).toUpperCase();
    if (IS_MAC) return MODIFIERS.filter(([name]) => parts.includes(name)).map(([, symbol]) => symbol).join('') + key;
    const words = { cmd: 'Ctrl', alt: 'Alt', shift: 'Shift' };
    return [...Object.keys(words).filter(name => parts.includes(name)).map(name => words[name]), key].join('+');
  }

  // ---------------------------------------------------------------- keymap
  //
  // A binding is { insert: palette id }, { latex } or { command } (see keymap.js). The user's
  // overrides (a binding, or null to remove a default) are layered over the defaults.

  const DEFAULT_KEYMAP = Object.fromEntries(
    Object.entries(VT_DEFAULT_KEYMAP).map(([combo, binding]) => [normalizeCombo(combo), binding]));

  function validBinding(binding) {
    if (typeof binding?.insert === 'string') return paletteById.has(binding.insert);
    if (typeof binding?.latex === 'string') return binding.latex.length > 0;
    if (typeof binding?.command === 'string') return Object.hasOwn(COMMANDS, binding.command);
    return false;
  }

  function sanitizeOverrides(raw) {
    return Object.fromEntries(Object.entries(raw || {}).map(([combo, binding]) => [normalizeCombo(combo), binding])
      .filter(([combo]) => combo));
  }

  function rebuildKeymap() {
    keymap = { ...DEFAULT_KEYMAP };
    for (const [combo, binding] of Object.entries(overrides)) {
      if (binding === null) delete keymap[combo];
      else if (validBinding(binding)) keymap[combo] = binding;
    }
    post('shortcuts', { combos: Object.keys(keymap) });
    refreshKeyHints();
  }

  function saveOverrides() {
    post('saveShortcuts', { overrides });
    rebuildKeymap();
  }

  const sameTarget = (a, b) => a && b && ((a.insert && a.insert === b.insert) || (a.latex && a.latex === b.latex) ||
    (a.command && a.command === b.command));
  const combosFor = binding => Object.entries(keymap).filter(([, bound]) => sameTarget(bound, binding)).map(([combo]) => combo);

  /** Binds `combo` to `binding`; a palette item keeps one shortcut, as in classic equation editors. */
  function assign(combo, binding) {
    if (binding.insert) for (const previous of combosFor(binding)) unassign(previous);
    overrides[combo] = binding;
    saveOverrides();
  }

  function unassign(combo) {
    if (DEFAULT_KEYMAP[combo]) overrides[combo] = null;
    else delete overrides[combo];
  }

  // While raw text is typed, the moving shortcuts (⌥A, ⌥D…) move through it.
  const RAW_MOVES = { cursorLeft: 'ArrowLeft', cursorRight: 'ArrowRight', cursorUp: 'ArrowUp', cursorDown: 'ArrowDown',
    lineStart: 'Home', lineEnd: 'End' };

  /** Runs a bound shortcut, also when the native side sends it without a keydown here. */
  function runShortcut(combo) {
    const binding = keymap[normalizeCombo(combo)];
    if (!binding) return false;
    if (composing?.mode === 'math') {
      // A move goes through the raw text, ⌘⌫ deletes in it, anything else leaves it in the equation.
      const key = RAW_MOVES[binding.command];
      if (key) return handleCompositionKey({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
      if (binding.command === 'deleteToLineStart') { endTypingRun(); return deleteRawToLineStart(); }
      parkComposition();
    }
    endTypingRun(); // A shortcut is its own undo step.
    if (binding.insert) return insertItem(paletteById.get(binding.insert));
    if (binding.latex) return insertLatex(binding.latex);
    if (!SELECTION_COMMANDS.has(binding.command)) endSpan();
    return COMMANDS[binding.command]?.run() !== false;
  }

  // ---------------------------------------------------------------- editing

  const codeFocused = () => document.activeElement === codeArea;
  const INSERT = { format: 'latex', insertionMode: 'replaceSelection', feedback: false };
  const ordered = ([a, b]) => (a <= b ? [a, b] : [b, a]);
  const selectionRange = model => ordered(model.selection.ranges[0]);
  /** A selection of atoms: not a caret, nor a caret in an empty slot (its placeholder selected). */
  const hasSelection = model => !model.selectionIsCollapsed && !model.selectionIsPlaceholder;

  /** Replaces `range` (or the selection) of the line with the caret by `latex`. */
  function replaceRange(range, latex, selectionMode = 'after') {
    if (range) mathfield.selection = { ranges: [range] };
    mathfield.insert(latex, { ...INSERT, selectionMode });
  }

  /** The selection, or else the one symbol or structure before the caret; null if there is none. */
  function targetRange(model) {
    if (hasSelection(model)) return selectionRange(model);
    const before = model.at(model.position);
    if (model.selectionIsPlaceholder || !before || before.type === 'first') return null;
    return [model.position - (before.children?.length ?? 0) - 1, model.position];
  }

  function insertLatex(latex) {
    if (codeFocused()) return insertIntoCode(latex);
    if (!mathfield) return false;
    leaveSelectAll({ replace: true });
    mathfield.focus();
    // A script with nothing before it (in an empty slot, at a slot's start) gets an empty base: {}_{…}.
    const model = fieldModel();
    if (/^[_^]/.test(latex) && model && (model.selectionIsPlaceholder || caretAtom(model)?.type === 'first')) latex = `{}${latex}`;
    // A script after scripts is a node of its own (⌘Q 1 → ⌘L 2), written {a^{1}}_{2} (see scripts/patches).
    mathfield.insert(latex, { ...INSERT, selectionMode: 'placeholder', focus: true });
    groupOperands();
    syncFromField();
    return true;
  }

  /**
   * A template or symbol with a ⌘A selection, as in classic editors: over several lines it replaces
   * them (`replace`); within one line it goes after the selection.
   */
  function leaveSelectAll({ replace }) {
    if (!span) return;
    const { from, to } = span;
    if (replace && from.line !== to.line) { replaceSpan(''); return; }
    endSpan();
    focusAt(to.line, to.offset);
  }

  /**
   * Inserts a palette item as classic equation editors do: an accent applies to the symbol before the
   * caret (or the selection); a template takes the selection into its first slot and puts the caret
   * in the next one, or at the end of that slot when there is no other.
   */
  function insertItem(item) {
    if (!item) return false;
    if (item.action === 'matrix') return openMatrixDialog();
    if (codeFocused()) return insertIntoCode(item.latex);
    leaveSelectAll({ replace: !item.accent });
    const model = fieldModel();
    if (!model) return insertLatex(item.latex);
    if (item.accent) return applyAccent(item.latex, model);
    const hadSelection = hasSelection(model);
    insertLatex(item.latex);
    const bold = /^\\(boldsymbol|mathbf)\{#0\}$/.exec(item.latex)?.[1];
    if (bold && fieldModel()?.selectionIsPlaceholder) boldSlots.set(caretAtom(fieldModel()), bold);
    const target = hadSelection ? item.caretWithSelection : item.caret;
    if (target) placeCaretInOperator(target);
    else if (hadSelection && item.latex.includes('#0') && !fieldModel()?.selectionIsPlaceholder) {
      mathfield.executeCommand('moveToPreviousChar'); // The selection filled the only slot: stay at its end.
    }
    syncFromField();
    return true;
  }

  let matrixTarget = null;
  function openMatrixDialog() {
    matrixTarget = codeFocused() ? codeArea : mathfield;
    $('matrix-dialog').showModal();
    $('matrix-rows').focus();
    $('matrix-rows').select();
    return true;
  }
  $('matrix-cancel').addEventListener('click', () => $('matrix-dialog').close());
  $('matrix-dialog').addEventListener('close', () => matrixTarget?.focus());
  $('matrix-form').addEventListener('submit', event => {
    event.preventDefault();
    const rows = $('matrix-rows').valueAsNumber, cols = $('matrix-cols').valueAsNumber;
    if (![rows, cols].every(n => Number.isInteger(n) && n >= 1 && n <= 20)) return;
    const kind = $('matrix-kind').value;
    const cells = Array.from({ length: rows }, (_, row) =>
      Array.from({ length: cols }, (_, col) => (row === 0 && col === 0 ? '#0' : '#?')).join(' & '));
    $('matrix-dialog').close();
    matrixTarget?.focus();
    insertLatex(`\\begin{${kind}} ${cells.join(' \\\\ ')} \\end{${kind}}`);
  });

  /** Wraps the selection, or the symbol (or structure) before the caret, in an accent. */
  function applyAccent(template, model) {
    const range = targetRange(model);
    if (range) {
      replaceRange(range, template.replace(/#0/, mathfield.getValue(range[0], range[1], 'latex')));
      syncFromField();
    }
    return true;
  }

  /** After inserting ∑, ∫ or scripts: the caret goes to the lower or upper slot, or the operand. */
  function placeCaretInOperator(target) {
    const model = fieldModel();
    const atom = model && caretAtom(model);
    const operator = LARGE_OPERATORS.has(atom?.parent?.type) || SCRIPT_BRANCHES.includes(atom?.parentBranch) ? atom.parent
      : operatorOf(atom?.parent) ?? (LARGE_OPERATORS.has(atom?.leftSibling?.type) ? atom.leftSibling : null);
    if (!operator) return;
    if (target === 'operand') {
      const operand = operandOf(operator);
      if (operand?.type === 'placeholder') selectPlaceholderAt(model.offsetOf(operand));
      else if (operand) moveCaretTo(model.offsetOf(branchAtoms(operand, 'body').at(-1)));
      else mathfield.position = model.offsetOf(operator);
      return;
    }
    const atoms = branchAtoms(operator, target === 'lower' ? 'subscript' : 'superscript');
    if (atoms.length) moveCaretTo(model.offsetOf(atoms.at(-1)));
  }

  /** Inserts LaTeX as text in the code pane; the caret lands in the first empty slot. */
  function insertIntoCode(latex) {
    const { selectionStart: start, selectionEnd: end, value } = codeArea;
    const selected = value.slice(start, end);
    const MARK = '\u0000';
    let text = latex.replace(/#@|#0/g, () => selected || MARK).replace(/#[1-9?]/g, MARK);
    text += glue(text, value.slice(end));
    const caret = start + (text.includes(MARK) ? text.indexOf(MARK) : text.length);
    text = text.replaceAll(MARK, '');
    codeArea.setRangeText(text, start, end, 'end');
    codeArea.setSelectionRange(caret, caret);
    codeArea.dispatchEvent(new Event('input'));
    return true;
  }

  /** What is typed next has no font, even right after a restyled symbol (MathLive would continue its style). */
  const resetTypingStyle = field => field.applyStyle({ variant: 'normal', variantStyle: '' }, { operation: 'set' });

  /**
   * Sets the font (`command`, such as 'mathbf', or null for none) of the selection, or else of the one
   * symbol or structure before the caret, like an accent.
   */
  function setFont(command) {
    const wrap = text => (command ? `\\${command}{${stripFonts(text)}}` : stripFonts(text));
    if (codeFocused()) {
      const { selectionStart, selectionEnd, value } = codeArea;
      let start = selectionStart;
      if (start === selectionEnd) {
        // The command, group or character before the caret.
        const before = /(\\[a-zA-Z]+(?:\{[^{}]*\})?|\{[^{}]*\}|[^\s{}\\])$/.exec(value.slice(0, selectionEnd));
        if (!before) return true;
        start = selectionEnd - before[0].length;
      }
      codeArea.setRangeText(wrap(value.slice(start, selectionEnd)), start, selectionEnd,
        selectionStart === selectionEnd ? 'end' : 'select');
      codeArea.dispatchEvent(new Event('input'));
      return true;
    }
    if (span) {
      // Each line's selected part; after ⌘A everything stays selected.
      const { from, to, all } = span;
      const restyled = lines.map((field, index) => {
        if (index < from.line || index > to.line) return lineLatex(field);
        const start = index === from.line ? from.offset : 0;
        const end = index === to.line ? to.offset : field.lastOffset;
        const selected = lineLatex(field, start, end);
        return lineLatex(field, 0, start) + (selected.trim() ? wrap(selected.trim()) : selected) + lineLatex(field, end);
      }).join(LINE_BREAK);
      endSpan(mathfield, false);
      setDocumentLatex(restyled).then(() => { syncFromField(); if (all) selectAll(); });
      return true;
    }
    const model = fieldModel();
    if (!mathfield || !model) return false;
    mathfield.focus();
    const hadSelection = hasSelection(model);
    const range = targetRange(model);
    if (!range) return true;
    const [start, end] = range;
    const selected = mathfield.getValue(start, end, 'latex');
    if (model.at(start + 1)?.parent !== model.root || model.at(end)?.parent !== model.root) {
      // Inside a structure: MathLive's insert (which writes bold Latin letters as \mathbf).
      replaceRange(range, wrap(selected), hadSelection ? 'item' : 'after');
      if (!hadSelection) resetTypingStyle(mathfield);
      syncFromField();
      return true;
    }
    // At the top level the line is rebuilt, keeping the command (MathLive would turn \boldsymbol into \mathbf).
    const field = mathfield;
    const before = field.getValue(0, start, 'latex');
    const after = field.getValue(end, field.lastOffset, 'latex');
    const middle = wrap(selected);
    const remaining = field.lastOffset - end;
    setLineValue(lines.indexOf(field), before + glue(before, middle) + middle + glue(middle, after) + after).then(updated => {
      updated.focus();
      const newEnd = updated.lastOffset - remaining;
      if (hadSelection) {
        updated.selection = { ranges: [[start, newEnd]] };
      } else {
        updated.position = newEnd;
        resetTypingStyle(updated);
      }
      syncFromField();
    });
    return true;
  }

  /** The array (matrix) holding the caret, or null. */
  function caretArray() {
    const model = fieldModel();
    let atom = model && caretAtom(model);
    while (atom && atom.type !== 'array') atom = atom.parent;
    return atom;
  }

  function matrixCommand(name) {
    // Outside a matrix MathLive would turn the line into \displaylines rows.
    if (codeFocused() || !mathfield || !caretArray()) return false;
    mathfield.executeCommand(name);
    syncFromField();
    return true;
  }

  /**
   * Removes the row above or below (axis 'row', direction ∓1) or the column left or right of the
   * caret's cell, as classic editors do; the caret stays in its cell.
   */
  function removeNeighbor(axis, direction) {
    if (codeFocused() || !mathfield) return false;
    const model = fieldModel();
    let cell = model && caretAtom(model);
    while (cell && cell.parent?.type !== 'array') cell = cell.parent;
    if (!cell) return false;
    const array = cell.parent;
    const [row, col] = cell.parentBranch;
    const target = axis === 'row' ? [row + direction, col] : [row, col + direction];
    if (target[0] < 0 || target[1] < 0 || target[0] >= array.rowCount || target[1] >= array.colCount) return true;
    moveCaretTo(model.offsetOf(branchAtoms(array, target).at(-1)));
    mathfield.executeCommand(axis === 'row' ? 'removeRow' : 'removeColumn');
    const home = axis === 'row' ? [direction < 0 ? row - 1 : row, col] : [row, direction < 0 ? col - 1 : col];
    const atoms = branchAtoms(array, home);
    if (atoms.length) moveCaretTo(fieldModel().offsetOf(atoms.at(-1)));
    syncFromField();
    return true;
  }

  const FONTS = { // Command → [LaTeX command, title].
    fontRoman: ['mathrm', 'upright'], fontNormal: [null, 'normal (remove font)'], fontItalic: ['mathit', 'italic'],
    fontBold: ['mathbf', 'bold'], fontBoldSymbol: ['boldsymbol', 'bold symbol'], fontSans: ['mathsf', 'sans serif'],
    fontMono: ['mathtt', 'typewriter'], fontCalligraphic: ['mathcal', 'calligraphic'], fontScript: ['mathscr', 'script'],
    fontFraktur: ['mathfrak', 'fraktur'], fontBlackboard: ['mathbb', 'blackboard bold'],
  };
  const command = (title, run) => ({ title, run });
  const COMMANDS = {
    toggleMode: command('Switch between symbols and LaTeX code', () => setMode(ui.mode === 'symbols' ? 'code' : 'symbols', { focus: true })),
    applyCode: command('Apply LaTeX code to the equation', () => {
      if (!codeFocused()) return false;
      applyCodeNow();
      mathfield?.focus();
      return true;
    }),
    greekNext: command('Type the next letter in Greek', () => setGreekPending(true)),
    ...Object.fromEntries(Object.entries(FONTS).map(([name, [latex, title]]) =>
      [name, command(`Font: ${title}${latex ? ` (\\${latex})` : ''}`, () => setFont(latex))])),
    removeRowAbove: command('Matrix: delete the row above', () => removeNeighbor('row', -1)),
    removeRowBelow: command('Matrix: delete the row below', () => removeNeighbor('row', 1)),
    removeColumnLeft: command('Matrix: delete the column on the left', () => removeNeighbor('column', -1)),
    removeColumnRight: command('Matrix: delete the column on the right', () => removeNeighbor('column', 1)),
    addRowBefore: command('Matrix: insert row above', () => matrixCommand('addRowBefore')),
    addRowAfter: command('Matrix: insert row below', () => matrixCommand('addRowAfter')),
    addColumnBefore: command('Matrix: insert column before', () => matrixCommand('addColumnBefore')),
    addColumnAfter: command('Matrix: insert column after', () => matrixCommand('addColumnAfter')),
    removeRow: command('Matrix: delete row', () => matrixCommand('removeRow')),
    removeColumn: command('Matrix: delete column', () => matrixCommand('removeColumn')),
    selectAll: command('Select all', () => selectAll()),
    deleteToLineStart: command('Delete to the start of the line', () => deleteToLineStart()),
    deleteLine: command('Delete to the start of the line', () => deleteToLineStart()), // Saved by earlier versions.
    cursorUp: command('Move up', () => moveCaret('up')),
    cursorDown: command('Move down', () => moveCaret('down')),
    cursorLeft: command('Move left', () => moveCaret('left')),
    cursorRight: command('Move right', () => moveCaret('right')),
    lineStart: command('Move to start of line', () => moveCaret('lineStart')),
    lineEnd: command('Move to end of line', () => moveCaret('lineEnd')),
    toggleTheme: command('Light / dark theme', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', { save: true })),
    alignEquals: command('Align lines at =', () => setAlignment(state.alignment === 'equals' ? 'left' : 'equals')),
    undo: command('Undo', () => stepHistory(-1)),
    redo: command('Redo', () => stepHistory(1)),
  };
  // Commands that act on a selection across lines themselves; any other ends it first.
  const SELECTION_COMMANDS = new Set(['selectAll', 'undo', 'redo', 'toggleTheme', 'alignEquals', 'deleteToLineStart',
    ...Object.keys(FONTS)]);

  /** Shows the light or dark theme (theme.js applies it); `save` keeps the choice. */
  function setTheme(mode, { save = false } = {}) {
    window.VT_THEME = mode;
    window.VT_APPLY_THEME?.();
    if (save) post('theme', { mode });
    return true;
  }

  // ---------------------------------------------------------------- selection across lines

  function selectAll() {
    if (codeFocused()) { codeArea.select(); return true; }
    if (!mathfield) return false;
    mathfield.focus();
    if (lines.length > 1 || mathfield.lastOffset > 0) {
      const last = lines.length - 1;
      setSpan({ line: 0, offset: 0 }, { line: last, offset: lines[last].lastOffset }, true);
    }
    return true;
  }

  /** A line's LaTeX between two offsets, as the document writes it. */
  const lineLatex = (field, start = 0, end = field.lastOffset) =>
    withoutPlaceholders(portableLatex(start < end ? field.getValue(start, end, 'latex') : ''));

  /** An offset inside a structure, widened to the start (or end) of its top-level atom. */
  function topLevelOffset(field, offset, toEnd) {
    const model = fieldModel(field);
    let atom = model?.at(offset);
    if (!atom || atom.isRoot || atom.parent === model.root) return offset;
    while (atom.parent && atom.parent !== model.root) atom = atom.parent;
    return atomRange(model, atom)[toEnd ? 1 : 0];
  }

  /** The start or end of a line's selection as a position {line, offset} at the top level. */
  function topLevelPosition(field, toEnd) {
    const [start, end] = selectionRange(fieldModel(field));
    return { line: lines.indexOf(field), offset: topLevelOffset(field, toEnd ? end : start, toEnd) };
  }

  /** Selects from `anchor` to `focus` ({line, offset}) across lines. */
  function setSpan(anchor, focus, all = false) {
    const [first, last] = anchor.line < focus.line || (anchor.line === focus.line && anchor.offset <= focus.offset)
      ? [anchor, focus] : [focus, anchor];
    span = {
      from: { line: first.line, offset: topLevelOffset(lines[first.line], first.offset, false) },
      to: { line: last.line, offset: topLevelOffset(lines[last.line], last.offset, true) },
      anchor, focus, all,
    };
    paintSpan();
  }

  /**
   * Shows the selection in every line it covers, also those without focus. With `redraw` each line's
   * selection is set anew: right after a drag MathLive may leave a line's selection set but undrawn.
   */
  function paintSpan({ redraw = false } = {}) {
    lines.forEach((field, index) => {
      const covered = !!span && index >= span.from.line && index <= span.to.line;
      field.shadowRoot?.querySelector('.ML__container')?.classList.toggle('vt-all-selected', covered);
      const [current] = field.selection.ranges;
      if (!covered) {
        if (span && current[0] !== current[1]) field.position = Math.max(...current); // The selection shrank.
        return;
      }
      const start = index === span.from.line ? span.from.offset : 0;
      const end = index === span.to.line ? span.to.offset : field.lastOffset;
      if (redraw) field.selection = { ranges: [[start, start]] };
      if (redraw || Math.min(...current) !== start || Math.max(...current) !== end) field.selection = { ranges: [[start, end]] };
    });
  }

  /** Ends a selection across lines; the lines but `keep` (edited, or just clicked) lose theirs too. */
  function endSpan(keep = mathfield, collapse = true) {
    if (!span) return;
    span = null;
    for (const field of lines) field.shadowRoot?.querySelector('.ML__container')?.classList.remove('vt-all-selected');
    if (collapse) collapseLines(keep);
  }

  const collapseLines = keep => { for (const field of lines) if (field !== keep) field.position = field.lastOffset; };

  /** The LaTeX of the selection across lines. */
  function spanLatex() {
    const { from, to } = span;
    if (from.line === to.line) return lineLatex(lines[from.line], from.offset, to.offset);
    const middle = lines.slice(from.line + 1, to.line).map(field => lineLatex(field));
    return [lineLatex(lines[from.line], from.offset), ...middle, lineLatex(lines[to.line], 0, to.offset)].join(LINE_BREAK);
  }

  /**
   * Replaces the selection across lines with `latex` (which may hold several lines), the caret after
   * it. A single line is replaced at once, so that a key typed right after goes in after it.
   */
  function replaceSpan(latex = '') {
    if (!span) return;
    const { from, to } = span;
    const head = lineLatex(lines[from.line], 0, from.offset);
    const tail = lineLatex(lines[to.line], to.offset);
    const tailOffsets = lines[to.line].lastOffset - to.offset;
    const parts = latex ? splitLines(cleanLatex(latex)) : [''];
    parts[0] = head + glue(head, parts[0]) + parts[0];
    parts[parts.length - 1] += glue(parts.at(-1), tail) + tail;
    endSpan(null, false);
    if (parts.length === 1) {
      const field = lines[from.line];
      for (let index = to.line; index > from.line; index -= 1) removeLine(lines[index], field);
      field.setValue(parts[0], { silenceNotifications: true, format: 'latex' });
      restorePlaceholders(field);
      focusAt(from.line, field.lastOffset - tailOffsets);
      syncFromField();
      return;
    }
    const before = lines.slice(0, from.line).map(field => lineLatex(field));
    const after = lines.slice(to.line + 1).map(field => lineLatex(field));
    setDocumentLatex([...before, ...parts, ...after].join(LINE_BREAK)).then(() => {
      const line = from.line + parts.length - 1;
      focusAt(line, lines[line].lastOffset - tailOffsets);
      syncFromField();
    });
  }

  /** The caret's horizontal position in a line, for moving to the line above or below. */
  function caretX(field, offset) {
    const atom = fieldModel(field).at(offset);
    const box = atom && field._mathfield.getHTMLElement?.(atom)?.getBoundingClientRect();
    return box ? (atom.type === 'first' ? box.left : box.right) : field.getBoundingClientRect().left;
  }

  /**
   * ⇧ with an arrow across lines: the selection's moving end goes one top-level element left or right
   * (on to the next line at a line's edge), or to the line above or below. True if the key was used.
   */
  function extendAcrossLines(key) {
    const model = fieldModel();
    if (!model || composing) return false;
    let anchor;
    let focus;
    if (span) {
      ({ anchor, focus } = span);
    } else {
      // A selection leaves its line only from the line's edge, or vertically from the top level.
      const atTop = model.at(model.position)?.parent === model.root;
      const [start, end] = selectionRange(model);
      const index = lines.indexOf(mathfield);
      const leaves = (key === 'right' && end === mathfield.lastOffset && index < lines.length - 1) ||
        (key === 'left' && start === 0 && index > 0) ||
        (atTop && key === 'down' && index < lines.length - 1) || (atTop && key === 'up' && index > 0);
      if (!leaves) return false;
      const forward = key === 'right' || key === 'down';
      anchor = topLevelPosition(mathfield, !forward);
      focus = topLevelPosition(mathfield, forward);
    }
    const field = lines[focus.line];
    const focusModel = fieldModel(field);
    let next = { ...focus };
    if (key === 'left' || key === 'right') {
      const atom = key === 'right' ? focusModel.at(focus.offset)?.rightSibling ?? null : focusModel.at(focus.offset);
      if (key === 'right' && atom) next.offset = focusModel.offsetOf(atom);
      else if (key === 'left' && atom && atom.type !== 'first') next.offset = atomRange(focusModel, atom)[0];
      else if (key === 'right' && focus.line < lines.length - 1) next = { line: focus.line + 1, offset: 0 };
      else if (key === 'left' && focus.line > 0) next = { line: focus.line - 1, offset: lines[focus.line - 1].lastOffset };
    } else {
      const target = focus.line + (key === 'down' ? 1 : -1);
      if (target >= 0 && target < lines.length) next = { line: target, offset: offsetAtX(lines[target], caretX(field, focus.offset)) };
    }
    if (next.line === anchor.line && next.offset === anchor.offset) {
      endSpan(null);
      focusAt(next.line, next.offset);
    } else {
      setSpan(anchor, next);
    }
    return true;
  }

  // ---------------------------------------------------------------- focus and scrolling

  /**
   * Focuses a line. MathLive hands it the keyboard 60 ms later: until then keys typed are sent to it
   * (see the keydown handler) instead of the previous line.
   */
  let pendingFocus = null;
  function focusNow(field) {
    field.focus();
    pendingFocus = field;
    setTimeout(() => { if (pendingFocus === field) pendingFocus = null; }, 100);
  }

  function focusAt(line, offset) {
    const field = lines[Math.min(line, lines.length - 1)];
    focusNow(field);
    mathfield = field;
    field.position = Math.min(offset, field.lastOffset);
  }

  /**
   * Keeps the caret in view by scrolling the canvas, which holds the lines at full width (MathLive
   * would scroll the whole line). Runs after MathLive draws (on the next frame), and not while a
   * button is held: what is clicked or dragged over is in view.
   */
  let revealFrame = 0;
  let pointerHeld = false;
  function revealCaret() {
    revealFrame ||= requestAnimationFrame(() => {
      revealFrame = 0;
      const model = fieldModel();
      if (!model || !mathfield.hasFocus() || pointerHeld) return;
      const atom = model.at(model.position);
      const element = mathfield.shadowRoot.querySelector('.ML__caret') ?? (atom && mathfield._mathfield.getHTMLElement?.(atom));
      if (!element) return;
      const box = element.getBoundingClientRect();
      const x = element.classList.contains('ML__caret') || atom.type !== 'first' ? box.right : box.left;
      const view = canvas.getBoundingClientRect();
      const line = mathfield.getBoundingClientRect();
      // The whole line vertically if it fits, else the caret.
      const [top, bottom] = line.height <= canvas.clientHeight ? [line.top, line.bottom] : [box.top, box.bottom];
      const margin = 24;
      const left = view.left + margin;
      const right = view.left + canvas.clientWidth - margin;
      const dx = x < left ? x - left : x > right ? x - right : 0;
      const dy = top < view.top ? top - view.top : bottom > view.top + canvas.clientHeight ? bottom - view.top - canvas.clientHeight : 0;
      if (!dx && !dy) return;
      // Near the start of the lines, all the way back.
      const scrollLeft = dx < 0 && canvas.scrollLeft + dx < 2 * margin ? 0 : canvas.scrollLeft + dx;
      canvas.scrollTo({ left: scrollLeft, top: canvas.scrollTop + dy, behavior: 'instant' });
    });
  }

  // ---------------------------------------------------------------- deleting and copying

  /**
   * ⌘⌫: deletes from the caret back to the start of the line (inside a structure, of the caret's
   * slot). With a selection, or nothing before the caret, it is a Backspace.
   */
  function deleteToLineStart() {
    if (codeFocused()) {
      const { value, selectionStart, selectionEnd } = codeArea;
      const start = value.lastIndexOf('\n', selectionStart - 1) + 1;
      if (selectionStart !== selectionEnd) codeArea.setRangeText('', selectionStart, selectionEnd, 'end');
      else if (start === selectionStart && start > 0) codeArea.setRangeText('', start - 1, start, 'end'); // Joins the line above.
      else codeArea.setRangeText('', start, selectionStart, 'end');
      codeArea.dispatchEvent(new Event('input'));
      return true;
    }
    if (!mathfield) return false;
    if (span) { replaceSpan(''); return true; }
    mathfield.focus();
    if (!fieldModel()) return false;
    if (!deleteToSlotStart() && !handleEditingKey({ key: 'Backspace', shiftKey: false }, 'backspace')) mathfield.executeCommand('deleteBackward');
    return true;
  }

  /** Deletes from the start of the caret's slot (or \middle segment) to the caret; false if nothing is there. */
  function deleteToSlotStart() {
    const model = fieldModel();
    const here = model?.selectionIsCollapsed ? model.at(model.position) : null;
    if (!here || here.type === 'first' || isMiddle(here)) return false;
    const start = hasMiddle(here.parent) ? segmentAt(here).boundary : branchAtoms(here.parent, here.parentBranch)[0];
    const range = [model.offsetOf(start), model.position];
    if (!here.parent.isRoot && (!here.rightSibling || isMiddle(here.rightSibling))) {
      // A slot left empty keeps its place, as after Backspace (MathLive would drop an empty script).
      replaceRange(range, '\\placeholder{}', 'placeholder');
      selectPlaceholderAt(range[0] + 1);
      syncFromField();
    } else {
      mathfield.selection = { ranges: [range] };
      mathfield.executeCommand('deleteBackward');
    }
    return true;
  }

  /** ⌘⌫ in raw text: the raw text before its caret goes, and what is before it in the line. */
  function deleteRawToLineStart() {
    const { raw, caret, quiet } = composing;
    closeComposition();
    deleteToSlotStart();
    const rest = raw.slice(caret);
    if (rest) {
      composing = { mode: 'math', raw: rest, caret: 0, quiet, text: '', page: 0, list: [], start: null };
      refreshComposition();
    }
    syncFromField();
    return true;
  }

  /** The LaTeX of the selection (across lines too), or null when nothing is selected. */
  function selectionLatex() {
    if (span) return literalRaw(spanLatex());
    if (codeFocused()) {
      const { selectionStart, selectionEnd, value } = codeArea;
      return selectionStart === selectionEnd ? null : literalRaw(value.slice(selectionStart, selectionEnd));
    }
    const model = fieldModel();
    if (!model || !hasSelection(model)) return null;
    const [start, end] = selectionRange(model);
    return literalRaw(lineLatex(mathfield, start, end));
  }

  /** The LaTeX to copy: the selection, or else the whole document. */
  const copyLatex = () => selectionLatex() ?? literalRaw(documentLatex());

  function setGreekPending(active) {
    greekPending = active;
    $('greek-indicator').hidden = !active;
    return true;
  }

  // ---------------------------------------------------------------- lines and fields

  // Typed function names become their commands (sin → \sin), as in classic editors; nothing else is
  // converted (MathLive would also turn pi, dx, -> and others into symbols, and lim into a template).
  const FUNCTION_NAMES = new Set(['sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
    'sinh', 'cosh', 'tanh', 'coth', 'ln', 'lg', 'log', 'exp', 'lim', 'liminf', 'limsup', 'max', 'min', 'sup', 'inf',
    'det', 'dim', 'ker', 'deg', 'gcd', 'arg', 'hom', 'Pr']);
  const INLINE_SHORTCUTS = Object.fromEntries([...FUNCTION_NAMES].map(name => [name, `\\${name}`]));
  const ACCENTS = new Set(['hat', 'check', 'tilde', 'bar', 'vec', 'dot', 'ddot', 'dddot', 'acute', 'grave', 'breve',
    'mathring', 'widehat', 'widetilde', 'overline', 'underline', 'overrightarrow', 'overleftarrow',
    'overleftrightarrow', 'underrightarrow', 'underleftarrow']);
  const { SLOT, rowMetrics } = VTLayout;
  // Inside each line's shadow root, after MathLive's own stylesheet: equal selectors lose to it.
  const FIELD_CSS = `
    /* An empty slot: a light-blue block on the baseline, as laid out (see layout.js), drawn a little
       narrower so that a fraction bar reaches past it; deeper blue with the caret in it. */
    .vt-slot {
      display: inline-block; vertical-align: baseline; overflow: hidden; box-sizing: border-box;
      width: ${SLOT.width}em; height: ${SLOT.height}em;
      color: transparent !important;
      background: linear-gradient(var(--vt-slot), var(--vt-slot)) center / 80% 100% no-repeat !important;
    }
    .ML__focused .vt-slot.vt-slot-active { background-image: linear-gradient(var(--vt-slot-active), var(--vt-slot-active)) !important; }
    .vt-slot-selected .ML__selection { display: none !important; }
    /* The caret spans its row as AxMath's: --vt-row-height above the baseline, --vt-row-depth below
       (see drawCaret), at least as for a row of letters, and inside a structure below an overline.
       Drawn out of the flow from MathLive's empty mark on the baseline, it moves nothing. */
    .ML__caret, .ML__text-caret { display: inline-block; position: relative; }
    .ML__content .ML__caret::after, .ML__content .ML__text-caret::after {
      --vt-above: max(.805em, var(--vt-row-height, 0em));
      --vt-below: max(.145em, var(--vt-row-depth, 0em));
      position: absolute; left: -.045em; bottom: calc(-1 * var(--vt-below)); height: calc(var(--vt-above) + var(--vt-below));
      animation: vt-caret-blink 1.05s step-end infinite;
    }
    .vt-inside-structure .ML__caret::after, .vt-inside-structure .ML__text-caret::after {
      --vt-above: max(.56em, var(--vt-row-height, 0em));
      --vt-below: max(.1em, var(--vt-row-depth, 0em));
    }
    /* In a slot, clear of the last character; right after a structure, at its edge (not over what follows). */
    .vt-inside-structure .ML__caret::after { left: -.08em; }
    .vt-inside-structure.vt-after-structure .ML__caret::after { left: -.045em; }
    .vt-slot-selected .ML__caret::after { display: none; }
    /* The lower caret, along the bottom of the caret's row (see drawCaret). */
    .vt-caret-row {
      position: absolute; pointer-events: none; visibility: hidden;
      height: max(1px, .04em); background: var(--vt-caret);
      animation: vt-caret-blink 1.05s step-end infinite;
    }
    .ML__focused .vt-caret-row { visibility: visible; }
    .vt-match { background: var(--bracket-match); border-radius: 2px; }
    /* A selection holding scripts is drawn by drawScriptSelection. */
    .vt-own-selection .ML__selection { display: none !important; }
    .ML__content { position: relative; isolation: isolate; }
    .vt-selection { position: absolute; pointer-events: none; background: var(--selection-background-color); z-index: -1; }
    /* A selection across lines shows in the lines without focus too. */
    .vt-all-selected .ML__selection { background: var(--selection-background-color) !important; }
    /* The caret in an empty slot, at the block's left edge. */
    .vt-slot-active { position: relative; }
    .ML__focused .vt-slot-active::after {
      content: ''; position: absolute; left: 14%; top: 8%; bottom: 8%; width: max(1.5px, .055em);
      background: var(--vt-caret); animation: vt-caret-blink 1.06s step-end infinite;
    }
    /* Carets blink by hiding, not fading as MathLive's do: WebKit draws an element with animated
       opacity in a layer of its own, which cut off the hook of an ∫ right after the caret. */
    @keyframes vt-caret-blink { 50% { visibility: hidden; } }
    /* Text is shaded only while the caret types text in it (see markTextMode). */
    .ML__container:not(.vt-text-mode) .ML__text { background: transparent !important; }
  `;

  /** The box around the elements drawn with a size, or null. */
  function boundsOf(elements) {
    let box = null;
    for (const element of elements) {
      const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
      if (!width || !height) continue;
      box = box ? { left: Math.min(box.left, left), top: Math.min(box.top, top), right: Math.max(box.right, right),
        bottom: Math.max(box.bottom, bottom) } : { left, top, right, bottom };
    }
    return box;
  }

  /**
   * MathLive draws a selection around its elements' frames, and consecutive scripts share one: a
   * selected a_{}^{} followed by more scripts looked as large as all of them. A selection holding
   * scripts is drawn instead as one box per element, around the glyphs and slots it is made of.
   */
  function drawScriptSelection(field) {
    const container = field.shadowRoot?.querySelector('.ML__container');
    const content = field.shadowRoot?.querySelector('.ML__content');
    if (!container || !content) return;
    for (const old of content.querySelectorAll('.vt-selection')) old.remove();
    const model = fieldModel(field);
    const shown = model && hasSelection(model) && (field.hasFocus() || container.classList.contains('vt-all-selected'));
    const [start, end] = shown ? selectionRange(model) : [0, 0];
    const selected = [];
    // Offsets visit children before their owner, so start + 1 can be inside a selected group:
    // the row's selected atoms are the siblings back from the end.
    for (let atom = shown ? model.at(end) : null; atom && atom.type !== 'first' && model.offsetOf(atom) > start; atom = atom.leftSibling) {
      selected.unshift(atom);
    }
    if (selected.length && atomRange(model, selected[0])[0] !== start) selected.length = 0;
    const own = selected.some(atom => isScripts(atom) || (atom.children ?? []).some(isScripts));
    if (container.classList.contains('vt-own-selection') !== own) container.classList.toggle('vt-own-selection', own);
    if (!own) return;
    const origin = content.getBoundingClientRect();
    for (const atom of selected) {
      // A group's or scripts' frame can span the scripts after it: their contents give the bounds.
      const parts = [atom, ...(atom.children ?? [])].filter(part => part.type !== 'first' && part.id &&
        !((part.type === 'group' || isScripts(part)) && part.children?.length));
      const box = boundsOf(parts.flatMap(part => [...content.querySelectorAll(`[data-atom-id="${part.id}"]`)]));
      if (!box) continue;
      const mark = h('span', { className: 'vt-selection' });
      mark.style.cssText = `left:${box.left - origin.left}px;top:${box.top - origin.top}px;width:${box.right - box.left}px;height:${box.bottom - box.top}px`;
      content.append(mark);
    }
  }

  /**
   * The row holding the caret: `metrics`, its extent as laid out, and `atoms`, those the lower caret
   * underlines. A row is a slot (an integrand, a numerator, a script, a cell, the part between two
   * \middle bars) or the line. As in AxMath there is no lower caret at a row's start, and no caret
   * with a selection or in an empty slot.
   */
  function caretRow(model) {
    if (!model?.selectionIsCollapsed) return null;
    const here = model.at(model.position);
    if (!here?.parent) return null;
    const metrics = rowMetrics.get(branchAtoms(here.parent, here.parentBranch)[0]);
    const atStart = here.type === 'first' || isMiddle(here);
    return { metrics, atoms: atStart ? [] : segmentAt(here).atoms };
  }

  /**
   * AxMath's two-dimensional caret: the caret spans its row (after \frac{}{} it is as tall as the
   * fraction), and a line along the row's bottom blinks with it, which tells \int{f(x)\,dx|} (the
   * line under f(x)dx) from \int{f(x)\,dx}| (under the whole line, ∫ included).
   */
  function drawCaret(field) {
    const content = field.shadowRoot?.querySelector('.ML__content');
    const caret = content?.querySelector('.ML__caret, .ML__text-caret');
    const row = caret ? caretRow(fieldModel(field)) : null;
    const em = value => `${Math.round(value * 1000) / 1000}em`;
    if (row?.metrics) {
      caret.style.setProperty('--vt-row-height', em(row.metrics.height));
      caret.style.setProperty('--vt-row-depth', em(row.metrics.depth));
    }
    const ids = new Set();
    if (row && !content.closest('.ML__container')?.classList.contains('vt-all-selected')) {
      for (const atom of row.atoms) {
        for (const part of [atom, ...(atom.children ?? [])]) if (part.type !== 'first' && part.id) ids.add(String(part.id));
      }
    }
    const box = ids.size ? boundsOf([...content.querySelectorAll('[data-atom-id]')].filter(element => ids.has(element.dataset.atomId))) : null;
    let mark = content?.querySelector(':scope > .vt-caret-row');
    if (!box) { mark?.remove(); return; }
    if (!mark) {
      mark = h('span', { className: 'vt-caret-row' });
      content.append(mark);
      // In step with the caret, also when the caret was drawn before the line.
      const caretBlink = caret.getAnimations?.({ subtree: true }).find(animation => animation.animationName === 'vt-caret-blink');
      const blink = mark.getAnimations?.()[0];
      if (blink && caretBlink?.startTime != null) blink.startTime = caretBlink.startTime;
    }
    // At the caret's foot (MathLive's mark is on the baseline), in em, which zooming keeps in place.
    const bottom = caret.getBoundingClientRect().bottom - parseFloat(getComputedStyle(caret, '::after').bottom);
    const origin = content.getBoundingClientRect();
    const size = parseFloat(getComputedStyle(content).fontSize);
    const at = value => em(value / size);
    mark.style.cssText = `left:${at(box.left - origin.left)};top:${at(bottom - origin.top)};width:${at(box.right - box.left)}`;
  }

  /** Classes for the stylesheet: slots, the caret's place, text mode. (WebKit doesn't update :has() in MathLive's shadow root.) */
  function tagSlots(field) {
    const model = fieldModel(field);
    const slotSelected = !!model?.selectionIsPlaceholder; // Exactly one slot, not a selection holding slots.
    const here = model?.selectionIsCollapsed ? model.at(model.position) : null;
    const container = field.shadowRoot.querySelector('.ML__container');
    container?.classList.toggle('vt-slot-selected', slotSelected);
    container?.classList.toggle('vt-inside-structure', !!(here?.parent && !here.parent.isRoot));
    container?.classList.toggle('vt-after-structure', isStructure(here));
    markTextMode(field);
    for (const element of field.shadowRoot.querySelectorAll('.ML__content span')) {
      const isSlot = element.childElementCount === 0 && element.textContent === '▢';
      element.classList.toggle('vt-slot', isSlot);
      element.classList.toggle('vt-slot-active', isSlot && slotSelected && element.classList.contains('ML__selected'));
    }
  }

  /** Text (\text{…}) is shaded only while the caret types text, so leaving it (see crossTextEdge) shows. */
  const markTextMode = field => field.shadowRoot?.querySelector('.ML__container')?.classList.toggle('vt-text-mode', field.mode === 'text');

  async function createField({ scratch = false, before = null } = {}) {
    const field = new MathfieldElement();
    field.setAttribute('math-virtual-keyboard-policy', 'manual');
    field.setAttribute('smart-fence', 'on');
    if (scratch) {
      field.setAttribute('aria-hidden', 'true');
      field.tabIndex = -1;
      field.style.cssText = 'position:fixed;left:-10000px;top:0;width:400px;';
    } else {
      field.setAttribute('aria-label', 'Equation line');
      field.addEventListener('input', () => {
        applySlotStyle(field);
        syncFromField();
      });
      field.addEventListener('selection-change', () => {
        requestAnimationFrame(updateMatches); // Brackets beside the caret.
        if (field === mathfield) revealCaret();
        // MathLive may still move the selection of the line it captured a drag in: the selection
        // across lines is shown again once it is done.
        if (span) { requestAnimationFrame(() => { if (span) paintSpan(); }); return; }
        if (composing?.mode === 'math' || field !== mathfield || restoringPlaceholders) return;
        if (restorePlaceholders()) syncFromField();
        selectAdjacentPlaceholder();
        selectWholeAtoms();
      });
      field.addEventListener('focusin', () => { mathfield = field; });
      field.addEventListener('mode-change', () => markTextMode(field));
    }
    const mounted = new Promise(resolve => field.addEventListener('mount', resolve, { once: true }));
    (scratch ? document.body : fieldHost).insertBefore(field, scratch ? null : before);
    await mounted;
    field.menuItems = [];
    field.maxMatrixCols = 20;
    field.mathModeSpace = '\\,\\,'; // Space, as classic editors write it.
    field.inlineShortcuts = INLINE_SHORTCUTS;
    field.macros = { ...field.macros, vtraw: RAW_MACRO };
    // A typed / is a slash, as in classic editors (MathLive would make a fraction).
    field.keybindings = field.keybindings.filter(binding => !['/', '[NumpadDivide]'].includes(binding.key));
    field.letterShapeStyle = 'tex';
    if (scratch) return field;
    field.onScrollIntoView = () => { if (field === mathfield) revealCaret(); };
    field.shadowRoot.append(h('style', { textContent: FIELD_CSS }));
    // Our own selection boxes and lower caret, added to the content, trigger no redraw.
    const own = node => node.classList?.contains('vt-selection') || node.classList?.contains('vt-caret-row');
    new MutationObserver(records => {
      tagSlots(field);
      markFences(field);
      scheduleAlignment();
      if (records.some(record => ![...record.addedNodes, ...record.removedNodes].every(own) ||
          (record.type === 'attributes' && !own(record.target)))) {
        drawScriptSelection(field);
        drawCaret(field);
      }
    }).observe(field.shadowRoot, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    styleField(field);
    return field;
  }

  async function insertLine(index) {
    const field = await createField({ before: lines[index] ?? null });
    lines.splice(index, 0, field);
    return field;
  }

  /** Removes a line; if it has focus, `next` takes it first (MathLive fails to blur a detached field). */
  function removeLine(field, next) {
    if (field.hasFocus() && next) next.focus();
    lines.splice(lines.indexOf(field), 1);
    if (mathfield === field) mathfield = next ?? lines[0] ?? null;
    field.remove();
    scheduleAlignment();
  }

  /**
   * Replaces a line's contents. MathLive 0.109 can keep invisible empty groups across setValue()
   * after some insertions: when the result differs from a clean field's, the line is rebuilt.
   */
  async function setLineValue(index, latex) {
    const field = lines[index];
    const options = { silenceNotifications: true, format: 'latex', mode: 'math' };
    field.mode = 'math'; // Leaves text mode, as after inserting \text{}.
    field.setValue(latex, options);
    scratchField.setValue(latex, options);
    if (field.getValue('latex') === scratchField.getValue('latex')) return field;
    const hadFocus = field.hasFocus();
    field.style.display = 'none';
    const fresh = await createField({ before: field });
    fresh.setValue(latex, options);
    lines[index] = fresh;
    if (mathfield === field) mathfield = fresh;
    if (hadFocus) fresh.focus(); // Before the old line goes.
    field.remove();
    return fresh;
  }

  /** Shows `latex` (lines separated by newlines) in the editor. */
  async function setDocumentLatex(latex) {
    if (composing?.mode === 'math') closeComposition({ keepPreedit: true }); // Replaced anyway.
    endSpan();
    const parts = splitLines(cleanLatex(latex));
    loading = true;
    try {
      while (lines.length < parts.length) await insertLine(lines.length);
      while (lines.length > parts.length) removeLine(lines.at(-1), lines.at(-2));
      for (let index = 0; index < parts.length; index += 1) {
        restorePlaceholders(await setLineValue(index, parts[index])); // Empty slots ({}) get their blocks.
      }
    } finally {
      loading = false;
    }
    if (!lines.includes(mathfield)) mathfield = lines[0];
  }

  /** The document as LaTeX: one line per equation line, \\ on a line of its own between them. */
  const documentLatex = () => lines.map(field => withoutPlaceholders(portableLatex(field.getValue('latex')))).join(LINE_BREAK);

  // ---------------------------------------------------------------- structural editing
  //
  // Classic equation-editor behavior on MathLive's internal model (the bundled version is pinned):
  // empty slots keep a placeholder, Backspace selects a structure before deleting it, Tab walks the
  // slots, the arrows move between slots and lines, Return starts a line.

  const SCRIPT_BRANCHES = ['superscript', 'subscript'];
  const LARGE_OPERATORS = new Set(['extensible-symbol', 'mop', 'operator']);
  let restoringPlaceholders = false; // Our own model changes, which the handlers ignore.
  let Placeholder = null; // MathLive's class of empty slots (see VTLayout.install).

  function fieldModel(field = mathfield) {
    const model = field?._mathfield?.model;
    return model && typeof model.offsetOf === 'function' && model.root ? model : null;
  }

  const sameBranch = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const inBranch = (atom, owner, branch) => atom.parent === owner && sameBranch(atom.parentBranch, branch);
  const branchAtoms = (atom, branch) => { try { return atom.branch(branch) ?? []; } catch (_) { return []; } };
  const isMiddle = atom => atom?.type === 'delim' && atom.command === '\\middle';
  const hasMiddle = atom => atom?.type === 'leftright' && branchAtoms(atom, 'body').some(isMiddle);
  const hasNoAtoms = (atom, branch) => branchAtoms(atom, branch).every(child => child.type === 'first');
  const isSlotEmpty = (atom, branch) => branchAtoms(atom, branch)
    .every(child => child.type === 'first' || child.type === 'placeholder' || isMiddle(child));
  const isStructure = atom => !!atom && atom.type !== 'first' && (atom.branches?.length ?? 0) > 0;
  const hasOwnSlots = atom => (atom.branches ?? []).some(branch => !SCRIPT_BRANCHES.includes(branch));
  /** Scripts that MathLive keeps as an atom of their own after the base (x, then ^{2}). */
  const isScripts = atom => atom?.type === 'subsup';
  /** Structures whose slots are above one another, which ← and → leave from either slot, as in AxMath. */
  const leftSideways = atom => isScripts(atom) || atom?.type === 'genfrac';

  /**
   * In \left…\middle…\right each \middle separates two slots of one branch: the atoms of the slot
   * holding `atom` (the atom before the caret) and the boundary before them (\middle or the start).
   */
  function segmentAt(atom) {
    const siblings = branchAtoms(atom.parent, atom.parentBranch);
    let index = siblings.indexOf(atom);
    while (index > 0 && !isMiddle(siblings[index]) && siblings[index].type !== 'first') index -= 1;
    const atoms = [];
    for (let next = index + 1; next < siblings.length && !isMiddle(siblings[next]); next += 1) atoms.push(siblings[next]);
    return { boundary: siblings[index], atoms };
  }

  /** The atom before the caret, or the selected placeholder. */
  const caretAtom = model => (model.selectionIsPlaceholder ? model.at(Math.max(...model.selection.ranges[0])) : model.at(model.position));

  /** The operand of ∑ or ∫: a braced group (\sum_{}^{}{}), or in older documents an empty slot. */
  function operandOf(atom) {
    const next = atom?.rightSibling;
    if (next?.type === 'placeholder') return LARGE_OPERATORS.has(atom?.type) ? next : null;
    return next?.type === 'group' && atom?.type === 'extensible-symbol' ? next : null; // Not \lim, \sin.
  }

  /** The operator whose operand `group` is, or null. */
  const operatorOf = group => (group?.type === 'group' && operandOf(group.leftSibling) === group ? group.leftSibling : null);

  /** The offsets around an atom (an operator with its operand). */
  const atomRange = (model, atom) => [model.offsetOf(atom) - (atom.children?.length ?? 0) - 1, model.offsetOf(operandOf(atom) ?? atom)];

  const selectPlaceholderAt = offset => { mathfield.selection = { ranges: [[offset - 1, offset]] }; };

  /** Moves the caret to `offset`, onto an adjacent placeholder so that typing replaces it. */
  function moveCaretTo(offset) {
    const model = fieldModel();
    const next = model.at(offset + 1);
    if (model.at(offset)?.type === 'placeholder') selectPlaceholderAt(offset);
    else if (next?.type === 'placeholder' && next.parent === model.at(offset)?.parent) selectPlaceholderAt(offset + 1);
    else mathfield.position = offset;
  }

  /** A caret beside an empty slot's placeholder selects it: the slot is one unit. */
  function selectAdjacentPlaceholder() {
    const model = fieldModel();
    if (!model?.selectionIsCollapsed) return;
    const here = model.at(model.position);
    if (here?.type === 'placeholder') selectPlaceholderAt(model.position);
    else if (here?.rightSibling?.type === 'placeholder') selectPlaceholderAt(model.offsetOf(here.rightSibling));
  }

  /** Tells MathLive the model was changed, then runs `after`, ignored by our handlers. */
  function quietly(model, after) {
    restoringPlaceholders = true;
    try {
      model.contentDidChange({ inputType: 'insertText' });
      after?.();
    } finally {
      restoringPlaceholders = false;
    }
    return true;
  }

  /** The slot whose placeholder is selected in `field`, if it has the caret. */
  const selectedSlot = (field, model) => (field === mathfield && model.selectionIsPlaceholder ? caretAtom(model) : null);

  /**
   * Puts the operand of ∑ or ∫ back into its braces, so that it keeps its extent once filled:
   * MathLive reduces a group holding only a placeholder to the placeholder.
   */
  function groupOperands(field = mathfield) {
    const model = fieldModel(field);
    if (!model || !Placeholder || restoringPlaceholders) return false;
    const bare = model.atoms.filter(atom => atom.type === 'placeholder' && atom.leftSibling?.type === 'extensible-symbol');
    if (!bare.length) return false;
    const selected = selectedSlot(field, model);
    let select = null;
    for (const placeholder of bare) {
      scratchField.setValue('{x}', { silenceNotifications: true });
      const scratch = fieldModel(scratchField);
      const group = scratch?.root.body.find(atom => atom.type === 'group');
      if (!group) return false;
      scratch.root.removeChild(group);
      const content = group.body.find(atom => atom.type !== 'first');
      const inner = new Placeholder();
      group.addChildAfter(inner, content);
      group.removeChild(content);
      placeholder.parent.addChildAfter(group, placeholder);
      placeholder.parent.removeChild(placeholder);
      if (placeholder === selected) select = inner;
    }
    scratchField.position = 0; // Its group was taken: a caret past its end would fail to draw.
    return quietly(model, () => { if (select) selectPlaceholderAt(model.offsetOf(select)); });
  }

  /** {a_{1}^{2}}_{3}: the group goes, as classic editors keep the row flat (a, its scripts, the next ones). */
  function flattenScriptGroups(field) {
    const model = fieldModel(field);
    const groups = model.atoms.filter(atom => atom.type === 'group' && isScripts(atom.rightSibling) &&
      isScripts(branchAtoms(atom, 'body').at(-1)) && !(atom.branches ?? []).some(branch => SCRIPT_BRANCHES.includes(branch)));
    if (!groups.length) return false;
    for (const group of groups) {
      let previous = group;
      for (const child of branchAtoms(group, 'body').filter(atom => atom.type !== 'first')) {
        group.removeChild(child);
        group.parent.addChildAfter(child, previous);
        previous = child;
      }
      group.parent.removeChild(group);
    }
    return quietly(model);
  }

  /** An empty matrix cell, written {}, comes back as a group that would brace what is typed: it gets a slot. */
  function ungroupCells(field = mathfield) {
    const model = fieldModel(field);
    if (!model || !Placeholder || restoringPlaceholders) return false;
    const empty = model.atoms.filter(atom => atom.type === 'group' && atom.parent?.type === 'array' &&
      Array.isArray(atom.parentBranch) && !atom.branches.some(branch => SCRIPT_BRANCHES.includes(branch)) &&
      isSlotEmpty(atom, 'body') && branchAtoms(atom.parent, atom.parentBranch).length === 2);
    if (!empty.length) return false;
    const selected = selectedSlot(field, model);
    let select = null;
    for (const group of empty) {
      const slot = new Placeholder();
      if (selected?.parent === group) select = slot;
      group.parent.setCell(group.parentBranch[0], group.parentBranch[1], [slot]);
    }
    return quietly(model, () => { if (select) selectPlaceholderAt(model.offsetOf(select)); });
  }

  /**
   * Puts a placeholder into every empty slot of `field` (an empty {} too, but not a prescript's base),
   * and repairs groups (see above). The caret keeps its place, in an empty slot on the new
   * placeholder. True if anything changed.
   */
  function restorePlaceholders(field = mathfield) {
    const model = fieldModel(field);
    if (!model || !Placeholder || restoringPlaceholders) return false;
    const grouped = flattenScriptGroups(field) | ungroupCells(field) | groupOperands(field);
    if (field === mathfield && !model.selectionIsCollapsed) return grouped;
    const anchor = model.at(model.position);
    let anchorPlaceholder = null;
    let changed = false;
    const fill = (atom, after, branch) => {
      const placeholder = new Placeholder();
      if (after) atom.addChildAfter(placeholder, after);
      else atom.addChild(placeholder, branch);
      changed = true;
      return placeholder;
    };
    for (const atom of model.atoms) {
      if (atom.isRoot || atom.mode === 'text' || !atom.branches?.length) continue;
      // simplewick's empty first and last arguments are spacing, not operands.
      if (atom.type === 'group' && /^\\[ab]contracted$/.test(atom.parent?.command || '') &&
          [0, 2].includes(atom.parent.body.filter(child => child.type !== 'first').indexOf(atom))) continue;
      if (hasMiddle(atom)) { // A placeholder for each slot between \middle bars.
        for (const boundary of branchAtoms(atom, 'body').filter(child => child.type === 'first' || isMiddle(child))) {
          if (segmentAt(boundary).atoms.length) continue;
          const placeholder = fill(atom, boundary);
          if (anchor === boundary) anchorPlaceholder = placeholder;
        }
        continue;
      }
      const prescriptBase = atom.type === 'group' && atom.branches.some(branch => SCRIPT_BRANCHES.includes(branch));
      for (const branch of atom.branches) {
        if ((prescriptBase && branch === 'body') || !hasNoAtoms(atom, branch)) continue;
        const placeholder = fill(atom, null, branch);
        if (anchor?.type === 'first' && inBranch(anchor, atom, branch)) anchorPlaceholder = placeholder;
      }
    }
    if (!changed) return grouped;
    return quietly(model, () => {
      if (field !== mathfield) return;
      if (anchorPlaceholder) selectPlaceholderAt(model.offsetOf(anchorPlaceholder));
      else mathfield.position = model.offsetOf(anchor);
    });
  }

  /**
   * A selection is made of whole elements of one row, as in classic editors: ends at different depths
   * (a drag from a letter into a script) widen to the elements of the row holding both.
   */
  function selectWholeAtoms() {
    const model = fieldModel();
    if (!model || !hasSelection(model)) return;
    const [start, end] = selectionRange(model);
    const first = model.at(start + 1);
    const last = model.at(end);
    if (!first || !last || inBranch(first, last.parent, last.parentBranch)) return;
    const ancestors = atom => { const chain = []; for (let node = atom; node; node = node.parent) chain.push(node); return chain; };
    const lastChain = ancestors(last);
    // The innermost row holding both: climb from the first end to a node beside one above the last end.
    let from = null;
    let to = null;
    for (let node = first; node?.parent && !from; node = node.parent) {
      const sibling = lastChain.find(other => inBranch(other, node.parent, node.parentBranch));
      if (sibling) [from, to] = [node, sibling];
    }
    if (!from) return;
    const range = [atomRange(model, from)[0], model.offsetOf(to)];
    if (range[0] !== start || range[1] !== end) {
      mathfield.selection = { ranges: [range], direction: model.position < model.anchor ? 'backward' : 'forward' };
    }
  }

  /**
   * The caret's row if it is an empty row of a one-column matrix (a column vector, the lines of
   * \begin{array}{c}), which classic editors treat like a line.
   */
  function emptyColumnRow(model, atom) {
    const array = atom?.parent;
    if (array?.type !== 'array' || array.colCount !== 1 || !Array.isArray(atom.parentBranch)) return null;
    if (hasSelection(model) || !isSlotEmpty(array, atom.parentBranch)) return null;
    return { array, row: atom.parentBranch[0] };
  }

  /**
   * Deletes a row of a one-column matrix; the caret goes to the end of the row above (direction -1)
   * or the start of the one below (+1). A matrix left with one cell gives way to its content, inside
   * the matrix's delimiters if it has any: \left(X\right).
   */
  function deleteColumnRow(array, row, direction) {
    let model = fieldModel();
    moveCaretTo(model.offsetOf(branchAtoms(array, [row, 0]).at(-1)));
    mathfield.executeCommand('removeRow');
    model = fieldModel();
    if (array.rowCount === 1) {
      const cell = branchAtoms(array, [0, 0]).filter(atom => atom.type !== 'first');
      const content = cell.length ? mathfield.getValue(model.offsetOf(cell[0]) - 1, model.offsetOf(cell.at(-1)), 'latex') : '';
      const delimited = array.leftDelim && array.leftDelim !== '.';
      const latex = delimited ? `\\left${array.leftDelim}${content || '\\placeholder{}'}\\right${array.rightDelim || '.'}` : content;
      replaceRange(atomRange(model, array), latex || '\\placeholder{}');
      if (delimited) moveCaretTo(mathfield.position - 1); // In the brackets, after the content.
    } else {
      const target = branchAtoms(array, [direction < 0 ? row - 1 : row, 0]);
      moveCaretTo(model.offsetOf(direction < 0 ? target.at(-1) : target[0]));
    }
    syncFromField();
  }

  /**
   * A character typed over a font command's slot (\mathbb{▢}…) would lose the font the slot carries:
   * noteSlotStyle notes it on keydown, applySlotStyle gives it to the character once it is in.
   * \boldsymbol{▢} and \mathbf{▢} carry the same style, so their command is noted on insertion.
   */
  let slotStyle = null;
  const boldSlots = new WeakMap();
  const BOLD_SLOT_FONTS = {
    boldsymbol: { variant: 'main', variantStyle: 'bold' },
    mathbf: { variant: 'normal', variantStyle: 'bold' },
  };

  function noteSlotStyle(event) {
    slotStyle = null;
    const model = fieldModel();
    if (event.key.length !== 1 || !plain(event) || !model?.selectionIsPlaceholder || !lineOf(event)) return;
    const slot = caretAtom(model);
    const style = slot?.style ?? {};
    const font = BOLD_SLOT_FONTS[boldSlots.get(slot)] ??
      Object.fromEntries(['variant', 'variantStyle'].filter(key => style[key]).map(key => [key, style[key]]));
    if (Object.keys(font).length) slotStyle = { field: mathfield, font };
  }

  function applySlotStyle(field) {
    if (slotStyle?.field !== field) return;
    const { font } = slotStyle;
    slotStyle = null;
    const model = fieldModel(field);
    const position = model?.position ?? 0;
    if (position > 0 && model.at(position)?.type !== 'first') field.applyStyle(font, { range: [position - 1, position] });
  }

  /** A structure's slots in the order the arrows visit them: a lower limit before the upper one. */
  function slotOrder(atom) {
    const branches = atom?.branches ?? [];
    // → enters scripts' subscript, ← their superscript.
    if (isScripts(atom)) return ['subscript', 'superscript'].filter(branch => branches.includes(branch));
    if (!LARGE_OPERATORS.has(atom.type)) return branches;
    const rank = branch => ({ subscript: 0, superscript: 1 })[branch] ?? 2;
    return [...branches].sort((a, b) => rank(a) - rank(b));
  }

  /** Deletes a structure (of scripts, only them: the base stays), the caret where it was. */
  function deleteStructure(model, atom) {
    const base = isScripts(atom) ? atom.leftSibling : null;
    mathfield.selection = { ranges: [atomRange(model, atom)] };
    mathfield.executeCommand('deleteBackward');
    // A base grouped for these scripts ({a^{1}}_{2}) needs its braces no more.
    const after = fieldModel();
    const group = base?.type === 'group' && after.at(after.position);
    if (group === base && !isScripts(group.rightSibling) && branchAtoms(group, 'body').some(child => child.type !== 'first')) {
      const range = atomRange(after, group);
      replaceRange(range, mathfield.getValue(range[0], range[1], 'latex').replace(/^\{([^]*)\}$/, '$1'));
    }
    syncFromField();
  }

  let pendingDelete = null; // The structure a first Backspace selected; a second one deletes it.

  function selectForDeletion(model, atom) {
    const range = atomRange(model, atom);
    mathfield.selection = { ranges: [range] };
    pendingDelete = { field: mathfield, atom, start: range[0], end: range[1] };
    return true;
  }

  /**
   * Backspace as in classic equation editors: in an empty slot, or at the start of a filled one, it
   * selects the slot's structure (a second Backspace deletes it); right after a structure it deletes
   * the whole structure, and after scripts only the scripts.
   */
  function backspace() {
    const model = fieldModel();
    if (!model) return false;
    const [start, end] = selectionRange(model);
    if (pendingDelete?.field === mathfield && pendingDelete.start === start && pendingDelete.end === end) {
      const { atom } = pendingDelete;
      pendingDelete = null;
      deleteStructure(model, atom);
      return true;
    }
    pendingDelete = null;
    if (hasSelection(model)) return false;
    const atom = caretAtom(model);
    const slotOwner = atom?.parent && !atom.parent.isRoot ? atom.parent : null;

    // In the empty operand of ∑: the operator goes with it.
    if (model.selectionIsPlaceholder && atom?.parent?.isRoot && LARGE_OPERATORS.has(atom.leftSibling?.type)) {
      return selectForDeletion(model, atom.leftSibling);
    }
    // Between \middle bars: an empty slot selects the bracket; at a filled slot's start the caret goes to the end of the one before.
    if (atom && hasMiddle(atom.parent)) {
      if (segmentAt(atom).atoms.every(child => child.type === 'placeholder')) return selectForDeletion(model, atom.parent);
      if (model.selectionIsCollapsed && isMiddle(atom)) { moveCaretTo(model.offsetOf(atom.leftSibling)); return true; }
    }
    // An empty row of a one-column matrix (not the first) goes, like an empty line.
    if (emptyColumnRow(model, atom)?.row > 0) {
      deleteColumnRow(atom.parent, atom.parentBranch[0], -1);
      return true;
    }
    // In an empty slot, or at the start of a filled one: the structure is selected.
    if (slotOwner && (isSlotEmpty(slotOwner, atom.parentBranch) ? ['first', 'placeholder'].includes(atom.type)
      : model.selectionIsCollapsed && atom.type === 'first')) {
      return selectForDeletion(model, operatorOf(slotOwner) ?? slotOwner);
    }

    if (!model.selectionIsCollapsed) return false;
    let before = model.at(model.position);
    if (before?.command === '\\,' && before.leftSibling?.command === '\\,') { // A typed space (\,\,) goes as one.
      mathfield.selection = { ranges: [[model.position - 2, model.position]] };
      mathfield.executeCommand('deleteBackward');
      syncFromField();
      return true;
    }
    if (before?.type === 'placeholder' && LARGE_OPERATORS.has(before.leftSibling?.type)) before = before.leftSibling;
    before = operatorOf(before) ?? before;
    if (!isStructure(before)) return false;
    if (ACCENTS.has(before.command?.slice(1))) { // The accent goes, what it was on stays: \hat{V} → V.
      const body = branchAtoms(before, 'body');
      const inner = body.length > 1 ? mathfield.getValue(model.offsetOf(body[0]), model.offsetOf(body.at(-1)), 'latex') : '';
      replaceRange(atomRange(model, before), inner);
      syncFromField();
      return true;
    }
    if (!isScripts(before) && !hasOwnSlots(before) && !LARGE_OPERATORS.has(before.type)) {
      // A symbol carrying its scripts itself: into the last script.
      moveCaretTo(model.offsetOf(branchAtoms(before, slotOrder(before).at(-1)).at(-1)));
      return true;
    }
    deleteStructure(model, before);
    return true;
  }

  /** ⇧← / ⇧→: the selection grows or shrinks by whole elements of its row. */
  function extendHorizontally(direction) {
    const model = fieldModel();
    if (!model || model.selectionIsPlaceholder) return false;
    const here = model.at(model.position);
    const anchor = model.at(model.anchor);
    // Out of a slot MathLive moves, and selectWholeAtoms widens its selection to the structure.
    if (!here || !anchor || !inBranch(here, anchor.parent, anchor.parentBranch)) return false;
    const atom = direction > 0 ? here.rightSibling : here;
    if (!atom || atom.type === 'first') return false;
    const focus = direction > 0 ? model.offsetOf(operandOf(atom) ?? atom) : atomRange(model, atom)[0];
    mathfield.selection = { ranges: [ordered([model.anchor, focus])], direction: focus < model.anchor ? 'backward' : 'forward' };
    return true;
  }

  /**
   * ← / →: one step in slot order. A selected placeholder is a caret in its empty slot; at a line's
   * end the caret goes on to the next line.
   */
  function moveHorizontally(direction) {
    const model = fieldModel();
    if (!model) return false;
    const [start, end] = selectionRange(model);
    if (hasSelection(model)) {
      mathfield.position = direction > 0 ? end : start;
      return true;
    }
    if (crossTextEdge(model, direction)) return true;
    const here = model.at(model.selectionIsPlaceholder ? (direction > 0 ? end : start) : model.position);
    // Into raw text left in the equation: it opens, the caret at that side.
    if (model.selectionIsCollapsed && direction > 0 && isRaw(here?.rightSibling)) return openRaw(here.rightSibling, 0);
    if (model.selectionIsCollapsed && direction < 0 && isRaw(here)) return openRaw(here, 'end');
    const lineIndex = lines.indexOf(mathfield);
    const enterSlot = (owner, branch, atEnd) => {
      const atoms = branchAtoms(owner, branch);
      moveCaretTo(model.offsetOf(atEnd ? atoms.at(-1) : atoms[0]));
    };
    /** Into the operand of an operator without limits (\int{…}), which is one unit with it. */
    const enterOperand = owner => {
      const operand = operandOf(owner);
      if (operand?.type === 'group') enterSlot(operand, 'body', false);
      else if (operand) selectPlaceholderAt(model.offsetOf(operand));
      return !!operand;
    };
    const neighborSlot = (owner, step) => {
      const order = slotOrder(owner);
      return leftSideways(owner) ? undefined : order[order.findIndex(branch => sameBranch(branch, here.parentBranch)) + step];
    };
    if (direction > 0) {
      const next = here.rightSibling;
      if (isMiddle(next)) moveCaretTo(model.offsetOf(next)); // Into the next slot of the bracket.
      else if (next?.type === 'placeholder') selectPlaceholderAt(model.offsetOf(next));
      else if (isStructure(next)) enterSlot(next, slotOrder(next)[0], false);
      else if (next && !enterOperand(next)) mathfield.position = model.offsetOf(next);
      if (next) return true;
      const owner = here.parent;
      if (!owner || owner.isRoot) return moveToLine(lineIndex + 1, 0, 'start') || true;
      const following = neighborSlot(owner, 1);
      if (following !== undefined) enterSlot(owner, following, false);
      else if (!enterOperand(owner)) mathfield.position = model.offsetOf(owner); // From the limits into the operand, or out.
      return true;
    }
    if (isMiddle(here)) moveCaretTo(model.offsetOf(here.leftSibling)); // Into the previous slot of the bracket.
    else if (here.type === 'placeholder') selectPlaceholderAt(model.offsetOf(here));
    else if (isStructure(here)) enterSlot(here, slotOrder(here).at(-1), true);
    else if (here.type !== 'first') mathfield.position = model.offsetOf(here.leftSibling);
    if (here.type !== 'first') return true;
    const owner = here.parent;
    if (!owner || owner.isRoot) return moveToLine(lineIndex - 1, 0, 'end') || true;
    const preceding = neighborSlot(owner, -1);
    const operator = operatorOf(owner);
    if (preceding !== undefined) enterSlot(owner, preceding, true);
    else if (isStructure(operator)) enterSlot(operator, slotOrder(operator).at(-1), true); // Operand → upper limit.
    else mathfield.position = model.offsetOf((operator ?? owner).leftSibling); // Out, before an operator too.
    return true;
  }

  /**
   * Tab / ⇧Tab: the next or previous slot of the structure, then out of it. Scripts go superscript,
   * subscript, out, as in AxMath; ⇧Tab in a superscript stays (rather than stop between base and
   * scripts).
   */
  function moveToSlot(direction) {
    const model = fieldModel();
    if (!model) return false;
    if (direction > 0 && crossTextEdge(model, direction)) return true;
    let atom = caretAtom(model);
    if (moveToCell(model, atom, direction)) return true;
    let owner = atom?.parent;
    // A plain {} group is a slot of its row, not a structure: \lim_{{□}\to{□}}.
    while (owner && !owner.isRoot && owner.type === 'group' && !operatorOf(owner) && owner.parent) {
      atom = owner;
      owner = owner.parent;
    }
    const [start, end] = selectionRange(model);
    /** Selects the first placeholder from `offset` on in the direction that `accept`s; false if none. */
    const nextPlaceholder = (offset, accept = () => true) => {
      for (; offset >= 0 && offset <= model.lastOffset; offset += direction) {
        const candidate = model.at(offset);
        if (candidate?.type === 'placeholder' && accept(candidate)) { selectPlaceholderAt(offset); return true; }
      }
      return false;
    };
    if (!owner || owner.isRoot) {
      // With no slot left Tab stays (MathLive would move the focus out of the equation).
      nextPlaceholder(direction > 0 ? end + 1 : start - 1);
      return true;
    }
    if (hasMiddle(owner)) {
      const boundaries = branchAtoms(owner, 'body').filter(child => child.type === 'first' || isMiddle(child));
      const target = boundaries[boundaries.indexOf(segmentAt(atom).boundary) + direction];
      if (target) moveCaretTo(model.offsetOf(segmentAt(target).atoms.at(-1) ?? target));
      else mathfield.position = model.offsetOf(direction > 0 ? owner : owner.leftSibling);
      return true;
    }
    // An empty slot in the caret's own branch comes before the next branch: \lim_{□\to□}.
    const inRow = candidate => {
      let child = candidate;
      while (child && child.parent !== owner) child = child.parent;
      return !!child && sameBranch(child.parentBranch, atom.parentBranch);
    };
    if (nextPlaceholder(direction > 0 ? end + 1 : start, inRow)) return true;
    const order = isScripts(owner) ? slotOrder(owner).reverse() : slotOrder(owner);
    const target = order[order.findIndex(branch => sameBranch(branch, atom.parentBranch)) + direction];
    const operand = operandOf(owner)?.type === 'group' ? operandOf(owner) : null;
    const operator = operatorOf(owner);
    const toEnd = (owner, branch) => moveCaretTo(model.offsetOf(branchAtoms(owner, branch).at(-1)));
    if (target !== undefined) toEnd(owner, target);
    else if (direction > 0 && operand) toEnd(operand, 'body'); // Limits → operand.
    else if (direction < 0 && isStructure(operator)) toEnd(operator, slotOrder(operator).at(-1)); // Operand → upper limit.
    else if (direction < 0 && isScripts(owner)) return true;
    else if (direction > 0 && owner.rightSibling?.type === 'group') toEnd(owner.rightSibling, 'body'); // \lim_{x\to0}{□}.
    else mathfield.position = model.offsetOf(direction > 0 ? owner : (operator ?? owner).leftSibling);
    return true;
  }

  /**
   * \text{…} is only text-mode atoms in their slot, so the text's end and the slot's end after it
   * are one offset, told apart by MathLive's mode: → (and Tab) at the end of text first leave the
   * text, so that H_{\text{abc}|} comes before H_{\text{abc}}|; ← there goes back in.
   */
  function crossTextEdge(model, direction) {
    if (!model.selectionIsCollapsed) return false;
    const before = model.at(model.position);
    if (before?.mode !== 'text') return false;
    if (direction > 0 && mathfield.mode === 'text' && before.rightSibling?.mode !== 'text') mathfield.mode = 'math';
    else if (direction < 0 && mathfield.mode === 'math') mathfield.mode = 'text';
    else return false;
    markTextMode(mathfield);
    return true;
  }

  /**
   * Tab / ⇧Tab in a matrix cell: the next or previous cell, row by row, then out of the matrix; an
   * empty cell's slot is selected, a filled cell gets the caret at its end. False if not in a cell.
   */
  function moveToCell(model, atom, direction) {
    // In a cell, or in the empty {} group of an empty cell.
    const inCell = atom?.parent?.type === 'array' ? atom : atom?.parent?.type === 'group' && atom.parent.parent?.type === 'array' ? atom.parent : null;
    if (!inCell || !Array.isArray(inCell.parentBranch)) return false;
    const array = inCell.parent;
    const cells = [];
    for (let row = 0; row < array.rowCount; row += 1) {
      for (let col = 0; col < array.colCount; col += 1) if (branchAtoms(array, [row, col]).length) cells.push([row, col]);
    }
    const [row, col] = inCell.parentBranch;
    const target = cells[cells.findIndex(([r, c]) => r === row && c === col) + direction];
    if (!target) {
      mathfield.position = model.offsetOf(direction > 0 ? array : array.leftSibling);
      return true;
    }
    const atoms = branchAtoms(array, target);
    const group = atoms.length === 2 && atoms[1].type === 'group' && isSlotEmpty(atoms[1], 'body') ? atoms[1] : null;
    const slot = (group ? branchAtoms(group, 'body') : atoms).find(child => child.type === 'placeholder');
    if (slot) selectPlaceholderAt(model.offsetOf(slot));
    else moveCaretTo(model.offsetOf(atoms.at(-1)));
    return true;
  }

  function caretPoint(model, offset) {
    const atom = model.at(offset);
    const element = atom && mathfield._mathfield.getHTMLElement?.(atom);
    if (!element) return null;
    const box = element.getBoundingClientRect();
    return { x: atom.type === 'first' ? box.left : box.right, y: box.top + box.height / 2 };
  }

  /** ↑ / ↓: the nearest position above (direction -1) or below (+1), or else the next line. */
  function moveVertically(direction) {
    const model = fieldModel();
    if (!model || hasSelection(model)) return false;
    // Right after scripts, into the upper or lower one, at its end. (Scripts may have no element of their own.)
    const here = model.at(model.position);
    if (model.selectionIsCollapsed) {
      const atoms = branchAtoms(here, direction < 0 ? 'superscript' : 'subscript');
      if (atoms.length) { moveCaretTo(model.offsetOf(atoms.at(-1))); return true; }
    }
    const origin = caretPoint(model, model.position);
    if (!origin) return false;
    // Rows around the caret's (the line around a fraction, seen from its numerator) count only when
    // nothing else is that way, so that ↓ in a numerator reaches the denominator.
    const enclosing = new Set();
    for (let atom = here.parent?.parent; atom; atom = atom.parent) enclosing.add(atom);
    // In the structures of the caret's own row (a √ just before it) a position must be clearly above or below.
    const inOwnRow = atom => {
      for (let node = atom.parent; node; node = node.parent) if (inBranch(node, here.parent, here.parentBranch)) return true;
      return false;
    };
    const clearly = 0.35 * parseFloat(getComputedStyle(mathfield).fontSize);
    const candidates = [];
    for (let offset = 0; offset <= model.lastOffset; offset += 1) {
      const atom = model.at(offset);
      if (inBranch(atom, here.parent, here.parentBranch)) continue; // The caret's own row, even beside a tall ∫.
      const point = caretPoint(model, offset);
      if (!point) continue;
      const distance = (point.y - origin.y) * direction;
      if (distance < (inOwnRow(atom) ? clearly : 4)) continue;
      // Straight above or below is preferred: horizontal distance counts double.
      candidates.push({ offset, score: distance + 2 * Math.abs(point.x - origin.x), outer: enclosing.has(atom.parent) });
    }
    const inner = candidates.filter(candidate => !candidate.outer);
    const best = (inner.length ? inner : candidates).reduce((a, b) => (a && a.score <= b.score ? a : b), null);
    if (best) { moveCaretTo(best.offset); return true; }
    return moveToLine(lines.indexOf(mathfield) + direction, origin.x);
  }

  /** Focuses another line, the caret nearest to `x` (or at the line's start or end). */
  function moveToLine(index, x, edge = null) {
    const target = lines[index];
    if (!target) return false;
    target.focus();
    mathfield = target;
    if (edge) {
      target.position = edge === 'start' ? 0 : target.lastOffset;
    } else {
      const box = target.getBoundingClientRect();
      moveCaretTo(target.getOffsetFromPoint(x, box.top + box.height / 2));
    }
    return true;
  }

  /** Return: splits the line at the caret (inside a structure, opens a line below). */
  async function splitLine() {
    const model = fieldModel();
    if (!model) return false;
    const index = lines.indexOf(mathfield);
    const position = model.position;
    let tail = '';
    if (model.selectionIsCollapsed && (position === 0 || model.at(position).parent === model.root)) {
      tail = mathfield.getValue(position, mathfield.lastOffset, 'latex');
      await setLineValue(index, mathfield.getValue(0, position, 'latex'));
    }
    const field = await insertLine(index + 1);
    field.setValue(tail, { silenceNotifications: true, format: 'latex' });
    field.focus();
    mathfield = field;
    field.position = 0;
    syncFromField();
    return true;
  }

  /** Joins line `lower` onto the end of line `upper`, the caret at the seam. */
  async function mergeLines(upper, lower) {
    const top = lines[upper];
    const bottom = lines[lower];
    if (!top || !bottom) return false;
    const seam = top.lastOffset;
    const head = top.getValue('latex');
    const tail = bottom.getValue('latex');
    top.focus();
    mathfield = top;
    const merged = await setLineValue(upper, head + glue(head, tail) + tail);
    merged.focus();
    merged.position = seam;
    removeLine(bottom, merged);
    syncFromField();
    return true;
  }

  /**
   * ↩ in a slot, as in classic editors: a script, a limit, a root or a bracket becomes an array whose
   * rows are the slot's contents before and after the caret (a one-column array splits its row the
   * same way, a wider one gets a row). The caret goes to the second row, or stays in the first when
   * nothing came before it. A fraction's or an operand's slot takes no row. Always true: the key is used.
   */
  function slotRows(model) {
    const atom = caretAtom(model);
    const owner = atom.parent;
    // An empty part (or one only an empty slot) is one empty slot.
    const part = (from, to) => {
      const latex = withoutPlaceholders(from < to ? mathfield.getValue(from, to, 'latex') : '');
      return latex.replace(/\{\}|\s/g, '') ? latex : '\\placeholder{}';
    };
    if (owner.type === 'array') {
      if (owner.colCount === 1 && Array.isArray(atom.parentBranch)) splitColumnRow(model, owner, atom.parentBranch[0], part);
      else mathfield.executeCommand('addRowAfter');
      syncFromField();
      return true;
    }
    const branch = atom.parentBranch;
    if (owner.type === 'surd' ? branch !== 'body' : !SCRIPT_BRANCHES.includes(branch) && owner.type !== 'leftright') return true;
    const slot = owner.type === 'leftright' ? segmentAt(atom) : { boundary: branchAtoms(owner, branch)[0], atoms: branchAtoms(owner, branch).slice(1) };
    const start = model.offsetOf(slot.boundary);
    const end = slot.atoms.length ? model.offsetOf(slot.atoms.at(-1)) : start;
    const caret = model.selectionIsPlaceholder ? end : model.position;
    const firstEmpty = part(start, caret) === '\\placeholder{}';
    replaceRange([start, end], `\\begin{array}{${owner.type === 'surd' ? 'l' : 'c'}}${part(start, caret)}\\\\${part(caret, end)}\\end{array}`);
    const after = fieldModel();
    let array = after.at(after.position);
    while (array && array.type !== 'array') array = array.leftSibling?.type === 'array' ? array.leftSibling : array.parent;
    if (array) moveCaretTo(after.offsetOf(branchAtoms(array, [firstEmpty ? 0 : 1, 0])[0]));
    syncFromField();
    return true;
  }

  /** Splits a row of a one-column array at the caret into two (see slotRows). */
  function splitColumnRow(model, array, row, part) {
    const cell = branchAtoms(array, [row, 0]);
    const start = model.offsetOf(cell[0]);
    const end = model.offsetOf(cell.at(-1));
    const caret = model.selectionIsPlaceholder ? end : model.position;
    const before = part(start, caret);
    const rest = part(caret, end);
    const empty = '\\placeholder{}';
    if (rest !== empty) {
      mathfield.selection = { ranges: [[caret, end]] };
      mathfield.executeCommand('deleteBackward');
    }
    moveCaretTo(fieldModel().offsetOf(branchAtoms(array, [row, 0]).at(-1)));
    mathfield.executeCommand('addRowAfter');
    moveCaretTo(fieldModel().offsetOf(branchAtoms(array, [row + 1, 0])[0]));
    if (rest !== empty) replaceRange(null, rest);
    moveCaretTo(fieldModel().offsetOf(branchAtoms(array, [before === empty ? row : row + 1, 0])[0]));
  }

  const BRACKETS = {
    '(': ['(', ')'], ')': ['(', ')'], '[': ['[', ']'], ']': ['[', ']'], '{': ['\\{', '\\}'], '}': ['\\{', '\\}'],
  };

  /** A typed bracket: a \left…\right pair around the selection, or an empty one. True if it was used. */
  function typeBracket(key) {
    const model = fieldModel();
    if (!model || span) return false;
    const [open, close] = BRACKETS[key];
    if (model.selectionIsCollapsed && [')', ']', '}'].includes(key)) {
      // At the end of a bracket's contents the closing bracket steps out.
      const here = model.at(model.position);
      const bracket = here?.parent;
      if (bracket?.type === 'leftright' && !here.rightSibling && bracket.rightDelim === close) {
        mathfield.position = model.offsetOf(bracket);
        return true;
      }
    }
    if (hasSelection(model)) {
      const [start, end] = selectionRange(model);
      replaceRange(null, `\\left${open}${mathfield.getValue(start, end, 'latex')}\\right${close}`);
    } else {
      replaceRange(null, `\\left${open}#0\\right${close}`, 'placeholder');
    }
    syncFromField();
    return true;
  }

  /**
   * A bracket typed over a selection across lines, as in AxMath: the selected lines become the rows of
   * the bracket's slot, and what is around the selection stays around the bracket, on one line. A
   * selection starting at a line's end (or ending at a line's start) makes no empty row there.
   */
  function bracketSpan(key) {
    const [open, close] = BRACKETS[key];
    const { from, to } = span;
    const rows = [];
    for (let index = from.line; index <= to.line; index += 1) {
      const field = lines[index];
      rows.push(lineLatex(field, index === from.line ? from.offset : 0, index === to.line ? to.offset : field.lastOffset).trim());
    }
    if (rows.length > 1 && !rows[0]) rows.shift();
    if (rows.length > 1 && !rows.at(-1)) rows.pop();
    const slot = rows.length > 1
      ? `\\begin{array}{c}${rows.map(row => row || '\\placeholder{}').join('\\\\')}\\end{array}`
      : rows[0] || '\\placeholder{}';
    replaceSpan(`\\left${open}${slot}\\right${close}`);
  }

  /** The keys that work as in classic equation editors. True if handled. */
  function handleEditingKey(event, key) {
    const model = fieldModel();
    if (!model) return key === 'tab'; // Tab stays in the equation.
    const index = lines.indexOf(mathfield);
    const collapsed = model.selectionIsCollapsed;
    const before = collapsed ? model.at(model.position) : null;
    const shift = event.shiftKey;
    switch (key) {
      case 'enter':
        if (shift) return false;
        if (caretAtom(model)?.parent && !caretAtom(model).parent.isRoot) return slotRows(model);
        splitLine();
        return true;
      case 'backspace':
        if (shift) return false;
        if (isRaw(before)) { openRaw(before, 'end'); return handleCompositionKey(event); } // Its last character goes.
        if (collapsed && model.position === 0 && index > 0) { mergeLines(index - 1, index); return true; }
        return backspace();
      case 'space': // After a function name (sin) a space only ends the name, as in classic editors.
        return !shift && FUNCTION_NAMES.has(before?.command?.slice(1));
      case 'forwarddelete': {
        if (isRaw(before?.rightSibling)) { openRaw(before.rightSibling, 0); return handleCompositionKey(event); }
        const empty = emptyColumnRow(model, caretAtom(model));
        if (empty && empty.row < empty.array.rowCount - 1) {
          deleteColumnRow(empty.array, empty.row, 1);
          return true;
        }
        if (collapsed && model.position === mathfield.lastOffset && index < lines.length - 1) {
          mergeLines(index, index + 1);
          return true;
        }
        return false;
      }
      case 'tab':
        return moveToSlot(shift ? -1 : 1);
      case 'up':
      case 'down':
        if (shift) return false;
        moveVertically(key === 'up' ? -1 : 1);
        return true; // With nothing above or below, the caret stays.
      case 'left':
      case 'right':
        return shift ? extendHorizontally(key === 'right' ? 1 : -1) : moveHorizontally(key === 'right' ? 1 : -1);
      default:
        return false;
    }
  }

  function moveInCode(command) {
    const { value, selectionStart } = codeArea;
    const endOfLine = from => (index => (index < 0 ? value.length : index))(value.indexOf('\n', from));
    const lineStart = value.lastIndexOf('\n', selectionStart - 1) + 1;
    const lineEnd = endOfLine(selectionStart);
    const column = selectionStart - lineStart;
    const caret = {
      left: Math.max(0, selectionStart - 1),
      right: Math.min(value.length, selectionStart + 1),
      lineStart,
      lineEnd,
      up: lineStart > 0 ? Math.min(value.lastIndexOf('\n', lineStart - 2) + 1 + column, lineStart - 1) : selectionStart,
      down: lineEnd < value.length ? Math.min(lineEnd + 1 + column, endOfLine(lineEnd + 1)) : selectionStart,
    }[command] ?? selectionStart;
    codeArea.setSelectionRange(caret, caret);
    return true;
  }

  /** The moving shortcuts (⌥A, ⌥D…). */
  function moveCaret(command) {
    if (codeFocused()) return moveInCode(command);
    if (!mathfield) return false;
    mathfield.focus();
    const model = fieldModel();
    if (command === 'up' || command === 'down') {
      if (!moveVertically(command === 'up' ? -1 : 1) && !model) mathfield.executeCommand(command === 'up' ? 'moveUp' : 'moveDown');
      return true;
    }
    if ((command === 'left' || command === 'right') && model) return moveHorizontally(command === 'right' ? 1 : -1);
    mathfield.executeCommand({
      left: 'moveToPreviousChar', right: 'moveToNextChar', lineStart: 'moveToMathfieldStart', lineEnd: 'moveToMathfieldEnd',
    }[command]);
    return true;
  }

  // ---------------------------------------------------------------- undo
  //
  // One history for the document, not one per line, so that line edits are undone too. An entry is
  // the document with the caret. A run of typed characters (or of deletions) is one step, as is
  // everything one event changes.

  const history = { past: [], future: [], current: null, lastKind: null, grouping: false, restoring: false };
  let inputKind = 'other'; // What the key being handled does: 'typing', 'deleting' or 'other'.

  /** Makes the next change a step of its own (a shortcut, a click, a moved caret). */
  function endTypingRun() {
    inputKind = 'other';
    history.lastKind = null;
  }

  function snapshot() {
    const model = fieldModel();
    return { latex: state.latex, line: Math.max(0, lines.indexOf(mathfield)), offset: model ? model.position : 0 };
  }

  const resetHistory = () => Object.assign(history, { past: [], future: [], current: snapshot(), lastKind: null });

  function recordChange() {
    const entry = snapshot();
    if (history.restoring || !history.current) { history.current = entry; return; }
    if (!history.grouping && (inputKind === 'other' || inputKind !== history.lastKind)) {
      history.past.push(history.current);
      if (history.past.length > 500) history.past.shift();
    }
    history.future = [];
    history.current = entry;
    history.lastKind = inputKind;
    if (!history.grouping) {
      history.grouping = true;
      setTimeout(() => { history.grouping = false; });
    }
  }

  /** Undo (-1) or redo (+1); in the code pane, the text area's own. */
  function stepHistory(direction) {
    if (codeFocused()) { document.execCommand(direction < 0 ? 'undo' : 'redo'); return true; }
    if (composing) closeComposition();
    const [from, to] = direction < 0 ? [history.past, history.future] : [history.future, history.past];
    const entry = from.pop();
    if (!entry) return true;
    to.push(history.current);
    history.current = entry;
    history.lastKind = null;
    history.restoring = true;
    endSpan();
    state.latex = entry.latex;
    setDocumentLatex(entry.latex).then(() => {
      codeArea.value = entry.latex;
      const field = lines[Math.min(entry.line, lines.length - 1)];
      field.focus();
      mathfield = field;
      field.position = Math.min(entry.offset, field.lastOffset);
      notifyChange();
      scheduleValidation();
    }).finally(() => { history.restoring = false; });
    return true;
  }

  /** Takes in an edit made in the lines. */
  function syncFromField() {
    if (!mathfield || loading || composing?.mode === 'math') return;
    if (!restoringPlaceholders) restorePlaceholders();
    const latex = documentLatex();
    if (latex === state.latex) return;
    state.latex = latex;
    recordChange();
    if (ui.mode === 'code' && !codeFocused()) codeArea.value = latex; // setMode fills it when shown.
    notifyChange();
    scheduleValidation();
  }

  /** Takes in the code pane's text. */
  function applyCodeNow() {
    clearTimeout(codeTimer);
    codeTimer = null;
    const latex = codeArea.value;
    if (lines.length) setDocumentLatex(latex);
    if (latex !== state.latex) {
      state.latex = latex;
      inputKind = 'other';
      recordChange();
      notifyChange();
    }
    scheduleValidation();
  }

  /** Shows under the code pane whether the document renders, and its size. */
  function scheduleValidation() {
    if (ui.mode !== 'code') return;
    clearTimeout(validationTimer);
    validationTimer = setTimeout(async () => {
      const result = await VTRender.render({ ...state });
      codeStatus.classList.toggle('error', !result.valid && !result.empty);
      codeStatus.textContent = result.valid ? `${result.width} × ${result.height} px`
        : result.empty ? 'Empty equation' : result.error;
    }, 200);
  }

  // ---------------------------------------------------------------- alignment at =
  //
  // AxMath's Align At Equal Symbols: each line stands at its first relation of the equals kind (see
  // VTLatex.ALIGN_RELATIONS) at its top level; the relations' left edges share one column, and a line
  // without one starts at it.

  /** The line's alignment relation, or null. Text and relations in a font or color are not. */
  function alignmentAtom(field) {
    for (const atom of fieldModel(field)?.root.body ?? []) {
      // Typed symbols have the variant 'normal'; \mathrm{=} adds a variant style, \mathbb{} a variant.
      if (atom.mode === 'text' || atom.style?.variantStyle || atom.style?.color ||
          !['normal', 'ams', undefined].includes(atom.style?.variant)) continue;
      if (ALIGN_RELATIONS.has(atom.command)) return atom;
      if (atom.command === '\\not' && /^\\not\s*=$/.test(atom.verbatimLatex ?? '')) return atom;
    }
    return null;
  }

  let alignFrame = 0;
  const scheduleAlignment = () => { alignFrame ||= requestAnimationFrame(alignLines); };

  function alignLines() {
    alignFrame = 0;
    const points = lines.map(field => {
      const atom = state.alignment === 'equals' ? alignmentAtom(field) : null;
      const content = atom && field.shadowRoot?.querySelector('.ML__content');
      const box = content && field._mathfield.getHTMLElement?.(atom)?.getBoundingClientRect();
      return box ? box.left - content.getBoundingClientRect().left : 0;
    });
    const column = Math.max(0, ...points);
    lines.forEach((field, index) => {
      const indent = `${Math.round(column - points[index])}px`;
      if ((field.style.getPropertyValue('--vt-indent') || '0px') !== indent) field.style.setProperty('--vt-indent', indent);
    });
  }

  function setAlignment(alignment) {
    state.alignment = alignment;
    applyPresentation();
    notifyChange();
    scheduleValidation();
    return true;
  }

  // ---------------------------------------------------------------- presentation

  const fieldFontSize = (zoom = ui.zoom) => Math.round(state.fontSize * EDIT_SCALE * zoom);

  function styleField(field) {
    field.style.fontSize = `${fieldFontSize()}px`;
    field.style.color = state.color.toUpperCase() === DEFAULT_INK ? '' : state.color; // The default follows the theme.
    field.defaultMode = state.displayStyle ? 'math' : 'inline-math';
  }

  /**
   * Magnifies the canvas (pinch, as in AxMath), not the document's size; the point of the canvas at
   * `anchor` (client coordinates) stays in place.
   */
  function setZoom(value, anchor = null) {
    const zoom = Math.min(ZOOM_RANGE[1], Math.max(ZOOM_RANGE[0], value));
    const ratio = fieldFontSize(zoom) / fieldFontSize();
    ui.zoom = zoom; // Small steps add up until the size changes.
    store('vt.zoom', String(zoom));
    toast(`${Math.round(zoom * 100)}%`);
    if (ratio === 1 || !lines.length) return;
    // The anchor keeps its place relative to the line beside it, which scales with the font.
    const view = canvas.getBoundingClientRect();
    const point = anchor ?? { x: view.left, y: view.top };
    const content = lineAt(point.y).shadowRoot?.querySelector('.ML__content');
    const before = content?.getBoundingClientRect();
    lines.forEach(styleField);
    scheduleAlignment();
    if (!before) return;
    const after = content.getBoundingClientRect();
    canvas.scrollBy({ left: after.left + (point.x - before.left) * ratio - point.x,
      top: after.top + (point.y - before.top) * ratio - point.y, behavior: 'instant' });
  }

  function applyPresentation() {
    lines.forEach(styleField);
    $('font-size').value = String(state.fontSize);
    $('color').value = state.color.toLowerCase();
    document.querySelector('#toolbar [data-command="alignEquals"]')?.setAttribute('aria-pressed', String(state.alignment === 'equals'));
    scheduleAlignment();
  }

  function setMode(mode, { focus = false } = {}) {
    ui.mode = mode;
    $('symbols-pane').hidden = mode !== 'symbols';
    $('code-pane').hidden = mode !== 'code';
    for (const button of document.querySelectorAll('.segmented button')) {
      button.setAttribute('aria-selected', String(button.dataset.mode === mode));
    }
    if (mode === 'code') {
      codeArea.value = state.latex;
      scheduleValidation();
      if (focus) codeArea.focus();
      updateMatches();
    } else {
      if (codeTimer) applyCodeNow();
      if (focus) mathfield?.focus();
    }
    post('mode', { mode });
    return true;
  }

  function toast(message) {
    const element = $('toast');
    element.textContent = message;
    element.classList.add('visible');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => element.classList.remove('visible'), 1600);
  }

  // ---------------------------------------------------------------- palette

  const withSlots = latex => latex.replace(/#@|#[0-9?]/g, '\\placeholder{}');
  const previewLatex = item => withSlots(item.preview || item.latex);

  /** The height a palette tile gives its glyph, as the stylesheet lays the tile out. */
  function tileRoom(large) {
    const tile = h('button', { className: 'tile' });
    const group = h('section', { className: large ? 'group large' : 'group' }, tile);
    group.style.setProperty('--columns', '1');
    VTRender.offscreen().append(group);
    const style = getComputedStyle(tile);
    const room = tile.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    group.remove();
    return room;
  }

  function itemTitle(item) {
    if (item.action === 'matrix') return 'Custom matrix — choose rows, columns and brackets';
    const keys = combosFor({ insert: item.id }).map(displayCombo);
    return `${item.latex.replace(/#[@0-9?]/g, '□')}${keys.length ? `  (${keys.join(', ')})` : ''}`;
  }

  /** All categories side by side in one horizontally scrolling strip; the tabs jump between them. */
  function renderPalette() {
    const rooms = { small: tileRoom(false), large: tileRoom(true) };
    strip.replaceChildren(...VT_PALETTE.map(category => {
      const large = category.size === 'large';
      const group = h('section', { className: large ? 'group large' : 'group', dataset: { category: category.id, tint: category.tint } },
        ...category.items.map(item => {
          const tile = h('button', { className: 'tile', dataset: { id: item.id } },
            tileGlyph((large ? '\\displaystyle ' : '') + previewLatex(item), large ? rooms.large : rooms.small),
            h('span', { className: 'key' }));
          keepFocus(tile);
          tile.addEventListener('click', () => insertItem(item));
          tile.addEventListener('contextmenu', event => {
            event.preventDefault();
            startRecording({ insert: item.id }, tile, item.id.replace(/-/g, ' '));
          });
          return tile;
        }));
      group.setAttribute('aria-label', category.title);
      // Four rows (two of large tiles), filled row by row.
      group.style.setProperty('--columns', Math.ceil(category.items.length / (large ? 2 : 4)));
      group.style.setProperty('--tint', `var(--tint-${category.tint})`);
      return group;
    }));
    tabs.replaceChildren(...VT_PALETTE.map(category => {
      const button = h('button', { title: category.title, dataset: { category: category.id } }, glyph(category.icon));
      button.setAttribute('role', 'tab');
      keepFocus(button);
      button.addEventListener('click', () => showCategory(category.id, { scroll: true }));
      return button;
    }));
    refreshKeyHints();
  }

  const selectTab = id => { for (const button of tabs.children) button.setAttribute('aria-selected', String(button.dataset.category === id)); };

  function showCategory(id, { scroll = false } = {}) {
    selectTab(id);
    if (scroll) {
      const group = strip.querySelector(`[data-category="${id}"]`);
      strip.scrollTo({ left: group.offsetLeft - strip.offsetLeft - 8, behavior: 'smooth' });
    }
    store('vt.category', id);
  }

  function syncTabToScroll() {
    const left = strip.scrollLeft + 24;
    let current = VT_PALETTE[0].id;
    for (const group of strip.children) if (group.offsetLeft - strip.offsetLeft <= left) current = group.dataset.category;
    selectTab(current);
  }

  /** Shows the shortcuts on the tiles and in the tooltips. */
  function refreshKeyHints() {
    for (const tile of strip.querySelectorAll('.tile')) {
      const item = paletteById.get(tile.dataset.id);
      const combos = combosFor({ insert: item.id });
      tile.querySelector('.key').textContent = combos.length ? displayCombo(combos[0]) : '';
      tile.title = itemTitle(item);
    }
    for (const button of document.querySelectorAll('#toolbar [data-command]')) {
      button.dataset.label ??= button.title;
      const combos = combosFor({ command: button.dataset.command });
      button.title = combos.length ? `${button.dataset.label} (${combos.map(displayCombo).join(', ')})` : button.dataset.label;
    }
  }

  // ---------------------------------------------------------------- shortcut recording

  /** Records a shortcut for `binding`, replacing the combo `replacing` if given. */
  function startRecording(binding, anchor, title, { replacing = null, onDone = null } = {}) {
    recording = { binding, replacing, onDone };
    post('recording', { active: true });
    const recorder = $('recorder');
    recorder.querySelector('.recorder-title').textContent = title;
    recorder.querySelector('.recorder-keys').textContent = 'Press a shortcut…';
    recorder.hidden = false;
    const box = anchor.getBoundingClientRect();
    const width = recorder.offsetWidth;
    recorder.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, box.left + box.width / 2 - width / 2))}px`;
    recorder.style.top = `${Math.max(8, box.top - recorder.offsetHeight - 8)}px`;
  }

  function stopRecording() {
    const done = recording?.onDone;
    recording = null;
    $('recorder').hidden = true;
    post('recording', { active: false });
    done?.();
  }

  function handleRecordingKey(event) {
    event.preventDefault();
    event.stopPropagation();
    const key = keyName(event);
    if (!key) return; // A modifier on its own.
    const bare = plain(event) && !event.shiftKey;
    if (key === 'escape' && bare) return stopRecording();
    if (key === 'backspace' && bare) {
      for (const combo of combosFor(recording.binding)) unassign(combo);
      saveOverrides();
      toast('Shortcut removed');
      return stopRecording();
    }
    const combo = comboFromEvent(event);
    const message = text => { $('recorder').querySelector('.recorder-keys').textContent = text; };
    if (RESERVED.has(combo)) return message(`${displayCombo(combo)} is a menu command`);
    if (plain(event) && !(event.shiftKey && (key === 'enter' || key === 'tab'))) return message('Include ⌘, ⌃ or ⌥');
    const previous = keymap[combo];
    if (recording.replacing && recording.replacing !== combo) unassign(recording.replacing);
    assign(combo, recording.binding);
    toast(`${displayCombo(combo)} ${previous && !sameTarget(previous, recording.binding) ? 'reassigned' : 'assigned'}`);
    stopRecording();
  }

  // ---------------------------------------------------------------- shortcuts sheet

  function bindingLabel(binding) {
    if (binding.command) return COMMANDS[binding.command]?.title || binding.command;
    if (binding.insert) return paletteById.get(binding.insert)?.id.replace(/-/g, ' ') || binding.insert;
    return binding.latex;
  }

  function bindingGlyph(binding) {
    if (binding.insert) return glyph(previewLatex(paletteById.get(binding.insert)));
    if (binding.latex) return glyph(withSlots(binding.latex));
    return h('span', { textContent: '⌨︎' });
  }

  function renderShortcutList() {
    const filter = $('shortcut-filter').value.trim().toLowerCase();
    $('shortcut-list').replaceChildren(...Object.entries(keymap)
      .sort(([a, x], [b, y]) => Number(!!x.command) - Number(!!y.command) || a.localeCompare(b))
      .filter(([combo, binding]) => !filter || bindingLabel(binding).toLowerCase().includes(filter) ||
        displayCombo(combo).toLowerCase().includes(filter) || combo.includes(filter))
      .map(([combo, binding]) => {
        const keycap = h('button', { className: 'keycap', textContent: displayCombo(combo) });
        keycap.addEventListener('click', () => {
          keycap.classList.add('recording');
          startRecording(binding, keycap, bindingLabel(binding), { replacing: combo, onDone: renderShortcutList });
        });
        const remove = h('button', { className: 'remove', textContent: '×', title: 'Remove shortcut' });
        remove.addEventListener('click', () => { unassign(combo); saveOverrides(); renderShortcutList(); });
        return h('div', { className: 'shortcut-row' }, h('div', { className: 'glyph' }, bindingGlyph(binding)),
          h('div', { className: 'name', textContent: bindingLabel(binding) }), keycap, remove);
      }));
  }

  function showShortcuts() {
    $('shortcuts').hidden = false;
    $('shortcut-filter').value = '';
    renderShortcutList();
    $('shortcut-filter').focus();
  }

  // ---------------------------------------------------------------- command candidates
  //
  // Typing \name shows candidates as an input method does: Space takes the first, 1–8 one by number,
  // Enter keeps the command as typed, Esc cancels, , and . (or PgUp PgDn) turn the page. What was
  // chosen for the letters typed comes first next time.

  const PAGE_SIZE = 8;
  let commandIndex = null;
  let commandsByLabel = null;
  // { mode: 'code', text, page, list, start }, or in the equation { mode: 'math', raw, caret, quiet,
  // text, page, list, start, end, field } (see updateInlinePreedit).
  let composing = null;
  const glyphCache = new Map();

  // The candidates chosen for each query (the letters after \), the latest first; the queries used
  // longest ago are forgotten first. Kept by the app (VT_CANDIDATE_MEMORY) or the browser (web.js).
  const MEMORY_LIMITS = { queries: 500, choices: 5 };
  let candidateMemory = sanitizeMemory(window.VT_CANDIDATE_MEMORY);

  function sanitizeMemory(raw) {
    const memory = Object.create(null); // Queries such as "constructor" are not Object's.
    for (const [query, labels] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      if (/^[a-zA-Z]*$/.test(query) && Array.isArray(labels)) {
        memory[query] = labels.filter(label => typeof label === 'string').slice(0, MEMORY_LIMITS.choices);
      }
    }
    return memory;
  }

  function rememberCandidate(query, entry) {
    const labels = [entry.label, ...(candidateMemory[query] ?? []).filter(label => label !== entry.label)];
    delete candidateMemory[query]; // Re-added last: the most recently used query.
    candidateMemory[query] = labels.slice(0, MEMORY_LIMITS.choices);
    const queries = Object.keys(candidateMemory);
    for (const old of queries.slice(0, Math.max(0, queries.length - MEMORY_LIMITS.queries))) delete candidateMemory[old];
    post('candidateMemory', { memory: JSON.stringify(candidateMemory) }); // As text, which keeps the order.
  }

  /** The candidates chosen before for `query` first, the latest first, then `list` without them. */
  function withRemembered(query, list) {
    commandsByLabel ??= new Map(commandIndex.map(entry => [entry.label, entry]));
    const remembered = (candidateMemory[query] ?? []).map(label => commandsByLabel.get(label)).filter(Boolean);
    return remembered.length ? [...remembered, ...list.filter(entry => !remembered.includes(entry))] : list;
  }

  // Large operators are offered as AxMath offers them (Dat/AxTCMData.dat), with their operand:
  // \int{▢}, \int_{▢}{▢}, \int_{▢}^{▢}{▢}, listed as \int, \int_{}, \int_{}^{}; multiple and contour
  // integrals take a lower limit only. The bare symbol is not offered.
  const LOWER_LIMIT_ONLY = ['iint', 'iiint', 'oint'];
  const OPERATOR_COMMANDS = ['int', ...LOWER_LIMIT_ONLY, 'sum', 'prod', 'coprod', 'bigcup', 'bigcap', 'bigsqcup',
    'bigvee', 'bigwedge', 'bigodot', 'bigoplus', 'bigotimes', 'biguplus'];

  const shapeOf = latex => latex.replace(/#[@0-9?]/g, '').replace(/\s+/g, '');

  function buildCommandIndex() {
    const entries = [];
    const seen = new Set();
    const add = entry => {
      if (seen.has(entry.label)) return;
      seen.add(entry.label);
      entries.push(entry);
    };
    const operatorShapes = new Set();
    for (const name of OPERATOR_COMMANDS) {
      const forms = [[`\\${name}{#0}`, `\\${name}`, 'operand'], [`\\${name}_{#0}{#?}`, `\\${name}_{}`, 'lower']];
      if (!LOWER_LIMIT_ONLY.includes(name)) forms.push([`\\${name}_{#0}^{#?}{#?}`, `\\${name}_{}^{}`, 'lower']);
      for (const [latex, label, caret] of forms) {
        const item = { id: `operator:${latex}`, latex, caret };
        operatorShapes.add(shapeOf(latex));
        add({ name, label, item, preview: previewLatex(item) });
      }
    }
    const offered = (name, latex) => !operatorShapes.has(shapeOf(latex)) && !(OPERATOR_COMMANDS.includes(name) && latex === `\\${name}`);
    for (const category of VT_PALETTE) {
      for (const item of category.items) {
        const name = /^\\([a-zA-Z]+)/.exec(item.latex)?.[1];
        if (!name || !offered(name, item.latex)) continue;
        // A typed accent is a template with a slot; only the palette applies it to the symbol before.
        add({ name, label: shapeOf(item.latex), item: item.accent ? { ...item, accent: false } : item, preview: previewLatex(item) });
      }
    }
    for (const name of VT_COMMANDS) {
      if (offered(name, `\\${name}`)) add({ name, label: `\\${name}`, latex: `\\${name}`, preview: `\\${name}` });
    }
    for (const latex of VT_COMMAND_TEMPLATES) {
      const item = { id: `command:${latex}`, latex };
      add({ name: /^\\([a-zA-Z]+)/.exec(latex)[1], label: latex.replace(/#[@0-9?]/g, ''), item, preview: previewLatex(item) });
    }
    const common = new Map(VT_COMMON_COMMANDS.map((name, index) => [name, index]));
    entries.forEach((entry, index) => { entry.rank = common.has(entry.name) ? common.get(entry.name) - 1000 : index; });
    // Among the candidates of one name: the command itself first (\mathbb{▢}, or \lim, which takes no
    // argument), then templates with script slots (\sum_{▢}^{▢}{▢}), then filled-in variants
    // (\mathbb{R}); a bare command that needs an argument comes last.
    const shape = entry => shapeOf(entry.item?.latex ?? entry.latex);
    const takesArgument = new Set(entries.filter(entry => /^\\[a-zA-Z]+(\[\])?(\{\})+$/.test(shape(entry))).map(entry => entry.name));
    for (const entry of entries) {
      const form = shape(entry);
      if (form === `\\${entry.name}`) entry.kind = takesArgument.has(entry.name) ? 3 : 0;
      else if (/^\\[a-zA-Z]+(\[\])?(\{\})+$/.test(form)) entry.kind = 0;
      else if (/^\\[a-zA-Z]+([_^]?\{\})+$/.test(form)) entry.kind = 1;
      else entry.kind = 2;
    }
    return entries;
  }

  function isSubsequence(query, name) {
    let at = 0;
    for (const char of name) if (char === query[at]) at += 1;
    return at === query.length;
  }

  /** Candidates for `query` (the letters after \): those chosen for it before first. */
  function candidatesFor(query) {
    commandIndex ??= buildCommandIndex();
    return withRemembered(query, rankedCandidates(query));
  }

  /** Exact matches, then prefix, contains, subsequence and first letter; the common commands first. */
  function rankedCandidates(query) {
    if (!query) return commandIndex.filter(entry => entry.rank < 0).sort((a, b) => a.rank - b.rank);
    const lower = query.toLowerCase();
    const tier = entry => {
      const name = entry.name;
      if (name === query) return 0;
      if (name.toLowerCase() === lower) return 0.5;
      if (name.startsWith(query)) return 1;
      if (name.toLowerCase().startsWith(lower)) return 1.5;
      if (name.toLowerCase().includes(lower)) return 2;
      if (isSubsequence(lower, name.toLowerCase())) return 3;
      if (name.toLowerCase().includes(lower[0])) return 4;
      return Infinity;
    };
    // Each command once (its first variant), except the one typed exactly, which shows every variant.
    const shown = new Set();
    return commandIndex.map(entry => ({ entry, tier: tier(entry) }))
      .filter(match => match.tier < Infinity)
      .sort((a, b) => a.tier - b.tier || a.entry.kind - b.entry.kind || a.entry.rank - b.entry.rank ||
        a.entry.name.length - b.entry.name.length)
      .filter(({ entry, tier: level }) => {
        if (level === 0) return true;
        if (shown.has(entry.name)) return false;
        shown.add(entry.name);
        return true;
      })
      .slice(0, PAGE_SIZE * 6)
      .map(match => match.entry);
  }

  function candidateGlyph(entry) {
    if (!glyphCache.has(entry.label)) glyphCache.set(entry.label, glyph(entry.preview));
    return glyphCache.get(entry.label).cloneNode(true);
  }

  /** Viewport coordinates of a textarea's caret, measured with a mirror element. */
  function textareaCaretPoint(textarea, index) {
    const style = getComputedStyle(textarea);
    const marker = h('span', { textContent: '\u200b' });
    const mirror = h('div', { textContent: textarea.value.slice(0, index) }, marker);
    for (const property of ['font', 'letterSpacing', 'lineHeight', 'padding', 'border', 'boxSizing', 'tabSize', 'textIndent']) {
      mirror.style[property] = style[property];
    }
    Object.assign(mirror.style, { position: 'fixed', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
      width: `${textarea.clientWidth}px`, left: '0', top: '0' });
    document.body.append(mirror);
    const box = textarea.getBoundingClientRect();
    const point = { x: box.left + marker.offsetLeft - textarea.scrollLeft, top: box.top + marker.offsetTop - textarea.scrollTop,
      height: marker.offsetHeight };
    mirror.remove();
    return point;
  }

  function renderCandidates() {
    const panel = $('candidates');
    const preedit = panel.querySelector('.cand-preedit');
    const list = panel.querySelector('.cand-list');
    composing.list = candidatesFor(composing.text);
    const pages = Math.max(1, Math.ceil(composing.list.length / PAGE_SIZE));
    composing.page = Math.min(Math.max(composing.page, 0), pages - 1);
    const shown = composing.list.slice(composing.page * PAGE_SIZE, (composing.page + 1) * PAGE_SIZE);
    list.replaceChildren(...shown.map((entry, index) => {
      const button = h('button', { className: `cand${index === 0 ? ' current' : ''}` },
        h('span', { className: 'cand-label', textContent: `${index + 1}.${entry.label}` }),
        h('span', { className: 'cand-glyph' }, candidateGlyph(entry)));
      button.addEventListener('mousedown', event => { event.preventDefault(); chooseCandidate(entry, { remember: true }); });
      return button;
    }));
    if (pages > 1) list.append(h('span', { className: 'cand-more', textContent: `${composing.page + 1}/${pages}` }));
    panel.hidden = false;
    preedit.hidden = true;
    if (composing.mode === 'math') {
      updateInlinePreedit();
      // Placed again once MathLive has drawn the raw text, on the next frame.
      candidatesFrame ||= requestAnimationFrame(() => {
        candidatesFrame = 0;
        if (composing?.mode === 'math' && !panel.hidden) placeCandidates();
      });
    }
    placeCandidates();
  }

  /** Puts the candidate bar below the line, under the command the candidates are for. */
  let candidatesFrame = 0;
  function placeCandidates() {
    const list = $('candidates').querySelector('.cand-list');
    let caretX;
    let lineBottom;
    if (composing.mode === 'math') {
      const model = fieldModel();
      // Under the command the candidates are for: one atom per raw character.
      const point = model && caretPoint(model, (composing.start ?? model.position) + (commandBeforeCaret()?.at ?? 0));
      const fieldBox = mathfield.getBoundingClientRect();
      caretX = point?.x ?? fieldBox.left;
      lineBottom = fieldBox.bottom;
    } else {
      const point = textareaCaretPoint(codeArea, composing.start);
      caretX = point.x;
      lineBottom = point.top + point.height + 2;
    }
    const width = list.offsetWidth;
    list.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, caretX - 4))}px`;
    const below = lineBottom + 4;
    list.style.top = `${below + list.offsetHeight > innerHeight - 8 ? Math.max(8, lineBottom - list.offsetHeight - 60) : below}px`;
  }

  /** Renders candidate glyphs a few at a time in idle moments, so that the bar shows at once. */
  function prewarmCandidateGlyphs() {
    commandIndex ??= buildCommandIndex();
    const pending = [...commandIndex].sort((a, b) => a.rank - b.rank);
    const step = () => {
      const until = performance.now() + 8;
      while (pending.length && performance.now() < until) {
        const entry = pending.shift();
        if (!glyphCache.has(entry.label)) glyphCache.set(entry.label, glyph(entry.preview));
      }
      if (pending.length) setTimeout(step, 30);
    };
    setTimeout(step, 500);
  }

  function startComposition(mode, text = '', start = 0) {
    composing = mode === 'math'
      ? { mode, raw: `\\${text}`, caret: text.length + 1, quiet: false, text: '', page: 0, list: [], start: null }
      : { mode, text, page: 0, list: [], start };
    refreshComposition();
  }

  /**
   * Font commands and accents chosen in the equation keep their name, as in AxMath: \mathrm{…}
   * stays raw text while its argument is typed, and Enter makes it \mathrm{argument}.
   */
  const NAMED_ARGUMENT_COMMANDS = new Set([...FONT_COMMANDS, 'mathbb', 'operatorname', 'text', 'textbf', 'textit',
    'textrm', 'textsf', 'texttt', 'textup', 'mbox', 'mathop', 'mathrel', 'mathord', 'pmb']);

  function keepsName(entry) {
    const name = /^\\([a-zA-Z]+)\{#0\}$/.exec(entry?.item?.latex ?? entry?.latex ?? '')?.[1];
    // Candidates carry accents as plain templates; the palette still knows them as accents.
    return !!name && (!!paletteById.get(entry.item?.id)?.accent || NAMED_ARGUMENT_COMMANDS.has(name));
  }

  const RAW_COLOR = '#3d85f5';
  const RAW_RGB = 'rgb(61, 133, 245)'; // RAW_COLOR as computed styles give it.
  const RAW_MACRO = { args: 1, def: `\\textcolor{${RAW_COLOR}}{\\mathrm{#1}}`, captureSelection: true, expand: false };

  // In the equation, what is typed after \ is raw LaTeX text, as in AxMath: blue text in place of the
  // slot or selection, which takes whatever is typed at its caret, and becomes math on Enter or when
  // a candidate is chosen; it is not reported to the document while typed. Raw text the caret has
  // left stays as \vtraw{…}, one blue unit (its argument written to show literally, see rawDisplay)
  // that the caret entering it (←/→, Backspace or Delete beside it, a click) opens again. Copies and
  // exports show it as text.
  const isRaw = atom => atom?.type === 'macro' && atom.command === '\\vtraw';

  /** The raw text of a \vtraw block (rawDisplay undone). */
  function rawOf(atom) {
    const display = (atom.macroArgs ?? '').trim().replace(/^\{([^]*)\}$/, '$1');
    const TEXT = { textasciicircum: '^', _: '_', '#': '#', '%': '%', '&': '&', $: '$', textasciitilde: '~' };
    let raw = '';
    for (let at = 0; at < display.length;) {
      const rest = display.slice(at);
      let match;
      if ((match = /^\\backslash ?/.exec(rest))) raw += '\\';
      else if ((match = /^\\([{} ])/.exec(rest))) raw += match[1];
      else if ((match = /^\\text\{\\?([^{}]*)\}/.exec(rest))) raw += TEXT[match[1]] ?? match[1];
      else match = [rest[0]], raw += rest[0];
      at += match[0].length;
    }
    return raw;
  }

  /** Whether raw text being typed is shown in the equation. */
  const shownInLine = composition => composition?.mode === 'math' && composition.end !== undefined && !!composition.field?.isConnected;

  /** Leaves the composition, its raw text staying in the equation as \vtraw{…}. */
  function parkComposition() {
    const composition = composing;
    if (!shownInLine(composition)) { closeComposition(); return null; }
    composing = null;
    $('candidates').hidden = true;
    const field = composition.field;
    // A caret already moved out of the raw text (a click beside the line) stays where it went.
    const model = fieldModel(field);
    const moved = model?.selectionIsCollapsed && model.position !== composition.start + composition.caret ? model.position : null;
    field.selection = { ranges: [[composition.start, composition.end]] };
    field.insert(`\\vtraw{${rawDisplay(composition.raw)}}`, { ...INSERT, mode: 'math', selectionMode: 'after' });
    if (field.mode !== 'math') field.mode = 'math';
    const parked = { field, start: composition.start, end: field.position };
    if (moved !== null && moved <= composition.start) field.position = moved;
    else if (moved !== null && moved >= composition.end) field.position = moved + parked.end - composition.end;
    if (field === mathfield) syncFromField();
    return parked;
  }

  /** Opens \vtraw{…} for editing, the caret at `caret` (a character index, or 'end'). */
  function openRaw(atom, caret) {
    const model = fieldModel();
    const raw = rawOf(atom);
    mathfield.selection = { ranges: [atomRange(model, atom)] };
    composing = { mode: 'math', raw, caret: caret === 'end' ? raw.length : Math.min(caret, raw.length), quiet: false,
      text: '', page: 0, list: [], start: null };
    refreshComposition();
    return true;
  }

  /**
   * The \vtraw{…} under a click, and the character index there. A macro's atoms have no elements, so
   * its glyphs are found by their color: one for each character but a space, in document order.
   */
  function rawAtPoint(model, x, y) {
    const glyphs = [...mathfield.shadowRoot.querySelectorAll('.ML__content span')]
      .filter(span => span.childElementCount === 0 && getComputedStyle(span).color === RAW_RGB);
    let next = 0;
    for (const atom of model.atoms.filter(isRaw)) {
      const raw = rawOf(atom);
      const mine = glyphs.slice(next, next + [...raw].filter(char => char !== ' ').length).map(span => span.getBoundingClientRect());
      next += mine.length;
      if (!mine.length) continue;
      const top = Math.min(...mine.map(box => box.top)) - 6;
      const bottom = Math.max(...mine.map(box => box.bottom)) + 6;
      if (x < mine[0].left - 2 || x > mine.at(-1).right + 2 || y < top || y > bottom) continue;
      let index = 0;
      let glyph = 0;
      [...raw].forEach((char, at) => {
        const box = char === ' ' ? mine[glyph] : mine[glyph++];
        if (box && x > (char === ' ' ? box.left : box.left + box.width / 2)) index = at + 1;
      });
      return { atom, index };
    }
    return null;
  }

  /** The command nearest before the caret in raw text: where its backslash is, and its letters. */
  function commandBeforeCaret() {
    const before = composing.raw.slice(0, composing.caret);
    const at = before.lastIndexOf('\\');
    return at < 0 ? null : { at, name: /^[a-zA-Z]*/.exec(before.slice(at + 1))[0] };
  }

  /**
   * Shows the raw text, and the candidates for the command before the caret; after a font command was
   * chosen they stay away (quiet) while its argument is typed, until another \.
   */
  function refreshComposition() {
    if (composing.mode !== 'math') { renderCandidates(); return; }
    const command = composing.quiet ? null : commandBeforeCaret();
    if (command) {
      if (composing.text !== command.name) composing.page = 0;
      composing.text = command.name;
      renderCandidates();
      return;
    }
    composing.list = [];
    $('candidates').hidden = true;
    updateInlinePreedit();
  }

  /** Enter: the raw text becomes math (a command name on its own: that command, or upright text). */
  function commitRaw() {
    const { raw, rawEntry } = composing;
    const name = /^\\([a-zA-Z]*)$/.exec(raw)?.[1];
    if (name !== undefined) {
      if (!name) { closeComposition(); return; }
      commandIndex ??= buildCommandIndex();
      const exact = rankedCandidates(name).find(entry => entry.name === name); // As typed, whatever was chosen before.
      if (exact) { chooseCandidate(exact); return; }
      closeComposition();
      mathfield?.focus();
      insertLatex(`\\mathrm{${name}}`); // \d → \mathrm{d}, as in AxMath.
      return;
    }
    closeComposition();
    mathfield?.focus();
    const command = /^\\([a-zA-Z]+)\{([^{}]*)\}$/.exec(raw);
    if (command && !command[2].trim() && rawEntry?.name === command[1]) {
      if (rawEntry.item) insertItem(rawEntry.item); // A font command left empty keeps its slot.
      else insertLatex(rawEntry.latex);
      return;
    }
    // Spaces count in text (\text{a b}); in a math font they are left out, as AxMath does.
    const latex = command && !/^(text|mbox)/.test(command[1]) ? `\\${command[1]}{${command[2].replace(/\s+/g, '')}}` : raw;
    // A script with nothing after it (\lim_, x^) gets a slot, with the caret.
    if (latex.trim()) insertLatex(latex.replace(/#/g, '\\#').replace(/(?<!\\)([_^])(?=\s*(?:$|[_^]))/g, '$1{#?}'));
  }

  /** Raw text as it is shown: every character literally, in upright type. */
  function rawDisplay(text) {
    const TEXT = { '^': '\\textasciicircum', '_': '\\_', '#': '\\#', '%': '\\%', '&': '\\&', '$': '\\$', '~': '\\textasciitilde' };
    return [...text].map(char => {
      if (/[a-zA-Z0-9]/.test(char)) return char;
      if (char === '\\') return '\\backslash ';
      if (char === '{' || char === '}') return `\\${char}`;
      if (char === ' ') return '\\ ';
      return `\\text{${TEXT[char] ?? char}}`;
    }).join('');
  }

  /**
   * Shows the raw text in the equation, from `start` to `end`, in two parts so that MathLive's caret
   * stands at the raw caret.
   */
  function updateInlinePreedit() {
    const shown = `${composing.raw}\u0000${composing.caret}`;
    if (composing.preedit === shown) return;
    const model = fieldModel();
    if (!model) return;
    if (composing.start === null) {
      composing.start = model.selectionIsCollapsed ? model.position : selectionRange(model)[0];
      composing.field = mathfield;
    } else {
      mathfield.selection = { ranges: [[composing.start, composing.end]] };
    }
    const left = composing.raw.slice(0, composing.caret);
    const right = composing.raw.slice(composing.caret);
    // After punctuation, shown as \text{,}, MathLive would go on in text mode: the raw text stays math.
    const insert = part => {
      mathfield.insert(`\\textcolor{${RAW_COLOR}}{\\mathrm{${rawDisplay(part)}}}`, { ...INSERT, mode: 'math', selectionMode: 'after' });
      if (mathfield.mode !== 'math') mathfield.mode = 'math';
    };
    if (left) insert(left);
    const caret = mathfield.position;
    if (right) insert(right);
    composing.end = mathfield.position;
    mathfield.position = caret;
    if (mathfield.mode !== 'math') mathfield.mode = 'math';
    composing.preedit = shown;
  }

  function removeInlinePreedit(composition) {
    if (!shownInLine(composition)) return;
    composition.field.focus();
    mathfield = composition.field;
    const model = fieldModel();
    const first = model.at(composition.start);
    const fillsSlot = first?.type === 'first' && !first.parent?.isRoot && !model.at(composition.end)?.rightSibling;
    mathfield.selection = { ranges: [[composition.start, composition.end]] };
    if (fillsSlot) {
      // Deleting a slot's whole content would delete its structure: the empty slot comes back instead.
      mathfield.insert('\\placeholder{}', INSERT);
      selectPlaceholderAt(composition.start + 1);
    } else {
      mathfield.executeCommand('deleteBackward');
    }
  }

  function closeComposition({ keepPreedit = false } = {}) {
    const composition = composing;
    composing = null;
    $('candidates').hidden = true;
    if (!keepPreedit) removeInlinePreedit(composition);
  }

  /** Takes a candidate; one picked from the list (`remember`) comes first for its letters next time. */
  function chooseCandidate(entry, { remember = false } = {}) {
    const composition = composing;
    if (!composition || !entry) { closeComposition(); return; }
    if (remember) rememberCandidate(composition.text, entry);
    if (composition.mode === 'code') {
      closeComposition();
      codeArea.focus();
      codeArea.setRangeText('', composition.start, codeArea.selectionStart, 'end');
      insertIntoCode(entry.item ? entry.item.latex : entry.latex);
      return;
    }
    // The candidate takes the place of the command before the caret, from its backslash on.
    const command = commandBeforeCaret() ?? { at: 0 };
    const before = composition.raw.slice(0, command.at);
    const after = composition.raw.slice(composition.caret);
    if (keepsName(entry)) {
      // A font command or accent stays raw text, \mathrm{|}, while its argument is typed.
      const opening = `\\${entry.name}{`;
      Object.assign(composition, { raw: `${before}${opening}}${after}`, caret: before.length + opening.length, quiet: true, rawEntry: entry });
      refreshComposition();
      return;
    }
    closeComposition();
    mathfield?.focus();
    if (!before.trim() && !after.trim()) {
      if (entry.item) insertItem(entry.item);
      else insertLatex(entry.latex);
    } else {
      // Raw text around it becomes math with it, as in AxMath (\alpha+\be, Space: α+β).
      insertLatex(`${before}${(entry.item?.latex ?? entry.latex).replace(/#@|#[0-9]/g, '#?')}${after}`);
    }
    settleAfterRaw();
  }

  /**
   * After raw text became math, what is typed next has no font, as in AxMath (MathLive would go on in
   * the inserted style: \d, Enter, x gave \mathrm{dx}). A caret in a slot keeps the slot's.
   */
  function settleAfterRaw() {
    if (composing || !mathfield || !fieldModel()?.selectionIsCollapsed) return;
    resetTypingStyle(mathfield);
    // After converted \text{…} the caret is past the text, as after any other element.
    if (mathfield.mode === 'text') { mathfield.mode = 'math'; markTextMode(mathfield); }
  }

  /** Keys while composing. Returns true if the key was used. */
  function handleCompositionKey(event) {
    const { key } = event;
    if (['Shift', 'Alt', 'Meta', 'Control', 'CapsLock', 'Fn'].includes(key)) return true; // A modifier on its own.
    const page = delta => { composing.page += delta; renderCandidates(); return true; };
    const choose = index => { chooseCandidate(composing.list[composing.page * PAGE_SIZE + index], { remember: true }); return true; };
    if (composing.mode === 'code') {
      if (!plain(event)) { closeComposition(); return false; }
      // Letters and Backspace edit the text itself; the input event refreshes the candidates.
      if (key === ' ') return composing.list.length ? choose(0) : (closeComposition(), false);
      if (/^[1-8]$/.test(key)) return composing.page * PAGE_SIZE + Number(key) - 1 < composing.list.length ? choose(Number(key) - 1) : false;
      if (key === 'Enter' || key === 'Escape') { closeComposition(); return true; }
      if (key === '.' || key === 'PageDown') return page(1);
      if (key === ',' || key === 'PageUp') return page(-1);
      return false;
    }
    // A bound shortcut is left to runShortcut; any other leaves the raw text where it is and does its work.
    if (!plain(event)) {
      if (!keymap[comboFromEvent(event)]) parkComposition();
      return false;
    }
    const { raw, caret } = composing;
    const edit = (text, at) => { composing.raw = text; composing.caret = at; refreshComposition(); return true; };
    const offered = !$('candidates').hidden && composing.list.length > 0;
    switch (key) {
      case 'Enter': commitRaw(); settleAfterRaw(); return true;
      case 'Escape': closeComposition(); return true;
      case 'Tab': return true; // Tab does not choose (Space and the digits do).
      case 'ArrowLeft':
        if (!caret) { // Out of the raw text, which stays as it is.
          const parked = parkComposition();
          if (parked) mathfield.position = parked.start;
          return true;
        }
        return edit(raw, caret - 1);
      case 'ArrowRight': return edit(raw, Math.min(raw.length, caret + 1));
      case 'Home': case 'ArrowUp': return edit(raw, 0);
      case 'End': case 'ArrowDown': return edit(raw, raw.length);
      case 'PageDown': return offered ? page(1) : true;
      case 'PageUp': return offered ? page(-1) : true;
      case 'Backspace':
        if (!caret) return true;
        if (raw.length === 1) { closeComposition(); return true; }
        return edit(raw.slice(0, caret - 1) + raw.slice(caret), caret - 1);
      case 'Delete':
        return caret < raw.length ? edit(raw.slice(0, caret) + raw.slice(caret + 1), caret) : true;
      default:
    }
    if (offered) {
      // With candidates shown, Space and the digits choose, , and . turn the page, as in AxMath.
      if (key === ' ') return choose(0);
      if (/^[1-8]$/.test(key) && composing.page * PAGE_SIZE + Number(key) - 1 < composing.list.length) return choose(Number(key) - 1);
      if (key === '.') return page(1);
      if (key === ',') return page(-1);
    }
    if (key === '\\') composing.quiet = false; // A new command: its candidates show.
    if (key.length === 1) return edit(raw.slice(0, caret) + key + raw.slice(caret), caret + 1);
    return true;
  }

  /** In the code pane, a \name before the caret shows candidates. */
  function updateCodeComposition() {
    const match = /\\([a-zA-Z]*)$/.exec(codeArea.value.slice(0, codeArea.selectionStart));
    if (!match || codeArea.selectionStart !== codeArea.selectionEnd) {
      if (composing?.mode === 'code') closeComposition();
      return;
    }
    const start = codeArea.selectionStart - match[0].length;
    if (composing?.mode === 'code' && composing.start === start) {
      composing.text = match[1];
      composing.page = 0;
      renderCandidates();
    } else {
      startComposition('code', match[1], start);
    }
  }

  // ---------------------------------------------------------------- matching brackets

  // Beside the caret, a bracket and its partner are highlighted — in the LaTeX code (\left( with
  // \right), { with }, ( with )) and in the equation — and the same pair in the other pane too.
  const FENCE_DELIM = String.raw`(?:\\[{}|]|\\[a-zA-Z]+|[()[\]|.<>/])`;
  const CODE_TOKENS = new RegExp(String.raw`\\(left|middle|right)\s*${FENCE_DELIM}|\\[a-zA-Z]+|\\.|[{}()[\]]`, 'g');

  /** The brackets of LaTeX code, paired: {start, end, kind (fence or brace), open, partner, line, ordinal}. */
  function codeBrackets(text) {
    const tokens = [];
    const stacks = { fence: [], brace: [] };
    const ordinals = new Map();
    for (const match of text.matchAll(CODE_TOKENS)) {
      const word = match[0];
      let kind;
      let open;
      if (match[1] === 'left') [kind, open] = ['fence', true];
      else if (match[1] === 'right') [kind, open] = ['fence', false];
      else if (word === '{' || word === '}') [kind, open] = ['brace', word === '{'];
      else if ('([)]'.includes(word) && word.length === 1) [kind, open] = ['fence', word === '(' || word === '['];
      else continue;
      const token = { start: match.index, end: match.index + word.length, kind, open, partner: null };
      if (open) {
        stacks[kind].push(token);
        if (kind === 'fence') {
          token.line = splitLines(text.slice(0, token.start)).length - 1;
          token.ordinal = ordinals.get(token.line) ?? 0;
          ordinals.set(token.line, token.ordinal + 1);
        }
      } else {
        const partner = stacks[kind].pop();
        if (partner) { partner.partner = token; token.partner = partner; token.line = partner.line; token.ordinal = partner.ordinal; }
      }
      tokens.push(token);
    }
    return tokens;
  }

  /** The brackets of a line, in order of their opening: \left…\right atoms and plain ( ) pairs. */
  function fieldFences(field) {
    const model = fieldModel(field);
    if (!model) return [];
    const fences = [];
    for (const atom of model.atoms) {
      if (atom.type === 'leftright') fences.push({ atom, start: atomRange(model, atom)[0] });
      if (atom.type === 'mopen') {
        let depth = 0;
        let close = null;
        for (let next = atom.rightSibling; next && !close; next = next.rightSibling) {
          if (next.type === 'mopen') depth += 1;
          else if (next.type === 'mclose') { if (depth === 0) close = next; else depth -= 1; }
        }
        fences.push({ atom, close, start: model.offsetOf(atom) });
      }
    }
    return fences.sort((a, b) => a.start - b.start);
  }

  /** The bracket pair beside the caret in a line, as an index into fieldFences(), or -1. */
  function fenceAtCaret(field, fences) {
    const model = fieldModel(field);
    if (!model || !(model.selectionIsCollapsed || model.selectionIsPlaceholder)) return -1;
    const position = model.selectionIsPlaceholder ? Math.max(...model.selection.ranges[0]) : model.position;
    const here = model.at(position);
    const candidates = [here, here?.rightSibling];
    if (here?.parent?.type === 'leftright' && (here.type === 'first' || !here.rightSibling)) candidates.push(here.parent);
    for (const atom of candidates) {
      if (!atom) continue; // At the end of a row there is nothing on the right.
      const index = fences.findIndex(fence => fence.atom === atom || (fence.close && fence.close === atom));
      if (index >= 0) return index;
    }
    return -1;
  }

  let matchedElements = [];
  let matchedFences = []; // {field, fence}: drawn again whenever MathLive redraws the line.
  function markFence(field, fence) {
    if (!fence) return;
    matchedFences.push({ field, fence });
    drawFence(field, fence);
  }
  const markFences = field => { for (const match of matchedFences) if (match.field === field) drawFence(field, match.fence); };
  function drawFence(field, fence) {
    const root = field.shadowRoot;
    const elements = fence.atom.type === 'leftright'
      ? [...root.querySelectorAll(`[data-atom-id="${fence.atom.id}"]`)].filter(el => /ML__(open|close)/.test(el.className))
      : [fence.atom, fence.close].filter(Boolean).map(atom => root.querySelector(`[data-atom-id="${atom.id}"]`)).filter(Boolean);
    for (const element of elements) if (!element.classList.contains('vt-match')) element.classList.add('vt-match');
    matchedElements.push(...elements);
  }

  const codeMirror = $('code-mirror');
  const escapeHTML = text => text.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
  function markCode(tokens) {
    const text = codeArea.value;
    let html = '';
    let at = 0;
    for (const token of [...tokens].sort((a, b) => a.start - b.start)) {
      html += escapeHTML(text.slice(at, token.start)) + `<mark>${escapeHTML(text.slice(token.start, token.end))}</mark>`;
      at = token.end;
    }
    codeMirror.innerHTML = html + escapeHTML(text.slice(at)) + (text.endsWith('\n') ? ' ' : '');
    codeMirror.scrollTop = codeArea.scrollTop;
  }

  /** Highlights the bracket pair beside the caret (in whichever pane has it) and its counterpart. */
  function updateMatches() {
    for (const element of matchedElements) element.classList.remove('vt-match');
    matchedElements = [];
    matchedFences = [];
    const showCode = ui.mode === 'code';
    const synced = codeArea.value === state.latex;
    let codeMarks = [];
    if (codeFocused()) {
      const caret = codeArea.selectionStart;
      if (caret !== codeArea.selectionEnd) return showCode && markCode([]);
      const tokens = codeBrackets(codeArea.value);
      const token = tokens.find(t => t.end === caret) ?? tokens.find(t => t.start === caret);
      if (token?.partner) {
        codeMarks = [token, token.partner];
        const open = token.open ? token : token.partner;
        if (synced && open.kind === 'fence' && lines[open.line]) {
          markFence(lines[open.line], fieldFences(lines[open.line])[open.ordinal]);
        }
      }
    } else if (mathfield) {
      const fences = fieldFences(mathfield);
      const index = fenceAtCaret(mathfield, fences);
      if (index >= 0) {
        markFence(mathfield, fences[index]);
        if (showCode && synced) {
          const line = lines.indexOf(mathfield);
          const open = codeBrackets(codeArea.value).find(t => t.kind === 'fence' && t.open && t.line === line && t.ordinal === index);
          if (open?.partner) codeMarks = [open, open.partner];
        }
      }
    }
    if (showCode) markCode(codeMarks);
  }

  for (const type of ['input', 'keyup', 'click', 'focus', 'blur']) codeArea.addEventListener(type, () => updateMatches());
  codeArea.addEventListener('scroll', () => { codeMirror.scrollTop = codeArea.scrollTop; });
  document.addEventListener('selectionchange', () => { if (codeFocused()) updateMatches(); });

  // ---------------------------------------------------------------- keyboard

  const ARROWS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];

  window.addEventListener('keydown', event => {
    if ($('matrix-dialog').open) return;
    if (recording) return handleRecordingKey(event);
    const { key } = event;
    const inLine = !!lineOf(event);
    if (pendingFocus && plain(event) && !composing && !event.composedPath().includes(pendingFocus) &&
        (key.length === 1 || key === 'Backspace')) {
      // The line just focused doesn't have the keyboard yet.
      consume(event);
      inputKind = key === 'Backspace' ? 'deleting' : 'typing';
      mathfield = pendingFocus;
      if (key === '\\') startComposition('math');
      else if (key === '^' || key === '_') insertLatex(`${key}{#0}`);
      else if (key === 'Backspace') { if (!backspace()) pendingFocus.executeCommand('deleteBackward'); }
      else pendingFocus.executeCommand(['typedText', key]);
      syncFromField();
      return;
    }
    if (!['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(key)) {
      inputKind = plain(event) && key.length === 1 && !composing ? 'typing'
        : plain(event) && (key === 'Backspace' || key === 'Delete') ? 'deleting' : 'other';
      if (inputKind === 'other') history.lastKind = null; // Moving the caret ends a run of typing.
    }
    if (event.shiftKey && plain(event) && ARROWS.includes(key) && inLine && extendAcrossLines(keyName(event))) {
      consume(event);
      return;
    }
    const combo = comboFromEvent(event);
    if (span && keyName(event) && !['cmd+a', 'cmd+c', 'cmd+t', 'cmd+v', 'cmd+x'].includes(combo) && !keymap[combo]) {
      // A key over a selection across lines.
      if (plain(event) && (key === 'Backspace' || key === 'Delete')) {
        consume(event);
        replaceSpan('');
        return;
      }
      if (plain(event) && BRACKETS[key] && !composing && fieldModel()?.mode !== 'text') {
        consume(event);
        bracketSpan(key);
        return;
      }
      if (plain(event) && key.length === 1 && key !== '\\') {
        consume(event);
        replaceSpan('');
        mathfield.executeCommand(['typedText', key]);
        syncFromField();
        return;
      }
      if (!event.metaKey && !event.ctrlKey && ARROWS.includes(key)) { // To the selection's start or end.
        consume(event);
        const edge = ['ArrowLeft', 'ArrowUp'].includes(key) ? span.from : span.to;
        endSpan(null);
        focusAt(edge.line, edge.offset);
        return;
      }
      endSpan();
    }
    if (composing && handleCompositionKey(event)) {
      consume(event);
      return;
    }
    // ( [ { make a \left…\right pair, around the selection or with the caret inside, as in classic editors.
    if (BRACKETS[key] && plain(event) && !composing && inLine && fieldModel()?.mode !== 'text' && typeBracket(key)) {
      consume(event);
      return;
    }
    noteSlotStyle(event);
    // Typed ^ and _ make scripts as the script shortcuts do; a typed \ starts raw text.
    const model = fieldModel();
    if ((key === '^' || key === '_') && plain(event) && inLine && model && !hasSelection(model)) {
      consume(event);
      insertLatex(`${key}{#0}`);
      return;
    }
    if (key === '\\' && plain(event) && inLine) {
      consume(event);
      startComposition('math');
      return;
    }
    if (!$('shortcuts').hidden) {
      if (key === 'Escape') { $('shortcuts').hidden = true; mathfield?.focus(); event.preventDefault(); }
      return;
    }
    const name = keyName(event);
    if (greekPending && name) {
      setGreekPending(false);
      const entry = VT_GREEK_KEYS[name];
      if (entry && plain(event)) {
        event.preventDefault();
        event.stopPropagation();
        insertLatex(entry[event.shiftKey ? 1 : 0]);
        return;
      }
    }
    if (combo && keymap[combo] && runShortcut(combo)) {
      consume(event);
      return;
    }
    if (inLine && plain(event) && handleEditingKey(event, name)) consume(event);
  }, true);

  // ---------------------------------------------------------------- export rendering

  /** `update` checked and laid over `base`. */
  function normalizedState(update, base = state) {
    const next = { ...base };
    if (Object.hasOwn(update, 'latex')) next.latex = String(update.latex ?? '');
    if (next.latex.length > 100000) throw new Error('The equation exceeds the 100,000 character limit.');
    if (Object.hasOwn(update, 'fontSize')) next.fontSize = Number(update.fontSize);
    if (!Number.isFinite(next.fontSize) || next.fontSize < 8 || next.fontSize > 240) {
      throw new Error('Font size must be between 8 and 240 pixels.');
    }
    if (Object.hasOwn(update, 'color')) {
      next.color = String(update.color).trim();
      if (!/^#[0-9a-f]{6}$/i.test(next.color)) throw new Error('Choose a valid equation color.');
      next.color = next.color.toUpperCase();
    }
    if (Object.hasOwn(update, 'displayStyle')) next.displayStyle = !!update.displayStyle;
    if (Object.hasOwn(update, 'alignment')) next.alignment = update.alignment === 'equals' ? 'equals' : 'left';
    return next;
  }

  // ---------------------------------------------------------------- startup

  const ready = (async () => {
    if (!window.MathfieldElement || !window.MathJax?.startup) throw new Error('The bundled math engines failed to load.');
    MathfieldElement.fontsDirectory = new URL('vendor/mathlive/fonts', document.baseURI).href;
    MathfieldElement.soundsDirectory = null;
    MathfieldElement.computeEngine = null;
    MathfieldElement.openUrl = () => {};
    await customElements.whenDefined('math-field');

    scratchField = await createField({ scratch: true });
    Placeholder = VTLayout.install((latex, type) => { // Before the first line renders.
      scratchField.setValue(latex, { silenceNotifications: true });
      return fieldModel(scratchField)?.root.body.find(atom => atom.type === type)?.constructor ?? null;
    });
    mathfield = await insertLine(0);
    resetHistory();

    await MathJax.startup.promise;

    applyPresentation();
    overrides = sanitizeOverrides(window.VT_USER_SHORTCUTS || {});
    renderPalette();
    rebuildKeymap();
    const category = strip.querySelector(`[data-category="${CSS.escape(stored('vt.category') || VT_PALETTE[0].id)}"]`);
    if (category) strip.scrollLeft = category.offsetLeft - strip.offsetLeft - 8;
    syncTabToScroll();
    mathfield.focus();
    post('ready', { mathlive: MathfieldElement.version, mathjax: MathJax.version });
    prewarmCandidateGlyphs();
  })().catch(error => {
    post('error', { message: plainError(error) });
    throw error;
  });
  ready.catch(() => {});

  // ---------------------------------------------------------------- controls

  $('font-size').replaceChildren(...FONT_SIZES.map(size => new Option(`${size} pt`, String(size))));
  $('font-size').addEventListener('change', event => {
    state.fontSize = Number(event.target.value);
    applyPresentation();
    notifyChange();
    scheduleValidation();
    mathfield?.focus();
  });
  $('color').addEventListener('input', event => {
    state.color = event.target.value.toUpperCase();
    applyPresentation();
    notifyChange();
  });

  const onClick = (selector, action) => {
    for (const button of document.querySelectorAll(selector)) {
      keepFocus(button);
      button.addEventListener('click', () => action(button));
    }
  };
  onClick('[data-action]', button => post('action', { name: button.dataset.action }));
  onClick('#toolbar [data-command]', button => COMMANDS[button.dataset.command].run());
  onClick('.segmented button', button => setMode(button.dataset.mode, { focus: true }));

  const exportMenu = $('export-menu');
  $('export-button').addEventListener('click', event => {
    event.stopPropagation();
    const box = event.currentTarget.getBoundingClientRect();
    exportMenu.hidden = false;
    exportMenu.style.left = `${Math.min(innerWidth - exportMenu.offsetWidth - 8, box.left)}px`;
    exportMenu.style.top = `${box.bottom + 4}px`;
  });
  for (const button of exportMenu.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      exportMenu.hidden = true;
      post('action', { name: 'export', format: button.dataset.format });
    });
  }

  $('shortcut-filter').addEventListener('input', renderShortcutList);
  $('shortcuts-done').addEventListener('click', () => { $('shortcuts').hidden = true; mathfield?.focus(); });
  $('shortcuts-reset').addEventListener('click', () => {
    overrides = {};
    saveOverrides();
    renderShortcutList();
    toast('Default shortcuts restored');
  });

  // The bottom pane's height, dragged at the splitter.
  const setBottomHeight = height => {
    const clamped = Math.max(250, Math.min(innerHeight - 140, height));
    document.documentElement.style.setProperty('--bottom-height', `${clamped}px`);
    return clamped;
  };
  if (Number(stored('vt.bottomHeight'))) setBottomHeight(Number(stored('vt.bottomHeight')));
  if (Number(stored('vt.zoom'))) ui.zoom = Math.min(ZOOM_RANGE[1], Math.max(ZOOM_RANGE[0], Number(stored('vt.zoom'))));
  $('splitter').addEventListener('pointerdown', event => {
    const splitter = event.currentTarget;
    splitter.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const startHeight = $('bottom').getBoundingClientRect().height;
    const move = moveEvent => store('vt.bottomHeight', String(setBottomHeight(startHeight + startY - moveEvent.clientY)));
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', () => splitter.removeEventListener('pointermove', move), { once: true });
  });

  strip.addEventListener('scroll', syncTabToScroll, { passive: true });
  strip.addEventListener('wheel', event => { // A vertical wheel scrolls the strip sideways.
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      strip.scrollLeft += event.deltaY;
      event.preventDefault();
    }
  }, { passive: false });

  codeArea.addEventListener('input', () => {
    updateCodeComposition();
    clearTimeout(codeTimer);
    codeTimer = setTimeout(applyCodeNow, 40);
  });
  codeArea.addEventListener('blur', () => { if (composing?.mode === 'code') closeComposition(); });
  codeArea.addEventListener('keydown', event => {
    if (event.key === 'Tab' && plain(event)) {
      event.preventDefault();
      codeArea.setRangeText('  ', codeArea.selectionStart, codeArea.selectionEnd, 'end');
      codeArea.dispatchEvent(new Event('input'));
    }
  });
  window.addEventListener('blur', closeComposition);

  // A paste replaces a selection across lines (pasted lines become lines); a cut takes it.
  document.addEventListener('paste', event => {
    const text = span && !codeFocused() && event.clipboardData?.getData('text/plain');
    if (!text) return;
    consume(event);
    replaceSpan(text);
  }, true);
  document.addEventListener('cut', event => {
    if (!span || codeFocused()) return;
    consume(event);
    event.clipboardData?.setData('text/plain', spanLatex());
    replaceSpan('');
  }, true);

  // WebKit's menu offers Reload, which would discard the equation: text fields alone keep a menu.
  document.addEventListener('contextmenu', event => { if (!event.target.closest('textarea, input')) event.preventDefault(); });

  // The native host limits input methods to Roman keyboards while the equation has focus.
  document.addEventListener('focusin', () => post('focus', { math: document.activeElement?.tagName === 'MATH-FIELD' }));

  // A font that arrives after a line is drawn (KaTeX's larger sizes, as for ∫) moves the glyphs
  // without MathLive drawing the line again: the lower caret follows them.
  document.fonts?.addEventListener?.('loadingdone', () => lines.forEach(drawCaret));

  // A swipe over a line scrolls the canvas, not the line. A pinch zooms the canvas: in WebKit it
  // comes as gesture events, elsewhere as wheel events with Ctrl (as ⌃-scrolling does).
  let gestureZoom = null; // The zoom when the pinch began.
  canvas.addEventListener('wheel', event => {
    if (event.ctrlKey) {
      event.preventDefault();
      event.stopPropagation();
      if (gestureZoom !== null) return;
      const delta = Math.max(-10, Math.min(10, event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY));
      setZoom(ui.zoom * Math.exp(-delta * 0.01), { x: event.clientX, y: event.clientY });
    } else if (lineOf(event)) {
      event.stopPropagation();
    }
  }, { capture: true, passive: false });
  canvas.addEventListener('gesturestart', event => { event.preventDefault(); gestureZoom = ui.zoom; });
  canvas.addEventListener('gesturechange', event => {
    event.preventDefault();
    if (gestureZoom === null || !Number.isFinite(event.scale)) return;
    setZoom(gestureZoom * event.scale, Number.isFinite(event.clientX) ? { x: event.clientX, y: event.clientY } : null);
  });
  canvas.addEventListener('gestureend', event => { event.preventDefault(); gestureZoom = null; });

  // ---------------------------------------------------------------- hit testing

  /**
   * Where a click at (x, y) puts the caret in a line: the caret position (a stroke as tall as its row)
   * drawn nearest the point. MathLive takes the nearest element and one side of it, so some positions
   * could not be clicked: between \right) and \left\langle, after \middle|. MathLive calls it (see
   * scripts/patches/mathlive-clicks.py).
   */
  function caretOffsetAt(mf, x, y) {
    const model = mf?.model;
    const content = mf?.field; // MathLive's element holding the rendered atoms.
    if (!model || !content) return -1;
    const join = (a, b) => (!a ? b : !b ? a
      : { left: Math.min(a.left, b.left), right: Math.max(a.right, b.right), top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom) });
    const drawn = new Map();
    for (const element of content.querySelectorAll('[data-atom-id]')) {
      const box = element.getBoundingClientRect();
      if (box.width || box.height) drawn.set(element.dataset.atomId, join(drawn.get(element.dataset.atomId), box));
    }
    const extents = new Map(); // An atom with what it holds (scripts, branches).
    const extent = atom => {
      if (!extents.has(atom)) {
        extents.set(atom, null);
        let box = drawn.get(atom.id) ?? null;
        for (const branch of atom.branches ?? []) for (const child of branchAtoms(atom, branch)) box = join(box, extent(child));
        extents.set(atom, box);
      }
      return extents.get(atom);
    };
    const rows = new Map(); // parent → branch → box.
    const rowBox = atom => {
      if (!rows.has(atom.parent)) rows.set(atom.parent, new Map());
      const byBranch = rows.get(atom.parent);
      const name = String(atom.parentBranch);
      if (!byBranch.has(name)) {
        let box = null;
        for (const sibling of branchAtoms(atom.parent, atom.parentBranch)) box = join(box, extent(sibling));
        byBranch.set(name, box ?? (atom.parent?.isRoot ? content.getBoundingClientRect() : extent(atom.parent)));
      }
      return byBranch.get(name);
    };
    const captured = atom => { for (let up = atom.parent; up && !up.isRoot; up = up.parent) if (up.captureSelection) return true; return false; };
    let best = -1;
    let bestScore = Infinity;
    for (let offset = 0; offset <= model.lastOffset; offset += 1) {
      const atom = model.at(offset);
      if (!atom || captured(atom)) continue;
      const row = rowBox(atom);
      // An element drawn without an id of its own (\middle|, with its bracket) ends where the next begins.
      const next = atom.rightSibling ? extent(atom.rightSibling)?.left : null;
      const at = atom.type === 'first' ? (atom.rightSibling ? next : row?.left)
        : extent(atom)?.right ?? (atom.rightSibling ? next : row?.right);
      if (!row || !Number.isFinite(at)) continue;
      const dy = y < row.top ? row.top - y : y > row.bottom ? y - row.bottom : 0;
      let depth = 0;
      for (let up = atom.parent; up && !up.isRoot; up = up.parent) depth += 1;
      const score = Math.abs(x - at) + dy - depth * 0.01; // Equally near: the inner position.
      if (score < bestScore) { bestScore = score; best = offset; }
    }
    return best;
  }
  window.vtOffsetFromPoint = caretOffsetAt;

  /** The top-level offset in a line nearest to x (MathLive's own hit test needs the line focused). */
  function offsetAtX(field, x) {
    const model = fieldModel(field);
    if (!model) return 0;
    let offset = 0;
    for (const atom of model.root.body) {
      if (atom.type === 'first') continue;
      const box = field._mathfield.getHTMLElement?.(atom)?.getBoundingClientRect();
      if (!box || x < box.left + box.width / 2) break;
      offset = model.offsetOf(atom);
    }
    return offset;
  }

  /** The line level with y, or null. */
  const lineBeside = y => lines.find(field => { const box = field.getBoundingClientRect(); return y >= box.top && y < box.bottom; }) ?? null;

  /** The line level with y, else the first or last. */
  const lineAt = y => lineBeside(y) ?? (y < lines[0].getBoundingClientRect().top ? lines[0] : lines.at(-1));

  /** The position {line, offset} under a point: above the lines, the start; below them, the end. */
  function positionAt(x, y) {
    if (y < lines[0].getBoundingClientRect().top) return { line: 0, offset: 0 };
    if (y >= lines.at(-1).getBoundingClientRect().bottom) return { line: lines.length - 1, offset: lines.at(-1).lastOffset };
    const field = lineAt(y);
    return { line: lines.indexOf(field), offset: offsetAtX(field, x) };
  }

  /** The raw caret for a click on the raw text being typed (one atom per character), or null. */
  function preeditIndexAt(composition, x, y) {
    if (!shownInLine(composition)) return null;
    const model = fieldModel(composition.field);
    const boxes = [];
    for (let offset = composition.start + 1; offset <= composition.end; offset += 1) {
      boxes.push(composition.field._mathfield.getHTMLElement?.(model.at(offset))?.getBoundingClientRect() ?? null);
    }
    const shown = boxes.filter(box => box && box.width > 0);
    if (!shown.length) return null;
    const left = Math.min(...shown.map(box => box.left)) - 4;
    const right = Math.max(...shown.map(box => box.right)) + 4;
    const top = Math.min(...shown.map(box => box.top)) - 6;
    const bottom = Math.max(...shown.map(box => box.bottom)) + 6;
    if (x < left || x > right || y < top || y > bottom) return null;
    let index = 0;
    boxes.forEach((box, at) => { if (box && box.width > 0 && x > box.left + box.width / 2) index = at + 1; });
    return Math.min(index, composition.raw.length);
  }

  // ---------------------------------------------------------------- pointer

  /** Runs `action` once the current click is over (not when the system cancels it). */
  function afterPointer(action) {
    const done = () => { document.removeEventListener('pointercancel', cancel, true); setTimeout(action); };
    const cancel = () => document.removeEventListener('pointerup', done, true);
    document.addEventListener('pointerup', done, { once: true, capture: true });
    document.addEventListener('pointercancel', cancel, { once: true, capture: true });
  }

  // A click on the raw text being typed moves its caret there; a click elsewhere leaves the raw text
  // in the equation (as in AxMath) and places the caret as usual. A click on raw text left in the
  // equation opens it at the click. The glyphs under the pointer tell where: when the click is
  // handled, MathLive (in WebKit) has not placed its caret yet. Registered before the drag handler,
  // which must not see a click this one takes.
  document.addEventListener('pointerdown', event => {
    const target = lineOf(event);
    if ($('candidates').contains(event.target) || !target) return;
    const composition = composing?.mode === 'math' ? composing : null;
    const point = { x: event.clientX, y: event.clientY };
    if (!composition) {
      afterPointer(() => {
        const model = fieldModel();
        const hit = !composing && model && rawAtPoint(model, point.x, point.y);
        if (hit) openRaw(hit.atom, hit.index);
      });
      return;
    }
    const index = preeditIndexAt(composition, point.x, point.y);
    if (index === null) {
      // The raw text stays, then the caret goes to the click (measured by MathLive or the drag code,
      // the click would be against the line as it was before).
      consume(event);
      parkComposition();
      requestAnimationFrame(() => {
        const line = lines.indexOf(target);
        if (line < 0) return;
        const offset = target.getOffsetFromPoint?.(point.x, point.y) ?? -1;
        focusAt(line, offset >= 0 ? offset : offsetAtX(target, point.x));
        syncFromField();
      });
      return;
    }
    afterPointer(() => {
      if (composing !== composition) return;
      composition.caret = index;
      composition.preedit = null; // Drawn again, which puts MathLive's caret there too.
      refreshComposition();
    });
  }, true);

  // Dragging from one line into others selects across them, as in classic editors. One gesture at a
  // time (by pointer id): within its line MathLive tracks it, beside or below the lines this code
  // does from the start, and once it leaves its line this code alone.
  let drag = null;
  let dragCount = 0;

  // Captured: MathLive keeps pointer events in a line to itself.
  document.addEventListener('pointerdown', event => {
    endTypingRun();
    const clicked = lineOf(event);
    const inCanvas = event.composedPath().includes(canvas);
    const target = clicked ?? (inCanvas ? lineBeside(event.clientY) : null);
    if (target && event.button === 0 && event.shiftKey && mathfield && (span || target !== mathfield)) {
      // ⇧-click in another line: the selection runs from where it began to the click.
      consume(event);
      setSpan(span ? span.anchor : topLevelPosition(mathfield, false), { line: lines.indexOf(target), offset: offsetAtX(target, event.clientX) });
      requestAnimationFrame(() => paintSpan({ redraw: true }));
      return;
    }
    if (event.button === 0 && !event.shiftKey && event.isPrimary !== false && lines.length &&
        (clicked || event.target === canvas || event.target === fieldHost)) {
      drag = {
        pointerId: event.pointerId, id: ++dragCount, field: clicked, owned: !clicked,
        anchor: clicked ? { line: lines.indexOf(clicked), offset: offsetAtX(clicked, event.clientX) }
          : positionAt(event.clientX, event.clientY),
      };
    }
    // A click in the equation area ends a selection across lines (the toolbar and palette act on it).
    // The line clicked, or beside the click, keeps its caret; below the lines, the last. The others
    // collapse once the click has moved the focus (earlier, the focus would stay).
    if (event.shiftKey || !inCanvas) return;
    const kept = clicked ?? lineBeside(event.clientY) ?? lines.at(-1);
    if (span) endSpan(kept, false); // At once: a key typed right after must not replace everything.
    document.addEventListener('pointerup', () => setTimeout(() => { if (!span) collapseLines(kept); }),
      { once: true, capture: true });
  }, true);

  /** Moves the drag's end to the point; its first move out of the starting line takes it over. */
  function dragTo(x, y) {
    const focus = positionAt(x, y);
    if (!drag.owned) {
      if (focus.line === drag.anchor.line) return; // MathLive's own selection in its line.
      // MathLive stops tracking (and releases the pointer) on a cancel: the line has one writer.
      drag.owned = true;
      drag.field?._mathfield?.field?.dispatchEvent(new PointerEvent('pointercancel', {
        pointerId: drag.pointerId, bubbles: true, composed: true }));
    }
    if (focus.line === drag.anchor.line && focus.offset === drag.anchor.offset) {
      if (span) { endSpan(lines[focus.line]); lines[focus.line].position = focus.offset; }
      return;
    }
    setSpan(drag.anchor, focus);
    if (drag.painting) return;
    drag.painting = true; // Painted once per frame, for the gesture that asked.
    const gesture = drag;
    requestAnimationFrame(() => {
      gesture.painting = false;
      if (drag === gesture || drag === null) paintSpan({ redraw: true });
    });
  }

  const endDrag = () => { drag = null; };
  document.addEventListener('pointermove', event => {
    if (drag && event.pointerId === drag.pointerId && event.buttons & 1) dragTo(event.clientX, event.clientY);
  }, true);
  document.addEventListener('pointerup', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    dragTo(event.clientX, event.clientY); // The release point is the end, even without a move to it.
    const { owned } = drag;
    endDrag();
    if (owned && span) requestAnimationFrame(() => paintSpan({ redraw: true }));
  }, true);
  // A gesture the system cancels (not our own cancel), or a window left mid-drag, ends; the selection stays.
  document.addEventListener('pointercancel', event => { if (event.isTrusted && event.pointerId === drag?.pointerId) endDrag(); }, true);
  window.addEventListener('blur', endDrag);

  document.addEventListener('mousedown', event => {
    if (composing && !$('candidates').contains(event.target) && !lineOf(event)) parkComposition();
    if (!exportMenu.hidden && !exportMenu.contains(event.target)) exportMenu.hidden = true;
    if (recording && !$('recorder').contains(event.target)) stopRecording();
  });

  // A click beside a line puts the caret there in the line; below the lines, at the end.
  canvas.addEventListener('mousedown', event => {
    if (event.target !== canvas && event.target !== fieldHost) return;
    event.preventDefault();
    const beside = lineBeside(event.clientY);
    if (beside) { focusAt(lines.indexOf(beside), offsetAtX(beside, event.clientX)); return; }
    const last = lines.at(-1);
    if (!last) return;
    last.focus();
    mathfield = last;
    last.executeCommand('moveToMathfieldEnd');
  });

  canvas.addEventListener('pointerdown', () => { pointerHeld = true; }, { capture: true });
  for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => { pointerHeld = false; }, { capture: true });
  window.addEventListener('blur', () => { pointerHeld = false; });

  setMode('symbols');

  // ---------------------------------------------------------------- API for the native host

  window.vt = {
    async setState(update = {}) {
      await ready;
      const next = normalizedState(update);
      const latexChanged = next.latex !== state.latex;
      Object.assign(state, next);
      if (latexChanged) {
        await setDocumentLatex(state.latex);
        codeArea.value = state.latex;
        resetHistory(); // A document opened from outside starts a new history.
      }
      applyPresentation();
      scheduleValidation();
      return true;
    },
    getState: () => ({ ...state }),
    async insert(latex) { await ready; return insertLatex(latex); },
    async command(name) {
      await ready;
      if (name === 'focus') { mathfield.focus(); return true; }
      if (name === 'showShortcuts') { showShortcuts(); return true; }
      if (name === 'symbols' || name === 'code') return setMode(name, { focus: true });
      if (!COMMANDS[name]) throw new Error(`Unknown command: ${name}`);
      return COMMANDS[name].run();
    },
    runShortcut,
    setTheme: mode => setTheme(mode),
    selectionLatex,
    copyLatex,
    setShortcutOverrides(raw) { overrides = sanitizeOverrides(raw); rebuildKeymap(); },
    setCandidateMemory(json) { candidateMemory = sanitizeMemory(JSON.parse(json)); }, // Choices made in another window.
    toast,
    async exportSVG(snapshot) {
      await ready;
      const result = await VTRender.render(normalizedState(snapshot || {}));
      if (!result.valid) throw new Error(result.error);
      return { svg: result.svg, width: result.width, height: result.height, mathml: result.mathml };
    },
    ready,
  };
})();
