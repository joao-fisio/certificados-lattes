// Lattes Certificados — janela "Gerar relatório" (content script)
// A montagem do PDF fica em dossie/builder.js, carregado só quando necessário.

(function () {
  'use strict';
  const LC = globalThis.LattesCert;
  if (!LC || LC.MODE !== 'modern') return;
  const { h } = LC;

  const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const longDate = (d = new Date()) => `${d.getDate()} de ${MONTHS[d.getMonth()]} de ${d.getFullYear()}`;
  const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  // ── Rótulo do sumário: ano numa coluna própria e descrição começando pelo título ──
  // As produções do Lattes abrem com a lista de autores ("CONCEIÇÃO, J. P.; …"),
  // que esconde justamente o que identifica cada comprovante.
  const AUTHOR = /^\p{Lu}[\p{Lu}'’ -]*, ?(?:(?:\p{Lu}\.[ -]?)+|\p{Lu}[\p{Lu}'’ -]+(?=[;.]))/u;
  function stripAuthors(s) {
    let rest = s;
    for (let m = AUTHOR.exec(rest); m; m = AUTHOR.exec(rest)) {
      rest = rest.slice(m[0].length);
      const sep = /^\s*;\s*/.exec(rest);
      if (sep) { rest = rest.slice(sep[0].length); continue; }
      rest = rest.replace(/^[\s.]+/, '');
      return rest.length >= 4 ? rest : s;
    }
    return s; // formato não reconhecido: mantém o texto original
  }
  function splitLabel(full) {
    const p = /^(?:\d{2}\/)?(\d{4})(?:\s*-\s*(?:(?:\d{2}\/)?(\d{4})|atual|(em andamento)))?\s+(?=\S)/i.exec(full);
    if (p) {
      const open = !p[2] && /-/.test(p[0]);
      const year = open ? `${p[1]}–atual` : (p[2] && p[2] !== p[1] ? `${p[1]}–${p[2]}` : p[1]);
      return { year, title: full.slice(p[0].length) };
    }
    const y = /(?<!\b[pvn])[.,]\s+((?:19|20)\d{2})(?=[.,]|\s*\()/.exec(full);
    return { year: y ? y[1] : '', title: stripAuthors(full) };
  }
  // Itens seguidos do mesmo grupo (tipo de produção, instituição…)
  function byGroup(entries) {
    const groups = [];
    for (const e of entries) {
      let g = groups[groups.length - 1];
      if (!g || g.title !== e.group) { g = { title: e.group, entries: [] }; groups.push(g); }
      g.entries.push(e);
    }
    return groups;
  }

  // ── Coleta dos itens com comprovante, na ordem do currículo ───────────────
  function collect(cv) {
    const items = LC.findModernItems();
    const sections = [];
    const byPanel = new Map();
    for (const it of items) {
      const rec = LC.store.get(it.key);
      if (!rec) continue;
      let s = byPanel.get(it.panel);
      if (!s) { s = { title: LC.sectionTitle(it.panel), entries: [] }; byPanel.set(it.panel, s); sections.push(s); }
      const label = LC.labelOf(it).replace(/\.? — /, '. '); // "curso — instituição"
      s.entries.push({ rec, group: LC.groupOf(it), label, ...splitLabel(label) });
    }
    // comprovantes cujo item não aparece mais no currículo (editado/removido no Lattes)
    const seen = new Set(items.map((i) => i.key));
    const orphans = LC.store.all().filter((r) => r.cv === cv && !seen.has(r.key));
    if (orphans.length) {
      sections.push({
        title: 'Outros comprovantes', orphan: true,
        entries: orphans.map((rec) => { const label = rec.label || rec.name; return { rec, group: null, label, ...splitLabel(label) }; }),
      });
    }
    return sections;
  }

  // ── Autorização de leitura: uma vez para a pasta inteira, quando possível ──
  async function pendingFor(recs) {
    const out = [];
    for (const r of recs) {
      try { if (await r.handle.queryPermission({ mode: 'read' }) !== 'granted') out.push(r); }
      catch (_) { out.push(r); }
    }
    return out;
  }
  async function coveredByRoot(root, recs) {
    const rest = [];
    for (const r of recs) {
      let rel = null;
      try { rel = await root.resolve(r.handle); } catch (_) { rel = null; }
      if (!rel || !rel.length) rest.push(r);
    }
    return rest;
  }

  // Resolve quando todos os arquivos puderem ser lidos (ou o usuário decidir seguir)
  function ensureAccess(m, recs, onDone) {
    (async () => {
      let pending = await pendingFor(recs);
      if (!pending.length) return onDone();
      const root = await LC.getRoot();
      if (root) {
        let p = await root.queryPermission({ mode: 'read' });
        if (p !== 'granted') {
          try { p = await root.requestPermission({ mode: 'read' }); } catch (_) { /* sem clique recente */ }
        }
        if (p === 'granted') pending = await coveredByRoot(root, pending);
      }
      if (!pending.length) return onDone();
      showAccessStep(m, pending, root, onDone);
    })().catch((err) => { console.error('[Lattes Cert]', err); onDone(); });
  }

  function showAccessStep(m, pending, root, onDone) {
    const count = h('strong');
    const setCount = () => { count.textContent = `${pending.length} arquivo${pending.length === 1 ? '' : 's'}`; };
    setCount();
    m.setTitle('Autorizar a leitura dos comprovantes');
    m.body.replaceChildren(
      h('p', null, 'O navegador precisa da sua autorização para ler ', count, ' nesta sessão.'),
      h('div.lc-choice', null,
        h('strong', { text: 'Recomendado: autorizar a pasta dos certificados' }),
        h('p.lc-muted', { text: `Escolha a pasta onde você guarda os certificados${root ? ` (por exemplo, “${root.name}”)` : ''}. Uma única autorização vale para todos os arquivos dentro dela. Se você marcar “Permitir sempre”, não será preciso repetir nas próximas vezes.` })),
      h('div.lc-choice', null,
        h('strong', { text: 'Ou autorizar arquivo por arquivo' }),
        h('p.lc-muted', { text: 'O navegador mostra um pedido para cada arquivo.' })),
    );
    const folderBtn = h('button.lc-primary', { type: 'button', text: 'Escolher pasta' });
    const oneBtn = h('button.lc-secondary', { type: 'button', text: 'Um por um' });
    const skipBtn = h('button.lc-link', { type: 'button', text: 'Gerar sem esses arquivos' });
    m.foot.replaceChildren(skipBtn, oneBtn, folderBtn);

    folderBtn.addEventListener('click', async () => {
      try {
        const dir = await LC.pickRoot();
        pending = await coveredByRoot(dir, pending);
        if (!pending.length) return onDone();
        setCount();
        LC.showToast(`${pending.length} arquivo(s) estão fora dessa pasta. Autorize-os um por um ou escolha outra pasta.`, { duration: 6000 });
      } catch (err) {
        if (err && err.name !== 'AbortError') LC.showToast('Não foi possível abrir a pasta.', { error: true });
      }
    });
    oneBtn.addEventListener('click', async () => {
      const rest = [];
      let stopped = false;
      for (const r of pending) {
        if (stopped) { rest.push(r); continue; }
        try {
          const p = await r.handle.requestPermission({ mode: 'read' });
          if (p !== 'granted') rest.push(r);
        } catch (_) {
          // o navegador exige um clique novo para continuar pedindo
          stopped = true;
          rest.push(r);
        }
      }
      pending = rest;
      if (!pending.length) return onDone();
      setCount();
      oneBtn.textContent = `Continuar (${pending.length} restante${pending.length === 1 ? '' : 's'})`;
    });
    skipBtn.addEventListener('click', () => onDone());
  }

  const DEFAULT_TITLE = 'Relatório de Comprovação do Currículo Lattes';
  const OLD_TITLE = 'Dossiê de Comprovação do Currículo Lattes'; // padrão da v2.1.0

  // ── Janela principal ──────────────────────────────────────────────────────
  async function openDossier() {
    await LC.whenReady;
    const cv = LC.currentCvId();
    if (!cv) return;
    if (document.querySelector('.lc-overlay')) return;

    const m = LC.modal({ title: 'Relatório de comprovação' });
    m.body.append(h('p.lc-progress-text', { text: 'Abrindo todas as seções do currículo…' }));
    await LC.expandAllSections();
    const sections = collect(cv);
    const total = sections.reduce((a, s) => a + s.entries.length, 0);

    if (!total) {
      m.body.replaceChildren(
        h('p', { text: 'Ainda não há comprovantes anexados neste currículo.' }),
        h('p.lc-muted', { text: 'Use o clipe ao lado de cada atividade para anexar os PDFs e depois volte aqui.' }));
      m.foot.append(h('button.lc-primary', { type: 'button', text: 'Entendi', onclick: () => m.close() }));
      return;
    }

    const { dossie: prefs = {} } = await LC.ext.get('dossie');
    const clean = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
    const nameOnPage = clean(document.querySelector('h1.nome > span') || document.querySelector('h1.nome'));
    const instOnPage = clean(document.querySelector('.id-card .inst-line'));

    // ── Capa: a folha é o próprio formulário ──
    const oneLine = (el) => { el.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); }); return el; };
    const text = (cls, label, value, placeholder, maxlength) =>
      h('textarea.' + cls, { rows: '1', 'aria-label': label, value: value || '', placeholder, maxlength: String(maxlength), spellcheck: 'false' });

    const fName = oneLine(text('lc-sheet__name', 'Nome', nameOnPage, 'Nome completo', 120));
    const fTag = oneLine(text('lc-sheet__tag', 'Linha abaixo do nome', prefs.tagline != null ? prefs.tagline : instOnPage, 'Instituição ou formação', 160));
    const fTitle = oneLine(text('lc-sheet__title', 'Título do documento', (prefs.title && prefs.title !== OLD_TITLE) ? prefs.title : DEFAULT_TITLE, DEFAULT_TITLE, 120));

    const HINTS = { Finalidade: 'Concurso público, edital nº 12/2026', 'Informações': 'Número de inscrição, área' };
    const rowsEl = h('div.lc-sheet__rows');
    function addRow({ label = '', value = '' } = {}) {
      const l = h('input.lc-sheet__label', { type: 'text', 'aria-label': 'Rótulo da linha', value: label, placeholder: 'Rótulo', maxlength: '40', spellcheck: 'false' });
      const v = text('lc-sheet__value', 'Texto da linha', value, HINTS[label] || 'Texto', 600);
      const del = h('button.lc-sheet__del', { type: 'button', 'aria-label': 'Remover linha', title: 'Remover linha', html: LC.ICONS.x });
      const row = h('div.lc-sheet__row', null, l, v, del);
      del.addEventListener('click', () => { row.remove(); addBtn.focus(); });
      rowsEl.append(row);
      return l;
    }
    const addBtn = h('button.lc-text-btn', { type: 'button', text: 'Adicionar linha', onclick: () => addRow().focus() });
    (Array.isArray(prefs.rows) ? prefs.rows : [
      { label: 'Finalidade', value: prefs.subtitle }, // campos da v2.1
      { label: 'Informações', value: prefs.info },
    ]).forEach(addRow);
    const readRows = () => [...rowsEl.children].map((r) => ({
      label: r.querySelector('input').value.trim(), value: r.querySelector('textarea').value.trim(),
    }));

    const fPlace = h('input.lc-sheet__place', { type: 'text', 'aria-label': 'Cidade', value: prefs.place || '', placeholder: 'Cidade', maxlength: '60' });
    const cvLink = `https://lattes.cnpq.br/${cv}`;
    const sheet = h('div.lc-sheet', null,
      fName, fTag, fTitle, rowsEl,
      h('div.lc-sheet__row', null, h('span.lc-sheet__label', { text: 'Currículo Lattes' }), h('span.lc-sheet__fixed', { text: cvLink })),
      h('div.lc-sheet__row', null, h('span.lc-sheet__label', { text: 'Data' }), h('span.lc-sheet__date', null, fPlace, h('span', { text: longDate() }))),
      addBtn);

    // ── Sumário: escolha do que entra ──
    const leaves = [];  // { cb, el, e, hay }
    const parents = []; // { cb, leaves } de seções e grupos
    const parentBox = (label, own) => {
      const cb = h('input', { type: 'checkbox', checked: true, 'aria-label': label });
      // com o filtro ativo, marca ou desmarca só o que está à vista
      cb.addEventListener('change', () => { own.forEach((l) => { if (!l.el.hidden) l.cb.checked = cb.checked; }); refresh(); });
      parents.push({ cb, leaves: own });
      return cb;
    };
    const secs = sections.map((s) => {
      const own = [];
      const groups = byGroup(s.entries).map((g) => {
        const gl = g.entries.map((e) => {
          const cb = h('input', { type: 'checkbox', checked: true, onchange: refresh });
          const el = h('label.lc-pick', { title: `${e.label}\n\nArquivo: ${e.rec.name}` }, cb,
            h('span.lc-pick__year', { text: e.year }), h('span.lc-pick__text', { text: e.title }));
          return { cb, el, e, hay: fold([s.title, g.title, e.label, e.rec.name].join(' ')) };
        });
        leaves.push(...gl); own.push(...gl);
        const head = g.title ? h('label.lc-pickgroup', null, parentBox(g.title, gl), h('span', { text: g.title })) : null;
        return { leaves: gl, el: h('div.lc-group' + (g.entries.some((e) => e.year.length > 4) ? '' : '.lc-group--short'), null, head, gl.map((l) => l.el)) };
      });
      const num = h('span.lc-sec__num');
      const count = h('span.lc-sec__count');
      const el = h('details.lc-sec', null,
        h('summary', null, parentBox(s.title, own), num, h('span.lc-sec__title', { text: s.title }), count),
        h('div.lc-sec__items', null, groups.map((g) => g.el)));
      return { el, num, count, groups, leaves: own };
    });

    const counter = h('span.lc-count', { 'aria-live': 'polite' });
    const allBtn = h('button.lc-text-btn', { type: 'button' });
    allBtn.addEventListener('click', () => {
      const vis = leaves.filter((l) => !l.el.hidden);
      const on = !vis.every((l) => l.cb.checked);
      vis.forEach((l) => { l.cb.checked = on; });
      refresh();
    });
    const filter = h('input.lc-filter', { type: 'search', placeholder: 'Filtrar por título, ano ou arquivo', 'aria-label': 'Filtrar comprovantes' });
    const nothing = h('p.lc-muted.lc-secs__none', { text: 'Nenhum comprovante com esse texto.', hidden: true });
    let openBefore = null;
    filter.addEventListener('input', () => {
      const words = fold(filter.value).split(/\s+/).filter(Boolean);
      if (words.length && !openBefore) openBefore = secs.map((s) => s.el.open);
      leaves.forEach((l) => { l.el.hidden = !words.every((w) => l.hay.includes(w)); });
      secs.forEach((s, i) => {
        s.groups.forEach((g) => { g.el.hidden = g.leaves.every((l) => l.el.hidden); });
        s.el.hidden = s.groups.every((g) => g.el.hidden);
        s.el.open = words.length ? true : (openBefore ? openBefore[i] : s.el.open);
      });
      if (!words.length) openBefore = null;
      nothing.hidden = secs.some((s) => !s.el.hidden);
      refresh();
    });
    function refresh() {
      for (const p of parents) {
        const on = p.leaves.filter((l) => l.cb.checked).length;
        p.cb.checked = on === p.leaves.length;
        p.cb.indeterminate = on > 0 && on < p.leaves.length;
      }
      // a numeração mostrada é a que sairá no PDF
      let n = 0;
      for (const s of secs) {
        const on = s.leaves.filter((l) => l.cb.checked).length;
        s.num.textContent = on ? String(++n) : '';
        s.el.classList.toggle('is-off', !on);
        s.count.textContent = on === s.leaves.length ? String(on) : `${on} de ${s.leaves.length}`;
      }
      const chosen = leaves.filter((l) => l.cb.checked).length;
      counter.textContent = chosen === total ? plural(total, 'comprovante') : `${chosen} de ${plural(total, 'comprovante')}`;
      const vis = leaves.filter((l) => !l.el.hidden);
      allBtn.textContent = vis.length && vis.every((l) => l.cb.checked) ? 'Desmarcar todos' : 'Marcar todos';
      gen.disabled = !chosen;
    }

    // ── Formato ──
    const optSections = h('input', { type: 'checkbox', checked: prefs.sectionPages !== false });
    const optStamp = h('input', { type: 'checkbox', checked: prefs.stamp !== false });

    const gen = h('button.lc-primary', { type: 'button', text: 'Gerar PDF' });
    m.dialog.classList.add('lc-modal--report');
    m.body.replaceChildren(
      h('section.lc-desk', { 'aria-label': 'Capa' },
        h('p.lc-desk__hint', { text: 'Edite a capa direto na folha. O que ficar vazio não é impresso.' }), sheet),
      h('section.lc-index', { 'aria-label': 'Sumário' },
        h('div.lc-index__head', null, h('h3.lc-h3', { text: 'Sumário' }), counter, allBtn),
        filter,
        h('div.lc-secs', null, secs.map((s) => s.el), nothing),
        h('div.lc-format', null,
          h('label.lc-check', null, optSections, h('span', { text: 'Folha de abertura em cada seção' })),
          h('label.lc-check', null, optStamp, h('span', { text: 'Numerar as páginas dos comprovantes' })))));
    m.foot.replaceChildren(h('button.lc-secondary', { type: 'button', text: 'Cancelar', onclick: () => m.close() }), gen);
    refresh();

    gen.addEventListener('click', () => {
      const chosen = leaves.filter((l) => l.cb.checked).map((l) => l.e);
      const one = (el) => el.value.replace(/\s+/g, ' ').trim();
      const rows = readRows();
      const city = fPlace.value.trim();
      const title = one(fTitle) || DEFAULT_TITLE;
      const cover = {
        name: one(fName), tagline: one(fTag), title,
        rows: [
          ...rows.filter((r) => r.value),
          { label: 'Currículo Lattes', value: cvLink, url: cvLink },
          { label: 'Data', value: (city ? city + ', ' : '') + longDate() },
        ],
      };
      const options = { sectionPages: optSections.checked, stamp: optStamp.checked };
      LC.ext.set({ dossie: { title, tagline: cover.tagline, rows: rows.filter((r) => r.label || r.value), place: city, ...options } }).catch(() => {});
      m.dialog.classList.remove('lc-modal--report');
      ensureAccess(m, chosen.map((e) => e.rec), () => build(m, sections, chosen, cover, options));
    });
  }

  async function build(m, sections, chosen, cover, options) {
    m.setBusy(true);
    m.setTitle('Gerando o relatório…');
    const status = h('p.lc-progress-text', { text: 'Preparando…' });
    const bar = h('div.lc-progress', null, h('div.lc-progress__bar'));
    m.body.replaceChildren(status, bar, h('p.lc-muted', { text: 'Os arquivos são lidos do seu computador e o PDF é montado aqui mesmo, no navegador.' }));
    m.foot.replaceChildren();

    // Monta a estrutura numerada (Seção > Grupo > Itens) só com os itens escolhidos
    const chosenSet = new Set(chosen);
    const outSections = [];
    for (const s of sections) {
      const entries = s.entries.filter((e) => chosenSet.has(e));
      if (!entries.length) continue;
      const si = outSections.length + 1;
      let k = 0;
      const groups = byGroup(entries).map((g) => ({
        title: g.title,
        items: g.entries.map((e) => ({
          number: `${si}.${++k}`,
          year: e.year,
          label: e.title,
          fileName: e.rec.name,
          getBytes: async () => {
            try {
              const f = await LC.readFile(e.rec, { interactive: false });
              return new Uint8Array(await f.arrayBuffer());
            } catch (err) {
              const er = new Error(err && err.message);
              er.userMessage = err && err.name === 'NotFoundError'
                ? 'o arquivo não está mais no lugar de antes (movido, renomeado ou apagado)'
                : 'sem permissão de leitura';
              throw er;
            }
          },
        })),
      }));
      outSections.push({ title: s.title, groups });
    }

    let url = null;
    try {
      const { buildDossier } = await import(chrome.runtime.getURL('dossie/builder.js'));
      const { bytes, report } = await buildDossier({
        cover, options, sections: outSections,
        onProgress: (t, f) => { status.textContent = t; bar.firstChild.style.width = Math.round(f * 100) + '%'; },
      });
      const blob = new Blob([bytes], { type: 'application/pdf' });
      url = URL.createObjectURL(blob);
      const safe = (cover.name || 'Lattes').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w]+/g, '_').replace(/^_|_$/g, '');
      const d = new Date();
      const fname = `Relatorio_Lattes_${safe}_${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.pdf`;
      const download = () => { const a = h('a', { href: url, download: fname }); document.body.append(a); a.click(); a.remove(); };
      download();

      m.setBusy(false);
      m.setTitle('Relatório pronto');
      const mb = (bytes.length / 1048576).toFixed(1).replace('.', ',');
      const notes = [];
      if (report.rasterized.length) notes.push(h('div.lc-review.lc-review--info', null, h('p', { text: `${plural(report.rasterized.length, 'arquivo protegido entrou', 'arquivos protegidos entraram')} como imagem de alta resolução:` }),
        h('ul.lc-review__list', null, report.rasterized.map((r) => h('li', { text: `${r.number}  ${r.fileName}` })))));
      if (report.failed.length) notes.push(h('div.lc-review.lc-review--error', null, h('p', { text: `${plural(report.failed.length, 'comprovante não pôde', 'comprovantes não puderam')} ser incluído${report.failed.length === 1 ? '' : 's'}. No lugar há uma página de aviso:` }),
        h('ul.lc-review__list', null, report.failed.map((r) => h('li', { text: `${r.number}  ${r.fileName}: ${r.reason}` })))));
      m.body.replaceChildren(
        h('p', { text: `O download de “${fname}” começou.` }),
        h('p.lc-muted', { text: `${plural(report.items, 'comprovante')}, ${report.pages} páginas, ${mb} MB` }),
        ...notes);
      m.foot.replaceChildren(
        h('button.lc-secondary', { type: 'button', text: 'Baixar novamente', onclick: download }),
        h('button.lc-secondary', { type: 'button', text: 'Abrir PDF', onclick: () => window.open(url, '_blank') }),
        h('button.lc-primary', { type: 'button', text: 'Concluir', onclick: () => m.close() }));
      const close = m.close;
      m.close = () => { close(); setTimeout(() => URL.revokeObjectURL(url), 60_000); };
    } catch (err) {
      console.error('[Lattes Cert] Relatório:', err);
      m.setBusy(false);
      m.setTitle('Não foi possível gerar o relatório');
      const msg = /memory|allocation|Array buffer/i.test(String(err && err.message))
        ? 'O relatório ficou grande demais para a memória do navegador. Tente gerar com menos comprovantes (ou separe em mais de um arquivo).'
        : 'Ocorreu um erro inesperado ao montar o PDF. Tente novamente; se persistir, desmarque o último comprovante anexado e gere de novo.';
      m.body.replaceChildren(h('p.lc-error', { text: msg }), h('p.lc-muted', { text: String(err && err.message || err) }));
      m.foot.replaceChildren(h('button.lc-primary', { type: 'button', text: 'Fechar', onclick: () => m.close() }));
      if (url) URL.revokeObjectURL(url);
    }
  }

  LC.openDossier = openDossier;
})();
