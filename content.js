// Lattes Certificados — Content Script (núcleo)
//
// Dois modos:
//  • modern — nova interface do currículo (busca-cv-lattes.cnpq.br, app Angular/gov.br).
//  • legacy — interface antiga (buscatextual.cnpq.br / lattes.cnpq.br). Mantida para que
//             anexos feitos na versão 1.x continuem acessíveis e possam ser migrados.
//
// Os arquivos ficam no seu computador: guardamos apenas o "handle" (atalho com permissão)
// no IndexedDB do próprio site do Lattes. Configurações e marcações do LinkedIn ficam
// no armazenamento local da extensão. Nada é enviado para servidor algum.
//
// Este arquivo expõe `globalThis.LattesCert` (visível só para os scripts da extensão)
// para os módulos migracao.js e dossie/ui.js.

(function () {
  'use strict';

  const MODE = location.hostname === 'busca-cv-lattes.cnpq.br' ? 'modern' : 'legacy';

  // Se a extensão for recarregada com a aba aberta, o script antigo fica "órfão".
  // Ele deve parar para não brigar com o novo.
  const HAD_RUNTIME = !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);
  const contextAlive = () => !HAD_RUNTIME || !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);

  // ══════════════════════════════════════════════════════════════════════════
  // Armazenamento dos anexos (IndexedDB do site + cache em memória)
  // ══════════════════════════════════════════════════════════════════════════

  const STORE_CFG = MODE === 'modern'
    ? { db: 'lattes_cert_v2', version: 2, store: 'attachments', keyPath: 'key', meta: 'meta' }
    : { db: 'lattes_cert_idb', version: 1, store: 'handles', keyPath: null, meta: null }; // formato da v1

  const store = (() => {
    let dbPromise = null;
    const cache = new Map();

    function open() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(STORE_CFG.db, STORE_CFG.version);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_CFG.store)) {
            if (STORE_CFG.keyPath) db.createObjectStore(STORE_CFG.store, { keyPath: STORE_CFG.keyPath });
            else db.createObjectStore(STORE_CFG.store);
          }
          if (STORE_CFG.meta && !db.objectStoreNames.contains(STORE_CFG.meta)) db.createObjectStore(STORE_CFG.meta);
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); dbPromise = null; };
          db.onclose = () => { dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { dbPromise = null; reject(req.error); };
        // onblocked: outra aba com versão antiga aberta — o onsuccess chega quando ela fechar
      });
      return dbPromise;
    }

    async function tx(storeName, mode, fn) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const t = db.transaction(storeName, mode);
        let result;
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('Transação abortada'));
        result = fn(t.objectStore(storeName));
      });
    }

    async function loadAll() {
      const fresh = new Map();
      await tx(STORE_CFG.store, 'readonly', (os) => {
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
      await tx(STORE_CFG.store, 'readwrite', (os) => {
        if (STORE_CFG.keyPath) os.put(rec);
        else os.put({ handle: rec.handle, name: rec.name }, rec.key);
      });
      cache.set(rec.key, rec);
    }

    async function putMany(recs) {
      await tx(STORE_CFG.store, 'readwrite', (os) => {
        for (const rec of recs) {
          if (STORE_CFG.keyPath) os.put(rec);
          else os.put({ handle: rec.handle, name: rec.name }, rec.key);
        }
      });
      recs.forEach((rec) => cache.set(rec.key, rec));
    }

    async function remove(key) {
      await tx(STORE_CFG.store, 'readwrite', (os) => os.delete(key));
      cache.delete(key);
    }

    async function getMeta(key) {
      if (!STORE_CFG.meta) return null;
      let out = null;
      await tx(STORE_CFG.meta, 'readonly', (os) => { os.get(key).onsuccess = (e) => { out = e.target.result ?? null; }; });
      return out;
    }

    async function setMeta(key, value) {
      if (!STORE_CFG.meta) return;
      await tx(STORE_CFG.meta, 'readwrite', (os) => os.put(value, key));
    }

    return {
      loadAll, put, putMany, remove, getMeta, setMeta,
      get: (k) => cache.get(k) || null,
      all: () => [...cache.values()],
    };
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
  // Configurações da extensão (chrome.storage.local) — LinkedIn, relatório, migração
  // ══════════════════════════════════════════════════════════════════════════

  const ext = (() => {
    const area = globalThis.chrome && chrome.storage && chrome.storage.local;
    const mem = new Map(); // só quando não há chrome.storage (ex.: testes)
    return {
      async get(keys) {
        if (area) return area.get(keys);
        if (keys == null) return Object.fromEntries(mem);
        const out = {};
        [].concat(keys).forEach((k) => { if (mem.has(k)) out[k] = mem.get(k); });
        return out;
      },
      async set(obj) {
        if (area) return area.set(obj);
        Object.entries(obj).forEach(([k, v]) => mem.set(k, v));
        listeners.forEach((fn) => fn(Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, { newValue: v }]))));
      },
      async remove(keys) {
        if (area) return area.remove(keys);
        [].concat(keys).forEach((k) => mem.delete(k));
        listeners.forEach((fn) => fn(Object.fromEntries([].concat(keys).map((k) => [k, { newValue: undefined }]))));
      },
    };
  })();
  const listeners = [];
  try {
    if (globalThis.chrome && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local') listeners.forEach((fn) => fn(changes));
      });
    }
  } catch (_) {}

  const settings = { linkedin: false };
  const liFlags = new Set();

  async function loadSettings() {
    const all = (await ext.get(null)) || {};
    settings.linkedin = !!(all.settings && all.settings.linkedin);
    liFlags.clear();
    for (const k of Object.keys(all)) if (k.startsWith('li:')) liFlags.add(k.slice(3));
  }

  listeners.push((changes) => {
    let touched = false;
    for (const [k, ch] of Object.entries(changes)) {
      if (k === 'settings') { settings.linkedin = !!(ch.newValue && ch.newValue.linkedin); touched = true; }
      if (k.startsWith('li:')) { ch.newValue ? liFlags.add(k.slice(3)) : liFlags.delete(k.slice(3)); touched = true; }
    }
    if (touched) scheduleScan();
  });

  async function toggleLinkedIn(key) {
    const on = !liFlags.has(key);
    // atualiza já a interface; o armazenamento confirma em seguida
    on ? liFlags.add(key) : liFlags.delete(key);
    scan();
    try {
      if (on) await ext.set({ ['li:' + key]: Date.now() });
      else await ext.remove('li:' + key);
    } catch (err) {
      console.error('[Lattes Cert]', err);
      on ? liFlags.delete(key) : liFlags.add(key);
      scan();
      showToast('Não foi possível salvar a marcação do LinkedIn.', { error: true });
    }
  }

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
          items.push({ host: el, anchor: spot.anchor, before: spot.before, key, cv, section, domId, panel });
        }
      }
    }
    return items;
  }

  // Título da seção (texto do cabeçalho do accordion)
  function sectionTitle(panel) {
    const header = document.getElementById(panel.getAttribute('aria-labelledby') || '');
    const t = header && (header.querySelector('.accordion-header-title') || header);
    return t ? t.textContent.replace(/\s+/g, ' ').trim() : panel.id.replace(/-panel$/, '');
  }

  // Rótulo limpo do item (usado no relatório, na migração e nos registros)
  function labelOf(item) {
    const el = item.host;
    const t = (sel) => rawText(q(el, sel));
    let s;
    switch (item.section) {
      case 'formacao':
      case 'pos-doutorado':
        s = [t(':scope > h3'), t(':scope > .body > p.font-500')].filter(Boolean).join(' — ');
        break;
      case 'atuacao-profissional':
        s = [t('.atuacao-periodo'), rawText(q(el, '.atuacao-detalhe > p'), '.text-italic')].filter(Boolean).join(' ');
        break;
      case 'projetos':
        s = [t(':scope > .col-auto'), t('p.titulo')].filter(Boolean).join(' ');
        break;
      default:
        s = el.tagName === 'LI' ? rawText(el.firstElementChild && el.firstElementChild.tagName === 'P' ? el.firstElementChild : el) : rawText(el);
    }
    return (s || rawText(el))
      .replace(/\s*Citações:.*$/i, '')
      .replace(/\s+([,.;:)])/g, '$1')
      .replace(/\(\s+/g, '(')
      .replace(/\.\s*\./g, '.')
      .replace(/\.\s*,/g, '.')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Subgrupo do item (tipo de produção, instituição, tipo de projeto…)
  function groupOf(item) {
    if (item.section === 'atuacao-profissional') {
      const inst = item.host.closest('.atuacao');
      const h = inst && q(inst, ':scope > h3');
      return h ? h.textContent.replace(/\s+/g, ' ').trim().replace(/\.$/, '') : null;
    }
    const heads = item.panel.querySelectorAll('h3.production-title, h4.subcategory-title, app-projetos-pesquisa > h3');
    let found = null;
    for (const h of heads) {
      if (h.compareDocumentPosition(item.host) & Node.DOCUMENT_POSITION_FOLLOWING) found = h;
    }
    return found ? found.textContent.replace(/\s+/g, ' ').trim() : null;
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
  // Leitura dos arquivos e permissões
  // ══════════════════════════════════════════════════════════════════════════
  //
  // O navegador pede autorização para ler cada arquivo de novo a cada sessão.
  // Se o usuário indicar a pasta onde guarda os certificados ("pasta raiz"),
  // uma única autorização vale para todos os arquivos dentro dela.

  async function getRoot() {
    try { return await store.getMeta('root'); } catch (_) { return null; }
  }
  async function setRoot(dir) { await store.setMeta('root', dir); }

  async function pickRoot() {
    const dir = await window.showDirectoryPicker({ id: 'lattes-certificados-raiz', mode: 'read' });
    if (MODE === 'modern') await setRoot(dir);
    return dir;
  }

  async function fileFromRoot(root, handle) {
    let rel = null;
    try { rel = await root.resolve(handle); } catch (_) { rel = null; }
    if (!rel || !rel.length) return null;
    try {
      let d = root;
      for (const part of rel.slice(0, -1)) d = await d.getDirectoryHandle(part);
      const fh = await d.getFileHandle(rel[rel.length - 1]);
      return await fh.getFile();
    } catch (_) {
      return null;
    }
  }

  // interactive: pode abrir pedidos de autorização (exige clique recente do usuário)
  async function readFile(rec, { interactive = true } = {}) {
    const h = rec.handle;
    if (await h.queryPermission({ mode: 'read' }) === 'granted') return h.getFile();

    const root = MODE === 'modern' ? await getRoot() : null;
    if (root) {
      let p = await root.queryPermission({ mode: 'read' });
      if (p !== 'granted' && interactive) p = await root.requestPermission({ mode: 'read' });
      if (p === 'granted') {
        const f = await fileFromRoot(root, h);
        if (f) return f;
      }
    }
    if (!interactive) {
      const e = new Error('Sem permissão de leitura');
      e.name = 'NotAllowedError';
      throw e;
    }
    const p2 = await h.requestPermission({ mode: 'read' });
    if (p2 !== 'granted') {
      const e = new Error('Permissão negada');
      e.name = 'NotAllowedError';
      throw e;
    }
    return h.getFile();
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
        rec.label = labelOf(item).slice(0, 300);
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
    try {
      const file = await readFile(rec, { interactive: true });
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
        showToast(`“${rec.name}” não está mais no lugar de antes (foi movido, renomeado ou apagado). Use o lápis para escolher o arquivo de novo.`, { error: true, duration: 7000 });
      } else if (err && err.name === 'NotAllowedError') {
        showToast('Sem permissão para ler o arquivo. Clique de novo e escolha “Permitir”.', { error: true });
      } else {
        showToast(`Não foi possível abrir “${rec.name}”.`, { error: true });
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
    linkedin: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect class="lc-li-box" x="2.75" y="2.75" width="18.5" height="18.5" rx="4"/><path class="lc-li-glyph" d="M7.75 10.75v5.75M7.75 7.6v.05M11.25 16.5v-5.75m0 2.4c0-1.55 1.05-2.65 2.5-2.65s2.5 1.05 2.5 2.65v3.35"/></svg>',
    report: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>',
    book: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><line x1="9" y1="7" x2="16" y2="7"/><line x1="9" y1="11" x2="14" y2="11"/></svg>',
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

  // Assinatura do estado visual do item (anexo + LinkedIn): muda → redesenha
  function signature(key) {
    const rec = store.get(key);
    let s = rec ? 'a:' + rec.name : 'e';
    if (settings.linkedin) s += liFlags.has(key) ? '|li1' : '|li0';
    return s;
  }

  function makeGroup(item, sig) {
    const rec = store.get(item.key);
    const wrap = document.createElement('span');
    wrap.className = 'lc-wrap' + (rec ? ' lc-wrap--attached' : '') + (settings.linkedin ? ' lc-wrap--li' : '');
    wrap.dataset.lcKey = item.key;
    wrap.dataset.lcState = sig;

    const main = document.createElement('span');
    main.className = 'lc-main';
    if (rec) {
      // Lápis e X ficam numa mini barra flutuante (não empurra o texto no hover)
      const tools = document.createElement('span');
      tools.className = 'lc-tools';
      tools.append(
        makeButton('lc-btn--edit', 'pencil', 'Trocar arquivo', () => pickFile(item)),
        makeButton('lc-btn--remove', 'x', 'Remover anexo', () => removeAttachment(item.key)),
      );
      main.append(
        makeButton('lc-btn--attached', 'pdf', `Abrir comprovante: ${rec.name}`, () => openFile(item.key)),
        tools,
      );
    } else {
      main.append(makeButton('lc-btn--empty', 'clip', 'Anexar comprovante (PDF)', () => pickFile(item)));
    }
    wrap.append(main);

    if (settings.linkedin) {
      const on = liFlags.has(item.key);
      const li = makeButton('lc-btn--li' + (on ? ' is-on' : ''), 'linkedin',
        on ? 'Publicado no LinkedIn — clique para desmarcar' : 'Marcar como publicado no LinkedIn',
        () => toggleLinkedIn(item.key));
      li.setAttribute('aria-pressed', on ? 'true' : 'false');
      wrap.append(li);
    }
    return wrap;
  }

  function ownWrap(anchor) {
    for (let c = anchor.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1 && c.classList.contains('lc-wrap')) return c;
    }
    return null;
  }

  // Botão "Gerar relatório" na barra de ações do currículo
  function ensureToolbar() {
    if (MODE !== 'modern' || !currentCvId()) return;
    const bar = document.querySelector('.cv-topbar .anchors-actions, .anchors-actions');
    if (!bar || bar.querySelector('.lc-dossie-btn')) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lc-dossie-btn';
    b.title = 'Gerar relatório em PDF com os comprovantes';
    b.setAttribute('aria-label', 'Gerar relatório em PDF com os comprovantes');
    b.innerHTML = ICONS.report;
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (LC.openDossier) LC.openDossier();
    });
    bar.appendChild(b);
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

    ensureToolbar();
    const items = MODE === 'modern' ? findModernItems(panels) : findLegacyItems();
    for (const item of items) {
      const sig = signature(item.key);
      const existing = ownWrap(item.anchor);
      if (existing && existing.dataset.lcKey === item.key && existing.dataset.lcState === sig) continue;

      let wrap = wrapCache.get(item.key);
      if (!wrap || wrap.dataset.lcState !== sig) {
        wrap = makeGroup(item, sig);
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
  const OURS_SEL = '.lc-wrap, .lc-toast, .lc-overlay, .lc-banner, .lc-dossie-btn';
  const isOurNode = (n) => n.nodeType === 1 && n.matches(OURS_SEL);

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
    let outside = false;
    for (const r of records) {
      if (r.type === 'childList') {
        let added = false;
        for (const n of r.addedNodes) if (!isOurNode(n)) { added = true; break; }
        if (!added) continue; // só remoções (ou nossos próprios elementos)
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

      outside = true;
      // Conteúdo novo fora de uma seção: pode trazer seções inteiras
      if (r.type !== 'childList') continue;
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1 || isOurNode(n)) continue;
        if (n.matches(PANEL_SEL)) panels.add(n);
        else n.querySelectorAll(PANEL_SEL).forEach((p) => panels.add(p));
      }
    }
    if (panels.size) scan([...panels].filter((p) => p.isConnected));
    else if (outside && ready) ensureToolbar();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  // ══════════════════════════════════════════════════════════════════════════
  // Toast, janelas (modal) e avisos (banner) — usados também pelos módulos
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
    t.getBoundingClientRect(); // força o layout para a transição de entrada acontecer
    t.classList.add('lc-toast--visible');
    toastTimer = setTimeout(close, duration);
  }

  // Cria elementos: h('div.classe', { atributos }, ...filhos)
  function h(tag, attrs, ...children) {
    const [name, ...classes] = tag.split('.');
    const el = document.createElement(name || 'div');
    if (classes.length) el.className = classes.join(' ');
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'text') el.textContent = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'checked' || k === 'value' || k === 'disabled' || k === 'selected') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null && c !== false) el.append(c);
    return el;
  }

  function modal({ title, subtitle, onClose }) {
    const prevFocus = document.activeElement;
    const body = h('div.lc-modal__body');
    const foot = h('div.lc-modal__foot');
    const closeBtn = h('button.lc-modal__close', { type: 'button', 'aria-label': 'Fechar', html: ICONS.x });
    const titleEl = h('h2.lc-modal__title', { id: 'lc-modal-title', text: title });
    const sub = subtitle ? h('p.lc-modal__subtitle', { text: subtitle }) : null;
    const dialog = h('div.lc-modal', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'lc-modal-title' },
      h('div.lc-modal__head', null, h('div', null, titleEl, sub), closeBtn), body, foot);
    const overlay = h('div.lc-overlay', null, dialog);
    let busy = false;
    const api = {
      overlay, body, foot, dialog,
      setBusy(v) { busy = v; closeBtn.disabled = v; },
      setTitle(t) { titleEl.textContent = t; },
      close() {
        if (!overlay.isConnected) return;
        overlay.classList.remove('lc-overlay--visible');
        document.removeEventListener('keydown', onKey, true);
        setTimeout(() => overlay.remove(), 200);
        if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch (_) {}
        onClose && onClose();
      },
    };
    function onKey(e) {
      // num campo de busca preenchido, o Esc do navegador limpa o texto; só o próximo fecha
      if (e.target.type === 'search' && e.target.value) return;
      if (e.key === 'Escape' && !busy) { e.stopPropagation(); api.close(); }
    }
    closeBtn.addEventListener('click', () => { if (!busy) api.close(); });
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay && !busy) api.close(); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    overlay.getBoundingClientRect();
    overlay.classList.add('lc-overlay--visible');
    setTimeout(() => { const f = dialog.querySelector('input, select, textarea, button.lc-primary'); if (f) f.focus(); }, 60);
    return api;
  }

  function banner({ id, title, text, actions = [] }) {
    if (document.querySelector(`.lc-banner[data-id="${id}"]`)) return null;
    const el = h('div.lc-banner', { 'data-id': id, role: 'region', 'aria-label': title },
      h('div.lc-banner__icon', { html: ICONS.book }),
      h('div.lc-banner__content', null,
        h('strong.lc-banner__title', { text: title }),
        h('p.lc-banner__text', { text }),
        h('div.lc-banner__actions', null, actions.map((a) => h('button.' + (a.primary ? 'lc-primary' : 'lc-secondary'), {
          type: 'button', text: a.label, onclick: () => a.run(close),
        })))));
    function close() { el.classList.remove('lc-banner--visible'); setTimeout(() => el.remove(), 250); }
    document.body.appendChild(el);
    el.getBoundingClientRect();
    el.classList.add('lc-banner--visible');
    return { el, close };
  }

  // Expande todas as seções do currículo (necessário para o relatório e a migração)
  async function expandAllSections() {
    const closed = [...document.querySelectorAll('.accordion-header[aria-expanded="false"]')];
    if (closed.length) {
      const btn = document.querySelector('.expand-all-sections-btn');
      if (btn && /expandir/i.test(btn.textContent)) btn.click();
      else closed.forEach((hd) => hd.click());
    }
    // espera as seções terminarem de renderizar (contagem estável)
    let last = -1, stable = 0;
    for (let i = 0; i < 60 && stable < 4; i++) {
      await new Promise((r) => setTimeout(r, 120));
      const n = document.querySelectorAll(`${PANEL_SEL} *`).length;
      stable = n === last ? stable + 1 : 0;
      last = n;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Mensagens do popup da extensão
  // ══════════════════════════════════════════════════════════════════════════

  try {
    if (globalThis.chrome && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
        if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('lc:')) return;
        const cv = currentCvId();
        if (msg.type === 'lc:ping') {
          const attached = cv ? store.all().filter((r) => r.cv === cv).length : store.all().length;
          reply({ ok: true, mode: MODE, isCv: MODE === 'modern' && !!cv, attached, ready });
        } else if (msg.type === 'lc:dossie') {
          if (LC.openDossier) LC.openDossier();
          reply({ ok: !!LC.openDossier });
        } else if (msg.type === 'lc:migracao') {
          if (LC.openMigration) LC.openMigration();
          reply({ ok: !!LC.openMigration });
        }
      });
    }
  } catch (_) {}

  // ══════════════════════════════════════════════════════════════════════════
  // Interface compartilhada com os módulos (migracao.js, dossie/ui.js)
  // ══════════════════════════════════════════════════════════════════════════

  const LC = {
    MODE, store, ext, settings, ICONS, PANEL_SEL,
    rawText, labelOf, findModernItems, sectionTitle, groupOf, currentCvId, expandAllSections,
    readFile, getRoot, setRoot, pickRoot, fileFromRoot,
    scan, notifyOtherTabs, showToast, modal, banner, h,
    openDossier: null, openMigration: null,
    get ready() { return ready; },
    whenReady: null,
  };
  globalThis.LattesCert = LC;

  LC.whenReady = (async () => {
    try { await loadSettings(); } catch (err) { console.error('[Lattes Cert] Configurações:', err); }
    try {
      await store.loadAll();
    } catch (err) {
      console.error('[Lattes Cert] Falha ao abrir o banco de anexos:', err);
    }
    ready = true;
    scan();
  })();
})();
