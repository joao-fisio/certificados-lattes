// Lattes Certificados — Content Script
//
// Dois modos:
//  • modern — nova interface do currículo (busca-cv-lattes.cnpq.br, app Angular/gov.br).
//  • legacy — interface antiga (buscatextual.cnpq.br / lattes.cnpq.br). Mantida para que
//             anexos feitos na versão 1.x continuem acessíveis onde ela ainda existir.
//
// Os arquivos ficam no seu computador: guardamos apenas o "handle" (atalho com permissão)
// no IndexedDB do próprio site do Lattes.

(function () {
  'use strict';

  const MODE = location.hostname === 'busca-cv-lattes.cnpq.br' ? 'modern' : 'legacy';

  // Se a extensão for recarregada com a aba aberta, o script antigo fica "órfão".
  // Ele deve parar para não brigar com o novo.
  const HAD_RUNTIME = !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);
  const contextAlive = () => !HAD_RUNTIME || !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);

  // ══════════════════════════════════════════════════════════════════════════
  // Armazenamento (IndexedDB + cache em memória)
  // ══════════════════════════════════════════════════════════════════════════

  const STORE_CFG = MODE === 'modern'
    ? { db: 'lattes_cert_v2', store: 'attachments', keyPath: 'key' }
    : { db: 'lattes_cert_idb', store: 'handles', keyPath: null }; // formato da v1

  const store = (() => {
    let dbPromise = null;
    const cache = new Map();

    function open() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(STORE_CFG.db, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_CFG.store)) {
            if (STORE_CFG.keyPath) db.createObjectStore(STORE_CFG.store, { keyPath: STORE_CFG.keyPath });
            else db.createObjectStore(STORE_CFG.store);
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); dbPromise = null; };
          db.onclose = () => { dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { dbPromise = null; reject(req.error); };
        req.onblocked = () => { dbPromise = null; reject(new Error('IndexedDB bloqueado')); };
      });
      return dbPromise;
    }

    async function tx(mode, fn) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const t = db.transaction(STORE_CFG.store, mode);
        let result;
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('Transação abortada'));
        result = fn(t.objectStore(STORE_CFG.store));
      });
    }

    async function loadAll() {
      const fresh = new Map();
      await tx('readonly', (os) => {
        os.openCursor().onsuccess = (e) => {
          const cur = e.target.result;
          if (!cur) return;
          const v = cur.value || {};
          if (v.handle) {
            const key = STORE_CFG.keyPath ? v.key : String(cur.key);
            fresh.set(key, { ...v, key });
          }
          cur.continue();
        };
      });
      cache.clear();
      fresh.forEach((v, k) => cache.set(k, v));
    }

    async function put(rec) {
      await tx('readwrite', (os) => {
        if (STORE_CFG.keyPath) os.put(rec);
        else os.put({ handle: rec.handle, name: rec.name }, rec.key);
      });
      cache.set(rec.key, rec);
    }

    async function remove(key) {
      await tx('readwrite', (os) => os.delete(key));
      cache.delete(key);
    }

    return { loadAll, put, remove, get: (k) => cache.get(k) || null };
  })();

  // Sincroniza abas abertas do mesmo site
  let channel = null;
  try {
    channel = new BroadcastChannel('lattes-cert-' + MODE);
    channel.onmessage = async () => {
      try { await store.loadAll(); } catch (err) { console.error('[Lattes Cert]', err); }
      scheduleScan();
    };
  } catch (_) { /* BroadcastChannel indisponível: segue sem sincronizar abas */ }
  const notifyOtherTabs = () => { try { channel && channel.postMessage('changed'); } catch (_) {} };

  // ══════════════════════════════════════════════════════════════════════════
  // Utilidades de texto / chave
  // ══════════════════════════════════════════════════════════════════════════

  // Conteúdo que muda sozinho com o tempo ou depende de botões da página
  // (citações, JCR, informações complementares) não entra na chave.
  const KEY_EXCLUDE = [
    '.lc-wrap', '.lc-toast', 'app-informacoes-complementares', '.info-complementares',
    '.tooltip-container', '.tooltip-text', '.citation-link', '.icone-doi',
    'script', 'style', 'img', 'button', 'select',
  ].join(',');

  function rawText(node, extraExclude) {
    if (!node) return '';
    const out = [];
    const sel = extraExclude ? KEY_EXCLUDE + ',' + extraExclude : KEY_EXCLUDE;
    (function walk(n) {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) out.push(c.data);
        else if (c.nodeType === 1 && !c.matches(sel)) { out.push(' '); walk(c); out.push(' '); }
      }
    })(node);
    return out.join('').replace(/\s+/g, ' ').trim();
  }

  // Normaliza o texto para chave: minúsculas, espaços únicos e — para que o anexo
  // não "suma" quando uma atividade termina — períodos viram só a data de início
  // ("03/2026 - Atual" → "03/2026", "2026 - 2028" → "2026") e "em andamento" sai.
  function stableText(s) {
    return s
      .normalize('NFC')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(/((?:\d{2}\/)?\d{4})\s*-\s*(?:(?:\d{2}\/)?\d{4}|atual|em andamento)/g, '$1')
      .replace(/\bem andamento\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // cyrb53 — hash rápido de 53 bits
  function hash(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  // Ponto de inserção: na mesma linha do título (antes do primeiro <br>) ou ao final.
  function spotIn(el) {
    if (!el) return null;
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1 && c.tagName === 'BR') return { anchor: el, before: c };
    }
    return { anchor: el, before: null };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Localização dos itens — interface NOVA
  // ══════════════════════════════════════════════════════════════════════════

  // Seções sem atividades comprováveis
  const SKIP_SECTIONS = new Set([
    'identificacao', 'endereco', 'areas-atuacao', 'linhas-pesquisa', 'outras-informacoes',
  ]);

  const q = (el, sel) => el.querySelector(sel);

  const RULES = [
    { // Formação acadêmica/titulação e Pós-doutorado: ícone ao lado do título (h3)
      sel: '.col.formacao, .col.pos-doutorado',
      spot: (el) => spotIn(q(el, ':scope > h3')),
      key: (el) => [rawText(q(el, ':scope > h3')), rawText(q(el, ':scope > .body > p.font-500'))],
    },
    { // Formação complementar: na linha do nome do curso
      sel: 'app-formacao-complementar > .row',
      spot: (el) => spotIn(q(el, ':scope > .col:last-child > p') || q(el, ':scope > .col:last-child')),
      key: (el) => [rawText(el)],
    },
    { // Atuação profissional: vínculos e atividades
      sel: '.atuacao-entry',
      spot: (el) => spotIn(q(el, '.atuacao-detalhe > p')),
      key: (el) => {
        const inst = el.closest('.atuacao');
        return [
          rawText(inst && q(inst, ':scope > h3')),
          rawText(q(el, '.atuacao-periodo')),
          rawText(q(el, '.atuacao-detalhe'), '.text-italic'),
        ];
      },
    },
    { // Projetos de pesquisa / extensão / desenvolvimento
      sel: 'app-projetos-pesquisa > .row',
      spot: (el) => spotIn(q(el, 'p.titulo')),
      key: (el) => [rawText(q(el, ':scope > .col-auto')), rawText(q(el, 'p.titulo'))],
    },
    { // Prêmios, Revisor de periódico/projeto, Corpo editorial…
      sel: '.row.pl-3 > .col',
      spot: (el) => spotIn(el),
      key: (el) => [rawText(el)],
    },
    { // Idiomas (certificados de proficiência)
      sel: '.idioma-inline-entry',
      spot: (el) => spotIn(el),
      key: (el) => [rawText(el)],
    },
    { // Listas numeradas: Produções, Eventos, Orientações, Bancas e outras
      sel: 'ol > li',
      spot: (el) => {
        const first = el.firstElementChild;
        if (first && first.tagName === 'P') return spotIn(first);
        const ref = q(el, ':scope > app-informacoes-complementares, :scope > .info-complementares');
        return { anchor: el, before: ref };
      },
      key: (el) => [rawText(el)],
    },
  ];

  function currentCvId() {
    const m = location.pathname.match(/\/curriculo\/([A-Za-z0-9]+)/);
    return m ? m[1] : null;
  }

  const PANEL_SEL = '.accordion-body[id$="-panel"]';

  // panels: lista de seções a varrer (padrão: todas). Como as chaves de texto
  // incluem a seção, varrer só algumas seções gera exatamente as mesmas chaves.
  function findModernItems(panels) {
    const cv = currentCvId();
    if (!cv) return [];

    const items = [];

    for (const panel of panels || document.querySelectorAll(PANEL_SEL)) {
      const section = panel.id.slice(0, -'-panel'.length);
      if (SKIP_SECTIONS.has(section)) continue;
      const taken = new Set();
      const seenKeys = new Map();

      for (const rule of RULES) {
        for (const el of panel.querySelectorAll(rule.sel)) {
          if (taken.has(el)) continue;
          let nested = false;
          for (let p = el.parentElement; p && p !== panel; p = p.parentElement) {
            if (taken.has(p)) { nested = true; break; }
          }
          if (nested) continue;

          const spot = rule.spot(el);
          if (!spot || !spot.anchor) continue;

          const domId = /^cv-/.test(el.id || '') ? el.id : null;
          let key;
          if (domId) {
            key = `${cv}|id:${domId}`;
          } else {
            const text = stableText(rule.key(el).filter(Boolean).join(' ¦ '));
            if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 4) continue;
            key = `${cv}|tx:${section}:${hash(text)}`;
          }
          // Itens com texto idêntico na mesma página: diferencia pela ordem
          const n = (seenKeys.get(key) || 0) + 1;
          seenKeys.set(key, n);
          if (n > 1) key += `#${n}`;

          taken.add(el);
          items.push({ host: el, anchor: spot.anchor, before: spot.before, key, cv, section, domId });
        }
      }
    }
    return items;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Localização dos itens — interface ANTIGA (idêntico à v1, para manter as chaves)
  // ══════════════════════════════════════════════════════════════════════════

  function findLegacyItems() {
    const seen = new Set();
    const items = [];
    const add = (el) => {
      if (seen.has(el)) return;
      seen.add(el);
      const raw = (el.innerText || el.textContent || '').trim();
      const key = raw.replace(/\s+/g, ' ').slice(0, 150).toLowerCase();
      items.push({ host: el, anchor: el, before: null, key });
    };
    document.querySelectorAll('.layout-cell.layout-cell-9 .layout-cell-pad-5').forEach((el) => {
      const t = (el.innerText || '').trim();
      if (t.length < 20 || /^https?:\/\//.test(t)) return;
      add(el);
    });
    document.querySelectorAll('.layout-cell.layout-cell-11').forEach((el) => {
      if ((el.innerText || '').trim().length < 20) return;
      add(el);
    });
    return items;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Ações
  // ══════════════════════════════════════════════════════════════════════════

  let pickerOpen = false;

  async function pickFile(item) {
    if (pickerOpen) return;
    if (typeof window.showOpenFilePicker !== 'function') {
      showToast('Este navegador não permite vincular arquivos do computador. Use o Google Chrome ou o Microsoft Edge.', { error: true });
      return;
    }
    pickerOpen = true;
    try {
      const [handle] = await window.showOpenFilePicker({
        id: 'lattes-certificados',
        types: [{ description: 'Documento PDF', accept: { 'application/pdf': ['.pdf'] } }],
        multiple: false,
      });
      const file = await handle.getFile();
      const rec = { key: item.key, handle, name: file.name, updatedAt: Date.now() };
      if (MODE === 'modern') {
        rec.cv = item.cv;
        rec.section = item.section;
        rec.domId = item.domId;
        rec.label = rawText(item.host).slice(0, 160);
      }
      await store.put(rec);
      notifyOtherTabs();
      scan();
      showToast(`“${file.name}” anexado.`);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.error('[Lattes Cert]', err);
      showToast('Não foi possível anexar o arquivo.', { error: true });
    } finally {
      pickerOpen = false;
    }
  }

  async function openFile(key) {
    const rec = store.get(key);
    if (!rec) { showToast('Anexo não encontrado. Anexe o arquivo novamente.', { error: true }); return; }
    const { handle, name } = rec;
    try {
      let perm = await handle.queryPermission({ mode: 'read' });
      if (perm !== 'granted') perm = await handle.requestPermission({ mode: 'read' });
      if (perm !== 'granted') {
        showToast('Sem permissão para ler o arquivo. Clique de novo e escolha “Permitir”.', { error: true });
        return;
      }
      const file = await handle.getFile();
      const url = URL.createObjectURL(file);
      setTimeout(() => URL.revokeObjectURL(url), 5 * 60_000);
      const win = window.open(url, '_blank');
      if (!win) {
        showToast('O navegador bloqueou a nova aba.', {
          action: { label: 'Abrir PDF', run: () => window.open(url, '_blank') },
          duration: 8000,
        });
      }
    } catch (err) {
      console.error('[Lattes Cert]', err);
      if (err && err.name === 'NotFoundError') {
        showToast(`“${name}” não está mais no lugar de antes (foi movido, renomeado ou apagado). Use o lápis para escolher o arquivo de novo.`, { error: true, duration: 7000 });
      } else {
        showToast(`Não foi possível abrir “${name}”.`, { error: true });
      }
    }
  }

  async function removeAttachment(key) {
    const rec = store.get(key);
    if (!rec) return;
    try {
      await store.remove(key);
      notifyOtherTabs();
      scan();
      showToast('Anexo removido.', {
        action: {
          label: 'Desfazer',
          run: async () => {
            try { await store.put(rec); notifyOtherTabs(); scan(); showToast('Anexo restaurado.'); }
            catch (err) { console.error('[Lattes Cert]', err); showToast('Não foi possível restaurar.', { error: true }); }
          },
        },
        duration: 6000,
      });
    } catch (err) {
      console.error('[Lattes Cert]', err);
      showToast('Não foi possível remover o anexo.', { error: true });
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Interface (botões)
  // ══════════════════════════════════════════════════════════════════════════

  const ICONS = {
    clip: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
    pdf: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>',
    x: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  };

  function makeButton(cls, icon, label, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lc-btn ' + cls;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = ICONS[icon];
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  function makeGroup(item, rec) {
    const wrap = document.createElement('span');
    wrap.className = 'lc-wrap' + (rec ? ' lc-wrap--attached' : '');
    wrap.dataset.lcKey = item.key;
    wrap.dataset.lcState = rec ? rec.name : '';

    if (rec) {
      // Lápis e X ficam numa mini barra flutuante (não empurra o texto no hover)
      const tools = document.createElement('span');
      tools.className = 'lc-tools';
      tools.append(
        makeButton('lc-btn--edit', 'pencil', 'Trocar arquivo', () => pickFile(item)),
        makeButton('lc-btn--remove', 'x', 'Remover anexo', () => removeAttachment(item.key)),
      );
      wrap.append(
        makeButton('lc-btn--attached', 'pdf', `Abrir comprovante: ${rec.name}`, () => openFile(item.key)),
        tools,
      );
    } else {
      wrap.append(makeButton('lc-btn--empty', 'clip', 'Anexar comprovante (PDF)', () => pickFile(item)));
    }
    return wrap;
  }

  function ownWrap(anchor) {
    for (let c = anchor.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1 && c.classList.contains('lc-wrap')) return c;
    }
    return null;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Varredura (injeta / atualiza os botões)
  // ══════════════════════════════════════════════════════════════════════════

  let ready = false;

  // O Lattes novo recria do zero as linhas de várias seções (Formação, Atuação,
  // Revisor…) a cada rolagem, clique ou redimensionamento. Para os ícones não
  // piscarem, o mesmo elemento é reaproveitado por item e apenas movido para a
  // linha nova — e isso acontece antes de o navegador pintar a tela.
  const wrapCache = new Map();

  function scan(panels) {
    if (!ready) return;
    if (!contextAlive()) { observer.disconnect(); return; }

    const items = MODE === 'modern' ? findModernItems(panels) : findLegacyItems();
    for (const item of items) {
      const rec = store.get(item.key);
      const state = rec ? rec.name : '';
      const existing = ownWrap(item.anchor);
      if (existing && existing.dataset.lcKey === item.key && existing.dataset.lcState === state) continue;

      let wrap = wrapCache.get(item.key);
      if (!wrap || wrap.dataset.lcState !== state) {
        wrap = makeGroup(item, rec);
        wrapCache.set(item.key, wrap);
      }
      if (existing) existing.replaceWith(wrap);
      else if (item.before && item.before.parentNode === item.anchor) item.anchor.insertBefore(wrap, item.before);
      else item.anchor.appendChild(wrap);
      item.host.classList.add('lc-host');
    }
    if (wrapCache.size > 20000) wrapCache.clear(); // limite de segurança
  }

  let timer = null;
  function scheduleScan() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; scan(); }, 150);
  }

  // Nossos elementos só entram no DOM já montados, então basta olhar a raiz
  const isOurNode = (n) =>
    n.nodeType === 1 && (n.classList.contains('lc-wrap') || n.classList.contains('lc-toast'));
  const OURS_SEL = '.lc-wrap, .lc-toast';

  // Interface nova: varre, de forma síncrona, só as seções que mudaram
  // (o callback do MutationObserver roda antes da próxima pintura da tela).
  // Interface antiga: página estática, basta uma varredura com debounce.
  const observer = new MutationObserver((records) => {
    if (MODE !== 'modern') {
      for (const r of records) {
        const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (!t || t.closest(OURS_SEL)) continue;
        if (r.type === 'characterData') return scheduleScan();
        for (const n of r.addedNodes) if (!isOurNode(n)) return scheduleScan();
      }
      return;
    }

    const panels = new Set();
    const panelOf = new Map(); // memoriza a seção de cada elemento-alvo
    for (const r of records) {
      if (r.type === 'childList') {
        let added = false;
        for (const n of r.addedNodes) if (!isOurNode(n)) { added = true; break; }
        if (!added) continue; // só remoções (ou nossos próprios ícones)
      }
      const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (!t) continue;

      let panel = panelOf.get(t);
      if (panel === undefined) {
        panel = t.closest(OURS_SEL) ? false : t.closest(PANEL_SEL);
        panelOf.set(t, panel);
      }
      if (panel === false) continue;
      if (panel) { panels.add(panel); continue; }

      // Conteúdo novo fora de uma seção: pode trazer seções inteiras
      if (r.type !== 'childList') continue;
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1 || isOurNode(n)) continue;
        if (n.matches(PANEL_SEL)) panels.add(n);
        else n.querySelectorAll(PANEL_SEL).forEach((p) => panels.add(p));
      }
    }
    if (panels.size) scan([...panels].filter((p) => p.isConnected));
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  (async () => {
    try {
      await store.loadAll();
    } catch (err) {
      console.error('[Lattes Cert] Falha ao abrir o banco de anexos:', err);
    }
    ready = true;
    scan();
  })();

  // ══════════════════════════════════════════════════════════════════════════
  // Toast
  // ══════════════════════════════════════════════════════════════════════════

  let toastTimer = null;
  function showToast(msg, { error = false, action = null, duration = 3500 } = {}) {
    document.querySelectorAll('.lc-toast').forEach((t) => t.remove());
    clearTimeout(toastTimer);

    const t = document.createElement('div');
    t.className = 'lc-toast' + (error ? ' lc-toast--error' : '');
    t.setAttribute('role', error ? 'alert' : 'status');

    const span = document.createElement('span');
    span.className = 'lc-toast__msg';
    span.textContent = msg;
    t.appendChild(span);

    const close = () => {
      clearTimeout(toastTimer);
      t.classList.remove('lc-toast--visible');
      setTimeout(() => t.remove(), 250);
    };

    if (action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lc-toast__action';
      b.textContent = action.label;
      b.addEventListener('click', () => { close(); action.run(); });
      t.appendChild(b);
    }

    document.body.appendChild(t);
    requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('lc-toast--visible')));
    toastTimer = setTimeout(close, duration);
  }
})();
