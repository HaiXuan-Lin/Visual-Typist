'use strict';
// The web edition: in a browser, what the app's native side does (files, clipboard, export, settings)
// is done here. editor.js sends its messages to VTWebBridge when there is no app.
(() => {
  if (window.webkit?.messageHandlers?.vt) return;
  const store = (key, value) => { try { localStorage.setItem(key, value); } catch (_) { /* Optional. */ } };
  const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (_) { return fallback; } };
  window.VT_USER_SHORTCUTS ??= stored('vt.shortcuts', {});
  window.VT_CANDIDATE_MEMORY ??= stored('vt.candidates', {});
  document.documentElement.classList.add('web-edition'); // PDF export and the like are the app's.

  const MARGIN = 12; // As in the app's exports.

  function download(name, data, type) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  /** The selection, or else the equation, as a standalone SVG sized in points like the app's. */
  async function exportSVG() {
    const rendered = await vt.exportSVG({ latex: vt.selectionLatex() ?? vt.getState().latex });
    const width = rendered.width + 2 * MARGIN;
    const height = rendered.height + 2 * MARGIN;
    const svg = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}pt" height="${height}pt" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="white"/><g transform="translate(${MARGIN} ${MARGIN})">${rendered.svg}</g></svg>\n`;
    return { svg, width, height, mathml: rendered.mathml };
  }

  async function exportPNG(scale = 2) {
    const { svg, width, height } = await exportSVG();
    const image = new Image();
    image.src = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(image.src);
    return new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  }

  function open() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.vteq,.json,.tex,.latex,.txt';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      const text = await file.text();
      try {
        const data = /\.(vteq|json)$/i.test(file.name) ? JSON.parse(text) : { latex: text };
        const settings = { fontSize: data.fontSize, color: data.colorHex, displayStyle: data.displayStyle, alignment: data.alignment };
        await vt.setState({ latex: data.latex ?? '', ...Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)) });
        vt.toast(`Opened ${file.name}`);
      } catch (_) {
        vt.toast(`Can't open ${file.name}`);
      }
    });
    input.click();
  }

  async function act({ name, format }) {
    const state = vt.getState();
    switch (name) {
      case 'new': await vt.setState({ latex: '' }); break;
      case 'open': open(); break;
      case 'save':
        download('Equation.vteq', JSON.stringify({ schemaVersion: 1, latex: state.latex, fontSize: state.fontSize, colorHex: state.color,
          displayStyle: state.displayStyle, alignment: state.alignment, transparentBackground: false }, null, 2), 'application/json');
        break;
      case 'copyLatex':
        await navigator.clipboard.writeText(vt.copyLatex());
        vt.toast('LaTeX copied');
        break;
      case 'copyImage':
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': exportPNG() })]);
        vt.toast('Image copied');
        break;
      case 'export':
        if (format === 'svg') download('Equation.svg', (await exportSVG()).svg, 'image/svg+xml');
        else if (format === 'png') download('Equation.png', await exportPNG(), 'image/png');
        else if (format === 'latex') download('Equation.tex', VTLatex.standaloneTeX(state), 'text/x-tex');
        else if (format === 'mathml') download('Equation.mml', (await exportSVG()).mathml, 'application/mathml+xml');
        break;
      default:
    }
  }

  window.VTWebBridge = (type, payload) => {
    if (type === 'action') act(payload).catch(error => vt.toast(error?.message || 'This needs the Mac app.'));
    else if (type === 'theme') store('vt.theme', payload.mode);
    else if (type === 'saveShortcuts') store('vt.shortcuts', JSON.stringify(payload.overrides));
    else if (type === 'candidateMemory') store('vt.candidates', payload.memory);
  };
})();
