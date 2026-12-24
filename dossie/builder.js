// Lattes Certificados — montagem do relatório em PDF
//
// Módulo ES carregado sob demanda (só quando o usuário gera um relatório).
// Entrada: dados da capa + seções/grupos/itens com os bytes de cada comprovante.
// Saída: PDF único com capa, sumário clicável, marcadores (painel lateral),
// páginas de abertura por seção e comprovantes identificados.

import {
  PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFString, PDFHexString,
  EncryptedPDFError,
} from '../lib/pdf-lib.esm.min.js';

const A4 = [595.28, 841.89];
const M = { left: 56, right: 56, top: 70, bottom: 62 };
const RIGHT = A4[0] - M.right;
const CONTENT_W = RIGHT - M.left;

// Só preto, branco e cinzas: o documento precisa ficar igual impresso
const gray = (v) => rgb(v, v, v);
const INK = gray(0);
const MUTED = gray(0.42);
const LINE = gray(0.78);
const WHITE = gray(1);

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

function stampPage(doc, page, fonts, text, tocPage) {
  const f = visualFrame(page);
  const size = Math.max(6.5, Math.min(8, f.vw / 75));
  const tw = fonts.regular.widthOfTextAtSize(text, size);
  const padX = 5, h = size + 6;
  const w = tw + padX * 2;
  const margin = Math.max(6, Math.min(14, f.vw * 0.018));
  const u = f.vw - w - margin;
  const v = f.vh - h - margin;
  const o = f.map(u, v);
  page.drawRectangle({
    x: o.x, y: o.y, width: w, height: h, rotate: f.angle,
    color: WHITE, opacity: 0.94, borderColor: LINE, borderWidth: 0.5,
  });
  const t = f.map(u + padX, v + (h - size) / 2 + size * 0.22);
  page.drawText(text, { x: t.x, y: t.y, size, font: fonts.regular, color: INK, rotate: f.angle });
  // retângulo clicável (alinhado aos eixos do PDF)
  const c = [f.map(u, v), f.map(u + w, v), f.map(u, v + h), f.map(u + w, v + h)];
  const xs = c.map((p) => p.x), ys = c.map((p) => p.y);
  addLink(doc, page, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], tocPage);
}

function footer(page, fonts, n, total) {
  const s = winAnsi(`Página ${n} de ${total}`);
  const size = 8;
  page.drawText(s, { x: RIGHT - fonts.regular.widthOfTextAtSize(s, size), y: 30, size, font: fonts.regular, color: MUTED });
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
 *  cover: { name, tagline, title, rows: [{ label, value, url? }] }
 *  options: { sectionPages: boolean, stamp: boolean }
 *  sections: [{ title, groups: [{ title, items: [{ number, year, label, fileName, getBytes: async () => Uint8Array }] }] }]
 *  onProgress: (text, fraction) => void
 */
export async function buildDossier(input) {
  const { cover = {}, options = {}, sections = [], onProgress = () => {} } = input;
  const out = await PDFDocument.create();
  const fonts = {
    regular: await out.embedFont(StandardFonts.Helvetica),
    bold: await out.embedFont(StandardFonts.HelveticaBold),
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
  // Colunas: número da seção | número do documento | ano | descrição | página
  const TOC = {
    section: 10.5, group: 9, item: 9, lh: 11.8,
    sub: M.left + 20, year: M.left + 50, text: M.left + 105, pageW: 28,
  };
  const textW = RIGHT - TOC.pageW - TOC.text;
  const tocLines = []; // { type, height, ... }
  sections.forEach((s, si) => {
    tocLines.push({ type: 'section', s, si, height: 34, title: wrap(s.title, fonts.bold, TOC.section, RIGHT - TOC.pageW - TOC.sub, 1)[0] || '' });
    s.groups.forEach((g, gi) => {
      if (g.title) tocLines.push({ type: 'group', g, s, si, height: gi ? 23 : 17, title: wrap(g.title, fonts.bold, TOC.group, RIGHT - TOC.pageW - TOC.sub, 1)[0] });
      g.items.forEach((it) => {
        const lines = wrap(it.label, fonts.regular, TOC.item, textW, 2);
        tocLines.push({ type: 'item', it, s, si, lines, height: lines.length * TOC.lh + 4.5 });
      });
    });
  });
  const tocPages = [[]];
  let y = A4[1] - M.top - 32; // abaixo do título "Sumário"
  for (let i = 0; i < tocLines.length; i++) {
    const line = tocLines[i];
    // um título de seção ou grupo nunca fica sozinho no pé da página
    let need = line.height;
    for (let j = i; tocLines[j].type !== 'item' && tocLines[j + 1]; j++) need += tocLines[j + 1].height;
    if (y - need < M.bottom) {
      tocPages.push([]);
      y = A4[1] - M.top + 12;
      if (line.type !== 'section') {
        const cont = { type: 'cont', s: line.s, si: line.si, height: 26, y };
        tocPages[tocPages.length - 1].push(cont);
        y -= cont.height;
      }
    }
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
    }
    for (const g of s.groups) {
      for (const it of g.items) {
        onProgress(`Montando ${it.number} — ${done + 1} de ${allItems.length}…`, 0.62 + (done / allItems.length) * 0.33);
        const stampText = winAnsi(`Doc. ${it.number}, p. ${it.pageNo}`);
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
          drawErrorPage(p, it, fonts);
          pages.push(p);
        }
        it.page = pages[0];
        if (!s.page) s.page = pages[0];
        if (!g.page) g.page = pages[0];
        pages.forEach((p, k) => {
          if (options.stamp !== false) stampPage(out, p, fonts, stampText.replace(/p\. \d+$/, `p. ${it.pageNo + k}`), tocPageObjs[0]);
        });
        done++;
      }
    }
  }

  // 5) Capa e sumário com links
  onProgress('Criando links e marcadores…', 0.96);
  drawCover(out, coverPage, cover, fonts);
  tocPages.forEach((lines, i) => drawTocPage(out, tocPageObjs[i], lines, i, fonts, TOC, total));
  if (options.sectionPages) sections.forEach((s, si) => drawSectionPage(out, s, si, fonts, total, tocPageObjs[0]));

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

  out.setTitle(cover.title || 'Relatório de comprovação do Currículo Lattes', { showInWindowTitleBar: true });
  if (cover.name) out.setAuthor(cover.name);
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

function shortLabel(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > 110 ? t.slice(0, 107).trimEnd() + '…' : t;
}

// ── Páginas geradas ─────────────────────────────────────────────────────────
// Título com um fio embaixo; devolve a altura em que o conteúdo continua
function heading(page, text, y, size, font, maxLines = 3) {
  const lines = wrap(text, font, size, CONTENT_W, maxLines);
  lines.forEach((line, i) => page.drawText(line, { x: M.left, y: y - i * size * 1.2, size, font, color: INK }));
  const ruleY = y - (lines.length - 1) * size * 1.2 - 10;
  page.drawLine({ start: { x: M.left, y: ruleY }, end: { x: RIGHT, y: ruleY }, thickness: 1, color: INK });
  return ruleY - 30;
}

// Tabela de rótulo e valor, a mesma na capa e nos avisos
function table(doc, page, rows, y, fonts) {
  const size = 9.6, lh = 14;
  const labelW = 108, x = M.left + 120;
  for (const r of rows) {
    const paras = String(r.value ?? '').split(/\r?\n/).filter((p) => p.trim());
    if (!paras.length) continue;
    const label = wrap(r.label || '', fonts.bold, size, labelW, 3);
    const lines = paras.flatMap((p) => wrap(p, fonts.regular, size, RIGHT - x));
    label.forEach((t, i) => page.drawText(t, { x: M.left, y: y - i * lh, size, font: fonts.bold, color: INK }));
    let yy = y;
    for (const t of lines) {
      if (yy < M.bottom) break;
      page.drawText(t, { x, y: yy, size, font: fonts.regular, color: INK });
      if (r.url) {
        const w = fonts.regular.widthOfTextAtSize(t, size);
        page.drawLine({ start: { x, y: yy - 2 }, end: { x: x + w, y: yy - 2 }, thickness: 0.5, color: MUTED });
        addLink(doc, page, [x - 2, yy - 4, x + w + 2, yy + size], r.url);
      }
      yy -= lh;
    }
    y -= Math.max(label.length, lines.length) * lh + 9.5;
    if (y < M.bottom) break;
  }
}

function drawCover(doc, page, c, fonts) {
  let y = A4[1] - 113;
  const name = wrap(c.name || c.title || '', fonts.bold, 30, CONTENT_W, 3);
  name.forEach((t, i) => page.drawText(t, { x: M.left, y: y - i * 35, size: 30, font: fonts.bold, color: INK }));
  y -= (name.length - 1) * 35 + 20;
  if (c.tagline) {
    for (const t of wrap(c.tagline, fonts.regular, 13, CONTENT_W, 3)) {
      page.drawText(t, { x: M.left, y, size: 13, font: fonts.regular, color: INK });
      y -= 17;
    }
  }
  y -= 27;
  if (c.name && c.title) y = heading(page, c.title, y, 15, fonts.bold);
  table(doc, page, c.rows || [], y, fonts);
}

function drawTocPage(doc, page, lines, index, fonts, T, total) {
  const right = (text, y, font, size, color) =>
    page.drawText(text, { x: RIGHT - font.widthOfTextAtSize(text, size), y, size, font, color });

  if (index === 0) {
    page.drawText(winAnsi('Sumário'), { x: M.left, y: A4[1] - M.top - 14, size: 20, font: fonts.bold, color: INK });
    right(winAnsi('Página'), A4[1] - M.top - 14, fonts.regular, 8, MUTED);
  }
  lines.forEach((l, i) => {
    if (l.type === 'section') {
      const y = l.y - 24;
      // o fio separa as seções; no topo da folha ele não teria o que separar
      if (i || index === 0) page.drawLine({ start: { x: M.left, y: l.y - 8 }, end: { x: RIGHT, y: l.y - 8 }, thickness: i ? 0.5 : 1, color: i ? LINE : INK });
      page.drawText(String(l.si + 1), { x: M.left, y, size: T.section, font: fonts.bold, color: INK });
      page.drawText(l.title, { x: T.sub, y, size: T.section, font: fonts.bold, color: INK });
      right(String(l.s.pageNo), y, fonts.bold, T.section, INK);
      addLink(doc, page, [M.left, y - 5, RIGHT, y + 12], l.s.page);
    } else if (l.type === 'cont') {
      const t = wrap(`${l.s.title} (continuação)`, fonts.regular, T.group, RIGHT - T.sub, 1)[0];
      page.drawText(String(l.si + 1), { x: M.left, y: l.y - 10, size: T.group, font: fonts.regular, color: MUTED });
      page.drawText(t, { x: T.sub, y: l.y - 10, size: T.group, font: fonts.regular, color: MUTED });
    } else if (l.type === 'group') {
      const y = l.y - l.height + 5.5;
      page.drawText(l.title, { x: T.sub, y, size: T.group, font: fonts.bold, color: INK });
      addLink(doc, page, [T.sub, y - 4, RIGHT, y + 10], l.g.page);
    } else {
      const y = l.y - 10;
      page.drawText(winAnsi(l.it.number), { x: T.sub, y, size: T.item, font: fonts.regular, color: MUTED });
      if (l.it.year) page.drawText(winAnsi(l.it.year), { x: T.year, y, size: T.item, font: fonts.regular, color: MUTED });
      l.lines.forEach((t, n) => page.drawText(t, { x: T.text, y: y - n * T.lh, size: T.item, font: fonts.regular, color: INK }));
      right(String(l.it.pageNo), y, fonts.regular, T.item, INK);
      addLink(doc, page, [T.sub, l.y - l.height + 1.5, RIGHT, l.y - 0.5], l.it.page);
    }
  });
  footer(page, fonts, index + 2, total);
}

// Abertura de seção: o título e, quando houver, os grupos com a página de cada um
function drawSectionPage(doc, s, si, fonts, total, tocPage) {
  const page = s.page;
  const size = 10;
  let y = heading(page, `${si + 1}. ${s.title}`, A4[1] - 113, 22, fonts.bold);
  for (const g of s.groups.filter((x) => x.title)) {
    if (y < M.bottom + 20) break;
    const t = wrap(g.title, fonts.regular, size, CONTENT_W - 50, 1)[0];
    const n = String(g.pageNo);
    page.drawText(t, { x: M.left, y, size, font: fonts.regular, color: INK });
    page.drawText(n, { x: RIGHT - fonts.regular.widthOfTextAtSize(n, size), y, size, font: fonts.regular, color: INK });
    addLink(doc, page, [M.left, y - 5, RIGHT, y + 13], g.page);
    y -= 20;
  }
  const back = winAnsi('Voltar ao sumário');
  const bs = 8, bw = fonts.regular.widthOfTextAtSize(back, bs);
  page.drawText(back, { x: M.left, y: 30, size: bs, font: fonts.regular, color: MUTED });
  page.drawLine({ start: { x: M.left, y: 28 }, end: { x: M.left + bw, y: 28 }, thickness: 0.5, color: LINE });
  addLink(doc, page, [M.left - 2, 24, M.left + bw + 2, 42], tocPage);
  footer(page, fonts, s.pageNo, total);
}

function drawErrorPage(page, it, fonts) {
  const y = heading(page, 'Comprovante não incluído', A4[1] - 113, 15, fonts.bold);
  table(null, page, [
    { label: 'Documento', value: `${it.number}  ${it.label}` },
    { label: 'Arquivo', value: it.fileName || 'Sem nome' },
    { label: 'Motivo', value: it.src.reason },
  ], y, fonts);
}
