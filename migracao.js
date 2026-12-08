// Lattes Certificados — migração dos anexos da versão 1 (Lattes antigo → Lattes novo)
//
// Por que precisa de dois passos: o navegador prende cada autorização de arquivo ao
// endereço do site. Os anexos da v1 vivem em buscatextual.cnpq.br; o currículo novo
// está em busca-cv-lattes.cnpq.br. Então:
//   1) No endereço antigo, a extensão lê a lista de anexos e calcula o caminho de cada
//      arquivo dentro da pasta de certificados escolhida pelo usuário.
//   2) No currículo novo, o usuário escolhe a mesma pasta; a extensão reencontra cada
//      arquivo e descobre a qual item do Lattes novo ele pertence.
// Nada é apagado da versão antiga.

(function () {
  'use strict';
  const LC = globalThis.LattesCert;
  if (!LC) return;
  const { h } = LC;

  // ══════════════════════════════════════════════════════════════════════════
  // Correspondência: chave antiga (150 primeiros caracteres do item, layout antigo)
  // → item do currículo novo
  // ══════════════════════════════════════════════════════════════════════════

  const OLD_LABELS = new Set(['vinculo', 'enquadramento', 'funcional']); // rótulos que só existiam no layout antigo
  const toks = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);

  function prepOld(key) {
    let t = toks(key);
    const partial = key.length >= 150 && t.length > 1; // última palavra cortada no meio
    t = t.filter((x, i) => i === t.length - 1 || !OLD_LABELS.has(x));
    if (OLD_LABELS.has(t[t.length - 1])) t.pop();
    return { t, partial };
  }

  // Itens novos: ignora datas/períodos no início ("2026 - 2026", "09/2023 - Atual").
  // O tipo da produção ("Apresentação de Trabalho", "Protocolo"…) fazia parte do texto
  // no layout antigo; no novo ele virou o subtítulo do grupo — então entra no fim.
  function prepItem(text, group) {
    const t = toks(text);
    let i = 0;
    while (i < t.length && (/^\d+$/.test(t[i]) || t[i] === 'atual' || (t[i] === 'em' && t[i + 1] === 'andamento') || t[i] === 'andamento')) i++;
    return t.slice(i, i + 220).concat(group ? toks(group) : []);
  }

  // Afinidade entre as pastas do arquivo e o grupo do item (desempate entre arquivos diferentes)
  function affinity(entry, item) {
    const g = toks(LC.groupOf(item) || '').filter((x) => x.length >= 4);
    const p = toks((entry.rel || []).slice(0, -1).join(' ')).filter((x) => x.length >= 4);
    if (!g.length || !p.length) return 0;
    return g.filter((x) => p.some((y) => y.slice(0, 5) === x.slice(0, 5))).length;
  }

  // Semelhança de prefixo: max_p 2·LCS(antigo, item[:p]) / (|antigo| + p)
  function prefixDice(old, b) {
    const a = old.t, n = a.length;
    if (!n) return 0;
    const m = Math.min(b.length, n + 40);
    let prev = new Uint16Array(m + 1), cur = new Uint16Array(m + 1);
    for (let i = 1; i <= n; i++) {
      const last = old.partial && i === n;
      cur[0] = 0;
      for (let j = 1; j <= m; j++) {
        const eq = a[i - 1] === b[j - 1] || (last && b[j - 1].startsWith(a[i - 1]));
        cur[j] = eq ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      }
      [prev, cur] = [cur, prev];
    }
    let best = 0;
    for (let p = 1; p <= m; p++) { const d = (2 * prev[p]) / (n + p); if (d > best) best = d; }
    return best;
  }

  const wordSet = (t) => new Set(t.filter((x) => !/^\d+$/.test(x)));
  const dice = (A, B) => { let i = 0; for (const x of A) if (B.has(x)) i++; return (2 * i) / ((A.size + B.size) || 1); };

  // Retorna, para cada chave antiga: { cls: 'ok'|'colisao'|'revisar', targets, cands, score }
  function matchAll(oldKeys, items) {
    const itemToks = items.map((it) => prepItem(LC.rawText(it.host), LC.groupOf(it)));
    return oldKeys.map((key) => {
      const old = prepOld(key);
      const sc = itemToks.map((t, i) => [prefixDice(old, t), i]).sort((x, y) => y[0] - x[0]);
      const b = sc[0] ? sc[0][0] : 0;
      const s = sc[1] ? sc[1][0] : 0;
      const tied = sc.filter((x) => Math.abs(x[0] - b) < 1e-9);
      const top = sc.slice(0, 4).filter((x) => x[0] >= 0.35);
      const cands = top.map((x) => x[1]);
      const candScore = Object.fromEntries(top.map((x) => [x[1], x[0]]));
      if (b >= 0.8 && tied.length > 1) {
        // Na v1 a chave era só o começo do texto: itens com o mesmo começo
        // (ex.: o mesmo trabalho como resumo e como apresentação) compartilhavam o anexo.
        const W = tied.map((x) => wordSet(itemToks[x[1]].slice(0, old.t.length + 5)));
        if (W.every((w) => dice(w, W[0]) >= 0.9)) return { cls: 'colisao', targets: tied.map((x) => x[1]), cands, candScore, score: b };
        return { cls: 'revisar', targets: [], cands, candScore, score: b };
      }
      if ((b >= 0.8 && b - s >= 0.04) || (b >= 0.6 && b - s >= 0.25)) return { cls: 'ok', targets: [sc[0][1]], cands, candScore, score: b };
      return { cls: 'revisar', targets: [], cands, candScore, score: b };
    });
  }
  LC.matchAll = matchAll; // exposto para testes

  // ══════════════════════════════════════════════════════════════════════════
  // Passo 1 — no endereço antigo: exportar a lista de anexos
  // ══════════════════════════════════════════════════════════════════════════

  async function exportV1(bannerApi) {
    const recs = LC.store.all();
    let dir;
    try {
      dir = await window.showDirectoryPicker({ id: 'lattes-certificados-raiz', mode: 'read' });
    } catch (err) {
      if (err && err.name !== 'AbortError') LC.showToast('Não foi possível abrir a pasta.', { error: true });
      return;
    }
    const items = [];
    let inside = 0;
    for (const r of recs) {
      let rel = null;
      try { rel = await dir.resolve(r.handle); } catch (_) { rel = null; }
      if (rel && rel.length) inside++;
      items.push({ oldKey: r.key, name: r.name, rel: rel && rel.length ? rel : null });
    }
    const prev = (await LC.ext.get('v1export')).v1export;
    const merged = new Map((prev && prev.items || []).map((it) => [it.oldKey, it]));
    for (const it of items) {
      const p = merged.get(it.oldKey);
      if (!p || (!p.rel && it.rel)) merged.set(it.oldKey, it);
    }
    const sources = { ...(prev && prev.sources), [location.origin]: recs.length };
    await LC.ext.set({
      v1export: {
        version: 1, createdAt: Date.now(), rootName: dir.name, sources,
        count: merged.size, items: [...merged.values()],
      },
    });
    if (!inside) {
      LC.showToast(`Nenhum dos ${recs.length} arquivos está dentro de “${dir.name}”. Se possível, escolha a pasta que contém todos os certificados.`, { error: true, duration: 8000 });
    }
    if (bannerApi) bannerApi.close();
    LC.banner({
      id: 'mig-export-ok',
      title: 'Pronto! Falta só um passo',
      text: `${inside} de ${recs.length} comprovantes foram localizados em “${dir.name}”. Agora abra o seu currículo no novo Lattes (busca-cv-lattes.cnpq.br) e clique em “Restaurar”.`,
      actions: [{ label: 'Entendi', primary: true, run: (close) => close() }],
    });
  }

  async function initLegacy() {
    await LC.whenReady;
    const recs = LC.store.all();
    if (!recs.length) return;
    const { v1export } = await LC.ext.get('v1export');
    const already = v1export && v1export.sources && v1export.sources[location.origin] === recs.length;
    if (already) return;
    try { if (sessionStorage.getItem('lc-mig-later')) return; } catch (_) {}
    LC.banner({
      id: 'mig-export',
      title: 'O Lattes mudou de endereço',
      text: `Você tem ${recs.length} comprovante${recs.length === 1 ? '' : 's'} vinculado${recs.length === 1 ? '' : 's'} na versão antiga. Para levá-los ao novo currículo, indique a pasta onde guarda seus certificados (ex.: “Certificados”).`,
      actions: [
        { label: 'Escolher pasta', primary: true, run: (close) => exportV1({ close }) },
        { label: 'Depois', run: (close) => { try { sessionStorage.setItem('lc-mig-later', '1'); } catch (_) {} close(); } },
      ],
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Passo 2 — no currículo novo: restaurar
  // ══════════════════════════════════════════════════════════════════════════

  // Índice de arquivos da pasta (só montado se algum caminho não bater).
  // Pastas que o navegador não consegue listar — caminhos com mais de 260
  // caracteres no Windows, pastas "_files" de páginas web salvas, arquivos de
  // sistema, permissões — são puladas, sem interromper a busca.
  async function indexFolder(dir, onCount) {
    const byName = new Map();
    const skipped = [];
    let count = 0;
    async function walk(d, path, depth) {
      if (depth > 12) return;
      try {
        for await (const [name, handle] of d.entries()) {
          try {
            if (handle.kind === 'directory') await walk(handle, path.concat(name), depth + 1);
            else if (/\.pdf$/i.test(name)) {
              const k = name.toLowerCase();
              if (!byName.has(k)) byName.set(k, []);
              byName.get(k).push({ handle, path: path.concat(name) });
              if (++count % 50 === 0 && onCount) onCount(count);
            }
          } catch (err) {
            skipped.push(path.concat(name).join('/'));
          }
        }
      } catch (err) {
        skipped.push(path.join('/') || '(pasta principal)');
      }
    }
    await walk(dir, [], 0);
    if (skipped.length) console.warn('[Lattes Cert] Pastas que o navegador não conseguiu ler (ignoradas):', skipped);
    return byName;
  }

  async function locate(dir, item, getIndex) {
    if (item.rel) {
      try {
        let d = dir;
        for (const part of item.rel.slice(0, -1)) d = await d.getDirectoryHandle(part);
        return await d.getFileHandle(item.rel[item.rel.length - 1]);
      } catch (_) { /* moveu ou a pasta escolhida é outra: procura pelo nome */ }
    }
    const idx = await getIndex();
    const list = idx.get(String(item.name || '').toLowerCase()) || [];
    if (list.length === 1) return list[0].handle;
    if (list.length > 1 && item.rel) {
      // mesmo nome em pastas diferentes: fica com o que termina no mesmo caminho
      const tail = item.rel.join('/').toLowerCase();
      const exact = list.filter((c) => (c.path.join('/').toLowerCase()).endsWith(tail));
      if (exact.length === 1) return exact[0].handle;
      // senão, o que compartilha mais pastas com o caminho antigo
      const score = (c) => c.path.filter((p) => item.rel.includes(p)).length;
      const sorted = list.slice().sort((a, b) => score(b) - score(a));
      if (score(sorted[0]) > score(sorted[1])) return sorted[0].handle;
    }
    return null;
  }

  function itemLabel(it) {
    const t = LC.labelOf(it);
    return `${LC.sectionTitle(it.panel)} — ${t.length > 140 ? t.slice(0, 137) + '…' : t}`;
  }

  async function openMigration() {
    if (LC.MODE !== 'modern' || !LC.currentCvId()) {
      LC.showToast('Abra o seu currículo no novo Lattes para restaurar os comprovantes.', { error: true });
      return;
    }
    await LC.whenReady;
    const { v1export } = await LC.ext.get('v1export');
    if (!v1export || !v1export.items || !v1export.items.length) {
      LC.showToast('Não há comprovantes da versão anterior para restaurar.', { error: true });
      return;
    }
    if (typeof window.showDirectoryPicker !== 'function') {
      LC.showToast('Este navegador não permite acessar pastas do computador. Use o Google Chrome ou o Microsoft Edge.', { error: true });
      return;
    }

    const m = LC.modal({ title: 'Restaurar comprovantes da versão anterior', subtitle: `${v1export.items.length} comprovantes vinculados no Lattes antigo` });
    const intro = h('div.lc-steps', null,
      h('p', { text: `Selecione a pasta “${v1export.rootName}” — a mesma escolhida na página antiga do Lattes. A extensão vai reencontrar cada arquivo e descobrir a qual item do seu currículo novo ele pertence. Você confere tudo antes de confirmar.` }),
      h('p.lc-muted', { text: 'Os arquivos continuam no seu computador; nada é enviado para a internet.' }));
    m.body.append(intro);
    const pickBtn = h('button.lc-primary', { type: 'button', text: `Selecionar a pasta “${v1export.rootName}”` });
    m.foot.append(h('button.lc-secondary', { type: 'button', text: 'Cancelar', onclick: () => m.close() }), pickBtn);

    pickBtn.addEventListener('click', async () => {
      let dir;
      try {
        dir = await window.showDirectoryPicker({ id: 'lattes-certificados-raiz', mode: 'read' });
      } catch (err) {
        if (err && err.name !== 'AbortError') LC.showToast('Não foi possível abrir a pasta.', { error: true });
        return;
      }
      m.setBusy(true);
      m.foot.replaceChildren();
      const status = h('p.lc-progress-text', { text: 'Abrindo todas as seções do currículo…' });
      const bar = h('div.lc-progress', null, h('div.lc-progress__bar'));
      m.body.replaceChildren(status, bar);
      const setP = (txt, f) => { status.textContent = txt; bar.firstChild.style.width = Math.round(f * 100) + '%'; };
      try {
        await LC.setRoot(dir);
        await LC.expandAllSections();
        setP('Comparando os itens do currículo…', 0.15);
        const items = LC.findModernItems();
        const exp = v1export.items;
        const results = matchAll(exp.map((e) => e.oldKey), items);

        setP('Localizando os arquivos na pasta…', 0.35);
        let idx = null;
        const getIndex = async () => idx || (idx = await indexFolder(dir, (n) => setP(`Procurando arquivos na pasta (${n})…`, 0.5)));
        const handles = [];
        for (let i = 0; i < exp.length; i++) {
          // um arquivo problemático vira "não encontrado", nunca derruba a análise
          let fh = null;
          try { fh = await locate(dir, exp[i], getIndex); } catch (err) { console.warn('[Lattes Cert] Não localizado:', exp[i].name, err); }
          handles.push(fh);
          if (i % 10 === 0) setP(`Localizando os arquivos na pasta (${i + 1}/${exp.length})…`, 0.35 + 0.55 * (i / exp.length));
        }
        m.setBusy(false);
        showReview(m, dir, items, exp, results, handles);
      } catch (err) {
        console.error('[Lattes Cert]', err);
        m.setBusy(false);
        m.body.replaceChildren(
          h('p.lc-error', { text: 'Algo deu errado ao analisar a pasta. Tente novamente.' }),
          h('p.lc-muted', { text: 'Detalhe técnico: ' + ((err && (err.name + ': ' + err.message)) || String(err)) }));
        m.foot.replaceChildren(h('button.lc-secondary', { type: 'button', text: 'Fechar', onclick: () => m.close() }));
      }
    });
  }

  function showReview(m, dir, items, exp, results, handles) {
    const assigned = new Map(); // índice do item → { e, handle, via }
    const lists = { ok: [], colisao: [], revisar: [], notFound: [], existing: [] };
    const hasV2 = (it) => !!LC.store.get(it.key);

    // 1) correspondências seguras (maior semelhança primeiro)
    const order = results.map((r, i) => i).sort((a, b) => results[b].score - results[a].score);
    for (const i of order) {
      const r = results[i];
      if (!handles[i]) { lists.notFound.push(i); continue; }
      if (r.cls !== 'ok') continue;
      const t = r.targets[0];
      if (hasV2(items[t])) { lists.existing.push(i); continue; }
      const prev = assigned.get(t);
      if (prev && prev.e.name !== exp[i].name) { r.cls = 'revisar'; continue; }
      if (!prev) assigned.set(t, { e: exp[i], handle: handles[i], via: 'ok', i });
      lists.ok.push(i);
    }
    // 2) colisões da v1: um mesmo arquivo que aparecia em vários itens continua em
    //    todos eles. Mas se ARQUIVOS DIFERENTES disputam os mesmos itens, nunca
    //    replica: desempata pela pasta do arquivo × tipo do item, ou pede confirmação.
    const colIdx = order.filter((i) => results[i].cls === 'colisao' && handles[i]);
    const claims = new Map(); // item → nomes de arquivo que o disputam
    for (const i of colIdx) for (const t of results[i].targets) {
      if (!claims.has(t)) claims.set(t, new Set());
      claims.get(t).add(exp[i].name);
    }
    for (const i of colIdx) {
      const r = results[i];
      const takenByOther = (t) => assigned.has(t) && assigned.get(t).e.name !== exp[i].name;
      const contested = r.targets.some((t) => claims.get(t).size > 1 || takenByOther(t));
      const free = r.targets.filter((t) => !assigned.has(t) && !hasV2(items[t]));
      if (!contested) {
        if (!free.length) { lists.existing.push(i); continue; }
        free.forEach((t) => assigned.set(t, { e: exp[i], handle: handles[i], via: 'colisao', i }));
        lists.colisao.push(i);
        continue;
      }
      const ranked = free.map((t) => [affinity(exp[i], items[t]), t]).sort((a, b) => b[0] - a[0]);
      const best = ranked[0];
      const clear = best && (ranked.length === 1 ? best[0] > 0 || r.targets.every((t) => t === best[1] || takenByOther(t)) : best[0] > ranked[1][0]);
      if (clear) {
        assigned.set(best[1], { e: exp[i], handle: handles[i], via: 'ok', i });
        r.cls = 'ok';
        r.targets = [best[1]];
        lists.ok.push(i);
      } else {
        r.cls = 'revisar';
        r.cands = r.targets.slice();
      }
    }
    // 3) o resto precisa de confirmação
    for (const i of order) if (results[i].cls === 'revisar' && handles[i]) lists.revisar.push(i);

    const fileName = (i) => exp[i].name;
    const section = (title, count, cls, content, open = false) => count ? h('details.lc-review' + (cls ? '.' + cls : ''), { open },
      h('summary', null, h('span.lc-review__count', { text: String(count) }), h('span', { text: title })), content) : null;

    const okList = h('ul.lc-review__list', null, lists.ok.map((i) => h('li', null,
      h('strong', { text: fileName(i) }), h('span', { text: ' → ' + itemLabel(items[results[i].targets[0]]) }))));
    const colList = h('ul.lc-review__list', null, lists.colisao.map((i) => h('li', null,
      h('strong', { text: fileName(i) }),
      h('span', { text: ` → ${results[i].targets.filter((t) => assigned.get(t) && assigned.get(t).i === i).length} itens: ` }),
      h('span.lc-muted', { text: results[i].targets.map((t) => itemLabel(items[t])).join('  •  ') }))));

    const selects = [];
    const used = new Set(assigned.keys());
    const revList = h('ul.lc-review__list.lc-review__list--choices', null, lists.revisar.map((i) => {
      const r = results[i];
      const sel = h('select.lc-select', null,
        h('option', { value: '', text: '— não vincular —' }),
        r.cands.map((t) => h('option', { value: String(t), text: itemLabel(items[t]) + (hasV2(items[t]) ? ' (já tem comprovante)' : assigned.has(t) ? ' (já recebe outro arquivo)' : '') })));
      // sugestão: candidatos quase empatados → desempata pela pasta do arquivo
      const sc = (t) => (r.candScore && r.candScore[t]) || 0;
      const bestScore = Math.max(0, ...r.cands.map(sc));
      const pick = r.cands
        .filter((t) => sc(t) >= bestScore - 0.05 && sc(t) >= 0.7 && !used.has(t) && !hasV2(items[t]))
        .sort((a, b) => (affinity(exp[i], items[b]) - affinity(exp[i], items[a])) || (sc(b) - sc(a)))[0];
      if (pick !== undefined) { sel.value = String(pick); used.add(pick); }
      selects.push({ i, sel });
      return h('li', null,
        h('strong', { text: fileName(i) }),
        h('span.lc-muted', { text: 'Texto na versão antiga: “' + exp[i].oldKey.replace(/^\?/, '').slice(0, 140) + '…”' }),
        sel);
    }));
    const nfList = h('ul.lc-review__list', null, lists.notFound.map((i) => h('li', null,
      h('strong', { text: fileName(i) }), h('span.lc-muted', { text: exp[i].rel ? ' (' + exp[i].rel.join(' / ') + ')' : '' }))));

    const total = () => assigned.size + selects.filter((s) => s.sel.value).length;
    const confirm = h('button.lc-primary', { type: 'button' });
    const refresh = () => { confirm.textContent = `Restaurar ${total()} comprovante${total() === 1 ? '' : 's'}`; confirm.disabled = !total(); };
    selects.forEach((s) => s.sel.addEventListener('change', refresh));

    m.setTitle('Confira antes de restaurar');
    m.body.replaceChildren(
      h('p', { text: `Pasta: “${dir.name}”. Resultado da análise:` }),
      section('identificados automaticamente', lists.ok.length, 'lc-review--ok', okList),
      section('vinculados a mais de um item, exatamente como apareciam na versão anterior', lists.colisao.length, 'lc-review--info', colList),
      section('precisam da sua confirmação', lists.revisar.length, 'lc-review--warn', revList, true),
      section('arquivos não encontrados na pasta escolhida', lists.notFound.length, 'lc-review--error', nfList, lists.notFound.length > 0 && lists.notFound.length < 6),
      lists.existing.length ? h('p.lc-muted', { text: `${lists.existing.length} item(ns) já tinham comprovante no Lattes novo e foram mantidos como estão.` }) : null,
    );
    refresh();
    m.foot.replaceChildren(h('button.lc-secondary', { type: 'button', text: 'Cancelar', onclick: () => m.close() }), confirm);

    confirm.addEventListener('click', async () => {
      const chosen = selects.filter((s) => s.sel.value).map((s) => Number(s.sel.value));
      const dup = chosen.find((t, k) => chosen.indexOf(t) !== k || assigned.has(t));
      selects.forEach((s) => s.sel.classList.toggle('lc-select--dup', s.sel.value !== '' && Number(s.sel.value) === dup));
      if (dup !== undefined) {
        LC.showToast('O mesmo item foi escolhido para mais de um arquivo. Ajuste as escolhas destacadas.', { error: true, duration: 6000 });
        return;
      }
      m.setBusy(true);
      confirm.disabled = true;
      try {
        for (const s of selects) {
          if (!s.sel.value) continue;
          const t = Number(s.sel.value);
          if (!assigned.has(t) && !hasV2(items[t])) assigned.set(t, { e: exp[s.i], handle: handles[s.i], via: 'manual', i: s.i });
        }
        const now = Date.now();
        const recs = [...assigned.entries()].map(([t, a]) => ({
          key: items[t].key, handle: a.handle, name: a.e.name, updatedAt: now,
          cv: items[t].cv, section: items[t].section, domId: items[t].domId,
          label: LC.labelOf(items[t]).slice(0, 300), migratedFrom: 'v1',
        }));
        await LC.store.putMany(recs);
        await LC.ext.set({ v1import: { done: true, cv: LC.currentCvId(), at: now, restored: recs.length } });
        LC.notifyOtherTabs();
        LC.scan();
        m.setBusy(false);
        m.close();
        LC.showToast(`${recs.length} comprovante${recs.length === 1 ? '' : 's'} restaurado${recs.length === 1 ? '' : 's'}!`, { duration: 5000 });
        document.querySelector('.lc-banner[data-id="mig-import"]')?.remove();
      } catch (err) {
        console.error('[Lattes Cert]', err);
        m.setBusy(false);
        confirm.disabled = false;
        LC.showToast('Não foi possível salvar. Tente novamente.', { error: true });
      }
    });
  }

  async function initModern() {
    await LC.whenReady;
    if (!LC.currentCvId()) return;
    const { v1export, v1import } = await LC.ext.get(['v1export', 'v1import']);
    if (!v1export || !v1export.items || !v1export.items.length) return;
    if (v1import && (v1import.done || v1import.dismissed)) return;
    try { if (sessionStorage.getItem('lc-imp-later')) return; } catch (_) {}
    LC.banner({
      id: 'mig-import',
      title: 'Restaurar comprovantes da versão anterior',
      text: `Encontramos ${v1export.items.length} comprovantes vinculados no Lattes antigo. Deseja restaurá-los neste currículo?`,
      actions: [
        { label: 'Restaurar', primary: true, run: (close) => { close(); openMigration(); } },
        { label: 'Agora não', run: (close) => { try { sessionStorage.setItem('lc-imp-later', '1'); } catch (_) {} close(); } },
        { label: 'Não mostrar mais', run: async (close) => { await LC.ext.set({ v1import: { dismissed: true, at: Date.now() } }); close(); } },
      ],
    });
  }

  LC.openMigration = openMigration;
  if (LC.MODE === 'modern') initModern(); else initLegacy();
})();
