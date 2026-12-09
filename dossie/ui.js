// Lattes Certificados — janela "Gerar relatório" (content script)
// A montagem do PDF fica em dossie/builder.js, carregado só quando necessário.

(function () {
  'use strict';
  const LC = globalThis.LattesCert;
  if (!LC || LC.MODE !== 'modern') return;
  const { h } = LC;

  const COLORS = [
    ['#1351b4', 'Azul'], ['#0c6b3f', 'Verde'], ['#8a1c2b', 'Vinho'], ['#3a3a4a', 'Grafite'], ['#5b2a86', 'Roxo'],
  ];
  const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const longDate = (d = new Date()) => `${d.getDate()} de ${MONTHS[d.getMonth()]} de ${d.getFullYear()}`;
  const trim = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };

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
      s.entries.push({ rec, group: LC.groupOf(it), label: LC.labelOf(it) });
    }
    // comprovantes cujo item não aparece mais no currículo (editado/removido no Lattes)
    const seen = new Set(items.map((i) => i.key));
    const orphans = LC.store.all().filter((r) => r.cv === cv && !seen.has(r.key));
    if (orphans.length) {
      sections.push({
        title: 'Outros comprovantes', orphan: true,
        entries: orphans.map((rec) => ({ rec, group: null, label: rec.label || rec.name })),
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
        h('p.lc-muted', { text: `Escolha a pasta onde você guarda os certificados${root ? ` (ex.: “${root.name}”)` : ''}. Uma única autorização vale para todos os arquivos dentro dela — e, se você marcar “Permitir sempre”, nem será preciso repetir nas próximas vezes.` })),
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

    const m = LC.modal({ title: 'Gerar relatório de comprovação', subtitle: 'Um PDF único com capa, sumário clicável e os comprovantes anexados', wide: true });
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
    const nameOnPage = (document.querySelector('h1.nome') || {}).textContent || '';
    const field = (label, input, hint) => h('label.lc-field', null, h('span.lc-field__label', { text: label }), input, hint ? h('span.lc-field__hint', { text: hint }) : null);

    const fTitle = h('input.lc-input', { type: 'text', value: (prefs.title && prefs.title !== OLD_TITLE) ? prefs.title : DEFAULT_TITLE, maxlength: '120' });
    const fSub = h('input.lc-input', { type: 'text', value: prefs.subtitle || '', placeholder: 'Ex.: Concurso Público — Edital nº 12/2026 — Professor Adjunto', maxlength: '200' });
    const fName = h('input.lc-input', { type: 'text', value: nameOnPage.replace(/\s+/g, ' ').trim(), maxlength: '120' });
    const fInfo = h('textarea.lc-input', { rows: '3', placeholder: 'Opcional — ex.: Inscrição nº 0123 · Área: Fisioterapia', maxlength: '600' });
    fInfo.value = prefs.info || '';
    const fPlace = h('input.lc-input', { type: 'text', value: prefs.place || '', placeholder: 'Ex.: Florianópolis', maxlength: '60' });
    let color = prefs.color || COLORS[0][0];
    const swatches = h('div.lc-swatches', { role: 'radiogroup', 'aria-label': 'Cor de destaque' }, COLORS.map(([c, n]) => {
      const b = h('button.lc-swatch', { type: 'button', role: 'radio', title: n, 'aria-label': n, 'aria-checked': String(c === color), style: `--c:${c}` });
      b.addEventListener('click', () => { color = c; swatches.querySelectorAll('.lc-swatch').forEach((x) => x.setAttribute('aria-checked', String(x === b))); });
      return b;
    }));
    const optSections = h('input', { type: 'checkbox', checked: prefs.sectionPages !== false });
    const optStamp = h('input', { type: 'checkbox', checked: prefs.stamp !== false });

    // Seleção de seções e itens
    const counter = h('span.lc-muted');
    const checks = [];
    const sectionEls = sections.map((s) => {
      const all = h('input', { type: 'checkbox', checked: true });
      const boxes = s.entries.map((e) => {
        const cb = h('input', { type: 'checkbox', checked: true });
        checks.push({ cb, e, s });
        cb.addEventListener('change', sync);
        return h('label.lc-pick', null, cb,
          h('span.lc-pick__text', null, h('span', { text: trim(e.label, 160) }), h('span.lc-pick__file', { text: e.rec.name })));
      });
      function sync() {
        const on = boxes.filter((b) => b.querySelector('input').checked).length;
        all.checked = on === boxes.length;
        all.indeterminate = on > 0 && on < boxes.length;
        updateCount();
      }
      all.addEventListener('change', () => { boxes.forEach((b) => { b.querySelector('input').checked = all.checked; }); all.indeterminate = false; updateCount(); });
      return h('details.lc-sec', null,
        h('summary', null, all, h('span.lc-sec__title', { text: s.title }), h('span.lc-sec__count', { text: String(s.entries.length) })),
        h('div.lc-sec__items', null, boxes));
    });
    function updateCount() {
      const n = checks.filter((c) => c.cb.checked).length;
      counter.textContent = `${n} de ${total} comprovante${total === 1 ? '' : 's'} selecionado${n === 1 ? '' : 's'}`;
      gen.disabled = !n;
    }

    const gen = h('button.lc-primary', { type: 'button', text: 'Gerar PDF' });
    m.body.replaceChildren(
      h('div.lc-grid', null,
        h('section.lc-col', null,
          h('h3.lc-h3', { text: 'Capa' }),
          field('Título', fTitle),
          field('Finalidade / concurso', fSub, 'Aparece logo abaixo do título.'),
          field('Nome', fName),
          field('Informações adicionais', fInfo),
          field('Cidade (para a data)', fPlace),
          h('div.lc-field', null, h('span.lc-field__label', { text: 'Cor de destaque' }), swatches)),
        h('section.lc-col', null,
          h('h3.lc-h3', { text: 'Conteúdo' }), counter,
          h('div.lc-secs', null, sectionEls),
          h('label.lc-check', null, optSections, h('span', { text: 'Página de abertura para cada seção' })),
          h('label.lc-check', null, optStamp, h('span', { text: 'Identificar cada página dos comprovantes (nº do documento e da página, com link para o sumário)' })))),
    );
    m.foot.replaceChildren(h('button.lc-secondary', { type: 'button', text: 'Cancelar', onclick: () => m.close() }), gen);
    updateCount();

    gen.addEventListener('click', () => {
      const chosen = checks.filter((c) => c.cb.checked);
      const cover = {
        title: fTitle.value.trim() || DEFAULT_TITLE,
        subtitle: fSub.value.trim(),
        name: fName.value.trim(),
        info: fInfo.value.trim(),
        dateText: (fPlace.value.trim() ? fPlace.value.trim() + ', ' : '') + longDate(),
        color,
        lattesId: cv,
        cvUrl: `https://lattes.cnpq.br/${cv}`,
      };
      const options = { sectionPages: optSections.checked, stamp: optStamp.checked };
      LC.ext.set({ dossie: { title: cover.title, subtitle: cover.subtitle, info: cover.info, place: fPlace.value.trim(), color, ...options } }).catch(() => {});
      ensureAccess(m, chosen.map((c) => c.e.rec), () => build(m, sections, chosen, cover, options));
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
    const chosenSet = new Set(chosen.map((c) => c.e));
    const outSections = [];
    for (const s of sections) {
      const entries = s.entries.filter((e) => chosenSet.has(e));
      if (!entries.length) continue;
      const si = outSections.length + 1;
      const groups = [];
      let k = 0;
      for (const e of entries) {
        let g = groups[groups.length - 1];
        if (!g || g.title !== e.group) { g = { title: e.group, items: [] }; groups.push(g); }
        k++;
        g.items.push({
          number: `${si}.${k}`,
          label: e.label,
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
        });
      }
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
      m.setTitle('Relatório pronto!');
      const mb = (bytes.length / 1048576).toFixed(1).replace('.', ',');
      const notes = [];
      if (report.rasterized.length) notes.push(h('div.lc-review.lc-review--info', null, h('p', { text: `${report.rasterized.length} comprovante(s) protegidos contra cópia foram incluídos como imagem de alta resolução:` }),
        h('ul.lc-review__list', null, report.rasterized.map((r) => h('li', { text: `${r.number} — ${r.fileName}` })))));
      if (report.failed.length) notes.push(h('div.lc-review.lc-review--error', null, h('p', { text: `${report.failed.length} comprovante(s) não puderam ser incluídos (há uma página de aviso no lugar):` }),
        h('ul.lc-review__list', null, report.failed.map((r) => h('li', { text: `${r.number} — ${r.fileName}: ${r.reason}` })))));
      m.body.replaceChildren(
        h('p', { text: `O download de “${fname}” começou.` }),
        h('p.lc-muted', { text: `${report.items} comprovante(s) · ${report.pages} páginas · ${mb} MB` }),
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
