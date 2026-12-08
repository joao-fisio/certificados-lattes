// Lattes Certificados — montagem do dossiê em PDF
//
// Módulo ES carregado sob demanda (só quando o usuário gera um dossiê).
// Entrada: dados da capa + seções/grupos/itens com os bytes de cada comprovante.
// Saída: PDF único com capa, sumário clicável, marcadores (painel lateral),
// páginas de abertura por seção e comprovantes identificados.

import {
  PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFString, PDFHexString,
  EncryptedPDFError,
} from '../lib/pdf-lib.esm.min.js';

const A4 = [595.28, 841.89];
const M = { left: 62, right: 56, top: 64, bottom: 58 };
const CONTENT_W = A4[0] - M.left - M.right;

const GRAY_900 = rgb(0.13, 0.13, 0.15);
const GRAY_600 = rgb(0.38, 0.38, 0.42);
const GRAY_400 = rgb(0.62, 0.62, 0.66);
const GRAY_200 = rgb(0.86, 0.86, 0.89);
const WHITE = rgb(1, 1, 1);

// ── Texto: as fontes padrão do PDF usam a codificação WinAnsi (CP-1252) ─────
const CP1252_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
const REPLACE = {
  '‐': '-', '‑': '-', '‒': '-', '―': '—', '−': '-',
  '′': "'", '″': '"', '\u00a0': ' ', '\u2009': ' ', '\u200a': ' ', '\u202f': ' ',
  '≥': '>=', '≤': '<=', '→': '->', '←': '<-', '•': '•', 'α': 'alfa',
  'β': 'beta', 'μ': 'u', '™': '™', '…': '…',
};
export function winAnsi(s) {
  let out = '';
  for (const ch of String(s ?? '').normalize('NFC')) {
    const c = ch.codePointAt(0);
    if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || CP1252_EXTRA.has(ch)) { out += ch; continue; }
    if (c === 0x09 || c === 0x0a || c === 0x0d) { out += ' '; continue; }
    if (REPLACE[ch] !== undefined) { out += REPLACE[ch]; continue; }
    const base = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    out += /^[\x20-\x7e\xa0-\xff]+$/.test(base) ? base : '?';
  }
  return out;
}

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  const n = parseInt(m ? m[1] : '1351b4', 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}
function tint(c, t) { // mistura com branco (t = 0 → cor, 1 → branco)
  return rgb(c.red + (1 - c.red) * t, c.green + (1 - c.green) * t, c.blue + (1 - c.blue) * t);
}

function wrap(text, font, size, maxW, maxLines = Infinity) {
  const words = winAnsi(text).replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let line = '';
  for (let i = 0; i < words.length; i++) {
    let w = words[i];
    // palavra maior que a linha inteira (URLs, DOIs): quebra no meio
    while (font.widthOfTextAtSize(w, size) > maxW) {
      let cut = w.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > maxW) cut--;
      if (line) { lines.push(line); line = ''; }
      lines.push(w.slice(0, cut));
      w = w.slice(cut);
    }
    const test = line ? line + ' ' + w : w;
    if (font.widthOfTextAtSize(test, size) <= maxW) { line = test; continue; }
    lines.push(line);
    line = w;
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last && font.widthOfTextAtSize(last + '…', size) > maxW) last = last.slice(0, -1).trimEnd();
    kept[maxLines - 1] = last + '…';
    return kept;
  }
  return lines;
}

// ── Anotações (links internos/externos) e marcadores ────────────────────────
function addLink(doc, page, rect, target) {
  const ctx = doc.context;
  const dict = {
    Type: 'Annot', Subtype: 'Link',
    Rect: rect.map((n) => Math.round(n * 100) / 100),
    Border: [0, 0, 0],
  };
  if (typeof target === 'string') {
    dict.A = ctx.obj({ Type: 'Action', S: 'URI', URI: PDFString.of(target) });
  } else {
    dict.Dest = [target.ref, PDFName.of('Fit')];
  }
  page.node.addAnnot(ctx.register(ctx.obj(dict)));
}

function buildOutline(doc, nodes) {
  // nodes: [{ title, page, children: [...] }]
  const ctx = doc.context;
  const rootRef = ctx.nextRef();
  function level(list, parentRef) {
    const refs = list.map(() => ctx.nextRef());
    let total = 0;
    list.forEach((n, i) => {
      const d = ctx.obj({
        Title: PDFHexString.fromText(winAnsiSafeTitle(n.title)),
        Parent: parentRef,
        Dest: [n.page.ref, PDFName.of('Fit')],
      });
      if (i > 0) d.set(PDFName.of('Prev'), refs[i - 1]);
      if (i < list.length - 1) d.set(PDFName.of('Next'), refs[i + 1]);
      if (n.children && n.children.length) {
        const sub = level(n.children, refs[i]);
        d.set(PDFName.of('First'), sub.first);
        d.set(PDFName.of('Last'), sub.last);
        // contagem negativa = item começa recolhido (seções longas ficam arrumadas)
        d.set(PDFName.of('Count'), ctx.obj(n.open ? sub.count : -sub.count));
        if (n.open) total += sub.count;
      }
      ctx.assign(refs[i], d);
      total += 1;
    });
    return { first: refs[0], last: refs[refs.length - 1], count: total };
  }
  const top = level(nodes, rootRef);
  ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', First: top.first, Last: top.last, Count: top.count }));
  doc.catalog.set(PDFName.of('Outlines'), rootRef);
  doc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
}
// Títulos de marcadores aceitam Unicode (UTF-16), só limpamos controles
function winAnsiSafeTitle(s) { return String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180); }

// ── Desenho em páginas possivelmente rotacionadas (/Rotate 90/180/270) ──────
// Converte coordenadas "visuais" (u à direita, v para cima, a partir do canto
// inferior esquerdo como a página é exibida) para o espaço do PDF.
function visualFrame(page) {
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  const box = page.getCropBox ? page.getCropBox() : page.getMediaBox();
  const { x: x0, y: y0, width: w, height: h } = box;
  const vw = rot % 180 === 0 ? w : h;
  const vh = rot % 180 === 0 ? h : w;
  const map = (u, v) => {
    switch (rot) {
      case 90: return { x: x0 + (w - v), y: y0 + u };
      case 180: return { x: x0 + w - u, y: y0 + h - v };
      case 270: return { x: x0 + v, y: y0 + h - u };
      default: return { x: x0 + u, y: y0 + v };
    }
  };
  return { rot, vw, vh, map, angle: degrees(rot === 0 ? 0 : (rot === 90 ? 90 : rot === 180 ? 180 : 270)) };
}

function stampPage(doc, page, fonts, color, text, tocPage) {
  const f = visualFrame(page);
  const size = Math.max(6.5, Math.min(8, f.vw / 75));
  const tw = fonts.bold.widthOfTextAtSize(text, size);
  const padX = 7, h = size + 7;
  const w = tw + padX * 2;
  const margin = Math.max(6, Math.min(14, f.vw * 0.018));
  const u = f.vw - w - margin;
  const v = f.vh - h - margin;
  const o = f.map(u, v);
  page.drawRectangle({
    x: o.x, y: o.y, width: w, height: h, rotate: f.angle,
    color: WHITE, opacity: 0.92, borderColor: color, borderWidth: 0.7, borderOpacity: 0.9,
  });
  const t = f.map(u + padX, v + (h - size) / 2 + size * 0.22);
  page.drawText(text, { x: t.x, y: t.y, size, font: fonts.bold, color, rotate: f.angle });
  // retângulo clicável (alinhado aos eixos do PDF)
  const c = [f.map(u, v), f.map(u + w, v), f.map(u, v + h), f.map(u + w, v + h)];
  const xs = c.map((p) => p.x), ys = c.map((p) => p.y);
  addLink(doc, page, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], tocPage);
}

function footer(page, fonts, n, total) {
  const s = `${n} / ${total}`;
  const size = 8;
  page.drawText(s, { x: A4[0] - M.right - fonts.regular.widthOfTextAtSize(s, size), y: 30, size, font: fonts.regular, color: GRAY_400 });
}

// ── Carregamento dos comprovantes ───────────────────────────────────────────
async function rasterize(bytes, onPage) {
  const pdfjs = await import('../lib/pdf.min.js');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../lib/pdf.worker.min.js', import.meta.url).href;
  const task = pdfjs.getDocument({
    data: bytes.slice(), isEvalSupported: false, useSystemFonts: true, enableXfa: false,
  });
  const pdf = await task.promise;
  const out = [];
  try {
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const base = page.getViewport({ scale: 1 });
      // ~200 dpi, limitado para não estourar memória em páginas enormes
      const scale = Math.min(200 / 72, 4000 / Math.max(base.width, base.height));
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      // intent 'print': o modo "display" avança a cada requestAnimationFrame, que o
      // navegador pausa em abas em segundo plano (a geração travaria ao trocar de aba)
      await page.render({ canvasContext: ctx, viewport: vp, intent: 'print' }).promise;
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.9));
      out.push({ jpg: new Uint8Array(await blob.arrayBuffer()), w: base.width, h: base.height });
      page.cleanup();
      canvas.width = canvas.height = 0;
      onPage && onPage(i, pdf.numPages);
    }
  } finally {
    await pdf.destroy();
  }
  return out;
}

async function loadSource(bytes, onPage) {
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    if (doc.getPageCount() === 0) throw new Error('PDF sem páginas');
    return { kind: 'pdf', doc, pages: doc.getPageCount() };
  } catch (err) {
    // PDFs criptografados (comum em certificados de plataformas) ou malformados:
    // renderiza cada página como imagem com o pdf.js.
    const encrypted = err instanceof EncryptedPDFError || /encrypt/i.test(String(err && err.message));
    if (typeof document === 'undefined') return { kind: 'error', pages: 1, reason: encrypted ? 'PDF protegido' : String(err.message || err) };
    try {
      const images = await rasterize(bytes, onPage);
      if (!images.length) throw new Error('PDF sem páginas');
      return { kind: 'images', images, pages: images.length, encrypted };
    } catch (err2) {
      return { kind: 'error', pages: 1, reason: encrypted ? 'PDF protegido por senha' : 'arquivo PDF danificado ou incompatível' };
    }
  }
}

// ── Montagem ────────────────────────────────────────────────────────────────
/**
 * @param {object} input
 *  cover: { title, subtitle, name, info, dateText, color, lattesId, cvUrl }
 *  options: { sectionPages: boolean, stamp: boolean }
 *  sections: [{ title, groups: [{ title, items: [{ number, label, fileName, getBytes: async () => Uint8Array }] }] }]
 *  onProgress: (text, fraction) => void
 */
export async function buildDossier(input) {
  const { cover = {}, options = {}, sections = [], onProgress = () => {} } = input;
  const color = hexToRgb(cover.color);
  const out = await PDFDocument.create();
  const fonts = {
    regular: await out.embedFont(StandardFonts.Helvetica),
    bold: await out.embedFont(StandardFonts.HelveticaBold),
    italic: await out.embedFont(StandardFonts.HelveticaOblique),
  };

  const allItems = [];
  for (const s of sections) for (const g of s.groups) for (const it of g.items) allItems.push(it);
  const report = { items: allItems.length, rasterized: [], failed: [], pages: 0 };

  // 1) Carrega cada comprovante (precisamos do nº de páginas para o sumário)
  for (let i = 0; i < allItems.length; i++) {
    const it = allItems[i];
    onProgress(`Lendo comprovante ${i + 1} de ${allItems.length}…`, (i / allItems.length) * 0.6);
    let bytes;
    try {
      bytes = await it.getBytes();
    } catch (err) {
      it.src = { kind: 'error', pages: 1, reason: (err && err.userMessage) || 'arquivo não encontrado ou sem permissão de leitura' };
      report.failed.push({ number: it.number, label: it.label, fileName: it.fileName, reason: it.src.reason });
      continue;
    }
    it.src = await loadSource(bytes, (p, n) =>
      onProgress(`Convertendo páginas protegidas (${p}/${n}) do comprovante ${i + 1}…`, (i / allItems.length) * 0.6));
    if (it.src.kind === 'images') report.rasterized.push({ number: it.number, fileName: it.fileName });
    if (it.src.kind === 'error') report.failed.push({ number: it.number, label: it.label, fileName: it.fileName, reason: it.src.reason });
  }

  // 2) Planeja o sumário (linhas e páginas) para conhecer a numeração final
  onProgress('Organizando o sumário…', 0.62);
  const TOC = { title: 26, section: 11.5, group: 9, item: 9, lh: 12.2, numW: 34, pageW: 30 };
  const tocLines = []; // { type, height, ... }
  sections.forEach((s, si) => {
    tocLines.push({ type: 'section', s, si, height: 30 });
    s.groups.forEach((g) => {
      if (g.title) tocLines.push({ type: 'group', g, height: 17, lines: wrap(g.title.toUpperCase(), fonts.bold, TOC.group, CONTENT_W - TOC.numW - TOC.pageW, 1) });
      g.items.forEach((it) => {
        const lines = wrap(it.label, fonts.regular, TOC.item, CONTENT_W - TOC.numW - TOC.pageW - 10, 2);
        tocLines.push({ type: 'item', it, lines, height: lines.length * TOC.lh + 5 });
      });
    });
  });
  const tocFirstTop = A4[1] - M.top - 64; // abaixo do título "Sumário"
  const tocTop = A4[1] - M.top;
  const tocPages = [[]];
  let y = tocFirstTop;
  for (const line of tocLines) {
    // não deixa um título de seção/grupo sozinho no pé da página
    const need = line.type === 'item' ? line.height : line.height + 26;
    if (y - need < M.bottom) { tocPages.push([]); y = tocTop; }
    line.y = y;
    tocPages[tocPages.length - 1].push(line);
    y -= line.height;
  }

  let pageNo = 1 + tocPages.length; // capa + sumário
  for (const s of sections) {
    if (options.sectionPages) { pageNo += 1; s.pageNo = pageNo; }
    for (const g of s.groups) for (const it of g.items) {
      it.pageNo = pageNo + 1;
      if (!options.sectionPages && s.pageNo == null) s.pageNo = it.pageNo;
      if (g.pageNo == null) g.pageNo = it.pageNo;
      pageNo += it.src.pages;
    }
  }
  const total = pageNo;

  // 3) Capa e páginas do sumário (o conteúdo do sumário é desenhado no fim)
  const coverPage = out.addPage(A4);
  const tocPageObjs = tocPages.map(() => out.addPage(A4));

  // 4) Seções e comprovantes
  let done = 0;
  for (let si = 0; si < sections.length; si++) {
    const s = sections[si];
    if (options.sectionPages) {
      const p = out.addPage(A4);
      s.page = p;
      drawSectionPage(p, s, si, fonts, color, total);
      addLink(out, p, [M.left, 24, A4[0] - M.right, 44], tocPageObjs[0]);
    }
    for (const g of s.groups) {
      for (const it of g.items) {
        onProgress(`Montando ${it.number} — ${done + 1} de ${allItems.length}…`, 0.62 + (done / allItems.length) * 0.33);
        const stampText = winAnsi(`Doc. ${it.number}  ·  p. ${it.pageNo}`);
        let pages = [];
        if (it.src.kind === 'pdf') {
          pages = await out.copyPages(it.src.doc, it.src.doc.getPageIndices());
          pages.forEach((p) => out.addPage(p));
          it.src.doc = null; // libera memória
        } else if (it.src.kind === 'images') {
          for (const img of it.src.images) {
            const jpg = await out.embedJpg(img.jpg);
            const p = out.addPage([img.w, img.h]);
            p.drawImage(jpg, { x: 0, y: 0, width: img.w, height: img.h });
            pages.push(p);
          }
          it.src.images = null;
        } else {
          const p = out.addPage(A4);
          drawErrorPage(p, it, fonts, color);
          pages.push(p);
        }
        it.page = pages[0];
        if (!s.page) s.page = pages[0];
        if (!g.page) g.page = pages[0];
        pages.forEach((p, k) => {
          if (options.stamp !== false) stampPage(out, p, fonts, color, stampText.replace(/p\. \d+$/, `p. ${it.pageNo + k}`), tocPageObjs[0]);
        });
        done++;
      }
    }
  }

  // 5) Capa e sumário com links
  onProgress('Criando links e marcadores…', 0.96);
  drawCover(out, coverPage, cover, fonts, color, { items: allItems.length, sections: sections.length, total });
  tocPages.forEach((lines, i) => drawTocPage(out, tocPageObjs[i], lines, i, fonts, color, TOC, total, i + 2));

  // 6) Marcadores (painel lateral do leitor de PDF)
  const outline = [
    { title: 'Capa', page: coverPage },
    { title: 'Sumário', page: tocPageObjs[0] },
    ...sections.map((s, si) => ({
      title: `${si + 1}. ${s.title}`,
      page: s.page,
      open: false,
      children: s.groups.flatMap((g) => {
        const items = g.items.map((it) => ({ title: `${it.number}  ${shortLabel(it.label)}`, page: it.page }));
        return g.title ? [{ title: g.title, page: g.page, open: false, children: items }] : items;
      }),
    })),
  ];
  buildOutline(out, outline);

  out.setTitle(cover.title || 'Dossiê de comprovação — Currículo Lattes', { showInWindowTitleBar: true });
  if (cover.name) out.setAuthor(cover.name);
  if (cover.subtitle) out.setSubject(cover.subtitle);
  out.setCreator('Lattes Certificados (extensão de navegador)');
  out.setProducer('Lattes Certificados + pdf-lib');
  out.setLanguage('pt-BR');
  out.setCreationDate(new Date());
  out.setModificationDate(new Date());

  onProgress('Salvando o PDF…', 0.98);
  const bytes = await out.save({ useObjectStreams: true });
  report.pages = out.getPageCount();
  onProgress('Pronto!', 1);
  return { bytes, report };
}

// Espaçamento entre letras (rótulos em caixa alta), sem depender de recursos da fonte
function spaced(s) { return winAnsi(s).split('').join('\u00a0').replace(/\u00a0 \u00a0/g, '   '); }

function shortLabel(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > 110 ? t.slice(0, 107).trimEnd() + '…' : t;
}

// ── Páginas geradas ─────────────────────────────────────────────────────────
function drawCover(doc, page, c, fonts, color, stats) {
  const [W, H] = A4;
  page.drawRectangle({ x: 0, y: 0, width: 16, height: H, color });
  page.drawRectangle({ x: 16, y: 0, width: 5, height: H, color: tint(color, 0.7) });

  let y = H - 120;
  const x = 80;
  const maxW = W - x - 70;
  page.drawText(spaced('CURRÍCULO LATTES'), { x, y, size: 10, font: fonts.bold, color });
  y -= 46;
  for (const line of wrap(c.title || 'Dossiê de Comprovação', fonts.bold, 30, maxW, 4)) {
    page.drawText(line, { x, y, size: 30, font: fonts.bold, color: GRAY_900 });
    y -= 36;
  }
  if (c.subtitle) {
    y -= 2;
    for (const line of wrap(c.subtitle, fonts.regular, 14, maxW, 4)) {
      page.drawText(line, { x, y, size: 14, font: fonts.regular, color: GRAY_600 });
      y -= 19;
    }
  }
  y -= 26;
  page.drawRectangle({ x, y, width: 56, height: 3, color });
  y -= 44;
  if (c.name) {
    for (const line of wrap(c.name, fonts.bold, 20, maxW, 2)) {
      page.drawText(line, { x, y, size: 20, font: fonts.bold, color: GRAY_900 });
      y -= 26;
    }
  }
  if (c.info) {
    y -= 4;
    for (const para of String(c.info).split(/\r?\n/)) {
      if (!para.trim()) { y -= 8; continue; }
      for (const line of wrap(para, fonts.regular, 11.5, maxW)) {
        if (y < 230) break;
        page.drawText(line, { x, y, size: 11.5, font: fonts.regular, color: GRAY_600 });
        y -= 16;
      }
    }
  }

  // Rodapé da capa
  let by = 150;
  const stat = `${stats.items} comprovante${stats.items === 1 ? '' : 's'} em ${stats.sections} seç${stats.sections === 1 ? 'ão' : 'ões'}  ·  ${stats.total} páginas`;
  page.drawText(winAnsi(stat), { x, y: by, size: 10, font: fonts.regular, color: GRAY_600 });
  by -= 18;
  if (c.lattesId) {
    page.drawText(winAnsi(`ID Lattes: ${c.lattesId}`), { x, y: by, size: 10, font: fonts.regular, color: GRAY_600 });
    by -= 18;
  }
  if (c.cvUrl) {
    const label = winAnsi('Ver o currículo na Plataforma Lattes');
    const w = fonts.bold.widthOfTextAtSize(label, 10);
    page.drawText(label, { x, y: by, size: 10, font: fonts.bold, color });
    page.drawLine({ start: { x, y: by - 2 }, end: { x: x + w, y: by - 2 }, thickness: 0.6, color });
    addLink(doc, page, [x - 2, by - 5, x + w + 2, by + 11], c.cvUrl);
    by -= 18;
  }
  if (c.dateText) {
    page.drawText(winAnsi(c.dateText), { x, y: 80, size: 11, font: fonts.bold, color: GRAY_900 });
  }
}

function drawTocPage(doc, page, lines, index, fonts, color, T, total, pageNumber) {
  const [W, H] = A4;
  if (index === 0) {
    page.drawText(winAnsi('Sumário'), { x: M.left, y: H - M.top - 26, size: T.title, font: fonts.bold, color: GRAY_900 });
    page.drawRectangle({ x: M.left, y: H - M.top - 40, width: 40, height: 3, color });
    const hint = winAnsi('Clique em qualquer item para ir direto ao comprovante.');
    page.drawText(hint, { x: M.left + 52, y: H - M.top - 41, size: 8.5, font: fonts.italic, color: GRAY_400 });
  }
  const right = W - M.right;
  const leader = (fromX, yy, font, size, txt) => {
    const pw = font.widthOfTextAtSize(txt, size);
    page.drawText(txt, { x: right - pw, y: yy, size, font, color: GRAY_600 });
    const unit = ' .';
    const unitW = fonts.regular.widthOfTextAtSize(unit, size);
    const start = fromX + 4, end = right - pw - 5;
    const n = Math.floor((end - start) / unitW);
    if (n > 0) page.drawText(unit.repeat(n), { x: end - n * unitW, y: yy, size, font: fonts.regular, color: GRAY_400 });
  };

  for (const l of lines) {
    if (l.type === 'section') {
      const yy = l.y - 20;
      const num = `${l.si + 1}`;
      page.drawRectangle({ x: M.left, y: yy - 4, width: 20, height: 16, color });
      const nw = fonts.bold.widthOfTextAtSize(num, 9.5);
      page.drawText(num, { x: M.left + 10 - nw / 2, y: yy + 0.5, size: 9.5, font: fonts.bold, color: WHITE });
      const title = wrap(l.s.title, fonts.bold, T.section, CONTENT_W - T.numW - T.pageW, 1)[0];
      page.drawText(title, { x: M.left + T.numW - 6, y: yy, size: T.section, font: fonts.bold, color });
      const tw = fonts.bold.widthOfTextAtSize(title, T.section);
      leader(M.left + T.numW - 6 + tw, yy, fonts.bold, T.section, String(l.s.pageNo));
      addLink(doc, page, [M.left, yy - 6, right, yy + 14], l.s.page);
    } else if (l.type === 'group') {
      let yy = l.y - 12;
      for (const t of l.lines) {
        page.drawText(t, { x: M.left + T.numW - 6, y: yy, size: T.group, font: fonts.bold, color: GRAY_600 });
        yy -= 11;
      }
      addLink(doc, page, [M.left, l.y - l.height + 2, right, l.y - 2], l.g.page);
    } else {
      let yy = l.y - 10;
      page.drawText(winAnsi(l.it.number), { x: M.left + 4, y: yy, size: T.item, font: fonts.bold, color: GRAY_600 });
      l.lines.forEach((t, k) => {
        page.drawText(t, { x: M.left + T.numW, y: yy, size: T.item, font: fonts.regular, color: GRAY_900 });
        if (k === l.lines.length - 1) {
          const tw = fonts.regular.widthOfTextAtSize(t, T.item);
          leader(M.left + T.numW + tw, yy, fonts.regular, T.item, String(l.it.pageNo));
        } else {
          yy -= T.lh;
        }
      });
      addLink(doc, page, [M.left, l.y - l.height + 1, right, l.y - 1], l.it.page);
    }
  }
  footer(page, fonts, pageNumber, total);
}

function drawSectionPage(page, s, si, fonts, color, total) {
  const [W, H] = A4;
  page.drawRectangle({ x: 0, y: H - 10, width: W, height: 10, color });
  const x = M.left;
  let y = H / 2 + 90;
  page.drawText(spaced(`SEÇÃO ${si + 1}`), { x, y, size: 11, font: fonts.bold, color });
  y -= 44;
  for (const line of wrap(s.title, fonts.bold, 30, CONTENT_W, 3)) {
    page.drawText(line, { x, y, size: 30, font: fonts.bold, color: GRAY_900 });
    y -= 36;
  }
  y -= 8;
  page.drawRectangle({ x, y, width: 56, height: 3, color });
  y -= 30;
  const n = s.groups.reduce((a, g) => a + g.items.length, 0);
  page.drawText(winAnsi(`${n} comprovante${n === 1 ? '' : 's'}`), { x, y, size: 12, font: fonts.regular, color: GRAY_600 });
  y -= 30;
  const named = s.groups.filter((g) => g.title);
  for (const g of named.slice(0, 14)) {
    const label = `${g.title}  (${g.items.length})`;
    for (const line of wrap(label, fonts.regular, 10.5, CONTENT_W, 1)) {
      page.drawText(line, { x: x + 12, y, size: 10.5, font: fonts.regular, color: GRAY_600 });
      page.drawCircle({ x: x + 4, y: y + 3.5, size: 1.8, color });
      y -= 16;
    }
  }
  const back = winAnsi('Voltar ao sumário');
  page.drawText(back, { x, y: 30, size: 8.5, font: fonts.regular, color: GRAY_400 });
  footer(page, fonts, s.pageNo, total);
}

function drawErrorPage(page, it, fonts, color) {
  const [W, H] = A4;
  let y = H - 200;
  page.drawRectangle({ x: M.left, y: y - 150, width: W - M.left - M.right, height: 190, color: tint(color, 0.93), borderColor: tint(color, 0.6), borderWidth: 1 });
  y -= 6;
  page.drawText(winAnsi('Comprovante não incorporado'), { x: M.left + 24, y, size: 18, font: fonts.bold, color: GRAY_900 });
  y -= 28;
  for (const line of wrap(it.label, fonts.regular, 10.5, W - M.left - M.right - 48, 3)) {
    page.drawText(line, { x: M.left + 24, y, size: 10.5, font: fonts.regular, color: GRAY_600 });
    y -= 15;
  }
  y -= 10;
  page.drawText(winAnsi(`Arquivo: ${it.fileName || '—'}`), { x: M.left + 24, y, size: 10, font: fonts.bold, color: GRAY_900 });
  y -= 16;
  page.drawText(winAnsi(`Motivo: ${it.src.reason}`), { x: M.left + 24, y, size: 10, font: fonts.regular, color: GRAY_600 });
}
