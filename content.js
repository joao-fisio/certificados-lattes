// Lattes Certificados — Content Script
// Seletores baseados na estrutura real do currículo público Lattes

(function () {
  'use strict';

  const IDB_NAME  = 'lattes_cert_idb';
  const IDB_STORE = 'handles';

  // ── IndexedDB ──────────────────────────────────────────────────────────────

  function openIDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = (e) => e.target.result.createObjectStore(IDB_STORE);
      req.onsuccess  = (e) => resolve(e.target.result);
      req.onerror    = (e) => reject(e.target.error);
    });
  }

  async function idbPut(itemId, handle, name) {
    const db = await openIDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({ handle, name }, itemId);
      tx.oncomplete = resolve;
      tx.onerror    = (e) => reject(e.target.error);
    });
  }

  async function idbGet(itemId) {
    const db = await openIDB();
    return new Promise((resolve, reject) => {
      const tx  = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(itemId);
      req.onsuccess = (e) => resolve(e.target.result || null);
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  async function idbGetAllKeys() {
    const db = await openIDB();
    return new Promise((resolve, reject) => {
      const tx  = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).getAllKeys();
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  // ── ID único por item ──────────────────────────────────────────────────────
  // Usa os primeiros 150 chars do texto normalizado como chave

  function makeId(el) {
    const raw = (el.innerText || el.textContent || '').trim();
    return raw.replace(/\s+/g, ' ').slice(0, 150).toLowerCase();
  }

  // ── Encontra os elementos de cada item ────────────────────────────────────
  //
  // Dois tipos de item no Lattes público:
  //
  // TIPO A — Formação acadêmica, Formação complementar, Atuação profissional,
  //           Projetos, Prêmios, etc.
  //   Estrutura: div.layout-cell.layout-cell-9 > div.layout-cell-pad-5
  //   (cada div.layout-cell-pad-5 é um item individual)
  //
  // TIPO B — Produções bibliográficas e Eventos (numerados)
  //   Estrutura: div.layout-cell.layout-cell-11
  //   (cada div é um item individual)

  function findItems() {
    const seen  = new Set();
    const items = [];

    // TIPO A
    document.querySelectorAll('.layout-cell.layout-cell-9 .layout-cell-pad-5').forEach((el) => {
      const txt = (el.innerText || '').trim();
      // Filtra linhas que são só URLs, IDs ou muito curtas (cabeçalhos)
      if (txt.length < 20) return;
      if (/^https?:\/\//.test(txt)) return;
      if (!seen.has(el)) { seen.add(el); items.push(el); }
    });

    // TIPO B
    document.querySelectorAll('.layout-cell.layout-cell-11').forEach((el) => {
      const txt = (el.innerText || '').trim();
      if (txt.length < 20) return;
      if (!seen.has(el)) { seen.add(el); items.push(el); }
    });

    return items;
  }

  // ── Abre arquivo em nova aba ───────────────────────────────────────────────

  async function openFile(itemId) {
    const record = await idbGet(itemId);
    if (!record) { showToast('Arquivo não encontrado. Reanexe.', true); return; }

    const { handle, name } = record;

    try {
      let perm = await handle.queryPermission({ mode: 'read' });
      if (perm !== 'granted') {
        perm = await handle.requestPermission({ mode: 'read' });
      }
      if (perm !== 'granted') { showToast('Permissão negada.', true); return; }

      const file = await handle.getFile();
      const url  = URL.createObjectURL(file);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      console.error('[Lattes Cert]', err);
      showToast(`Não foi possível abrir "${name}".`, true);
    }
  }

  // ── Remove anexo do IDB ───────────────────────────────────────────────────

  async function idbDelete(itemId) {
    const db = await openIDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(itemId);
      tx.oncomplete = resolve;
      tx.onerror    = (e) => reject(e.target.error);
    });
  }

  // ── Cria grupo de botões (pdf + lápis + x) ou só clipe ────────────────────

  function makeGroup(itemId, attached) {
    const wrap = document.createElement('span');
    wrap.className = 'lc-wrap';

    if (attached) {
      // Botão principal: abre o PDF
      const btnPdf = document.createElement('button');
      btnPdf.className  = 'lc-btn lc-btn--attached';
      btnPdf.title      = 'Abrir certificado';
      btnPdf.innerHTML  = iconPDF();
      btnPdf.addEventListener('click', async (e) => {
        e.preventDefault(); e.stopPropagation();
        await openFile(itemId);
      });

      // Botão lápis: troca o arquivo
      const btnEdit = document.createElement('button');
      btnEdit.className = 'lc-btn lc-btn--edit';
      btnEdit.title     = 'Trocar certificado';
      btnEdit.innerHTML = iconPencil();
      btnEdit.addEventListener('click', async (e) => {
        e.preventDefault(); e.stopPropagation();
        await pickFile(btnPdf, itemId, wrap);
      });

      // Botão X: remove o anexo
      const btnRemove = document.createElement('button');
      btnRemove.className = 'lc-btn lc-btn--remove';
      btnRemove.title     = 'Remover certificado';
      btnRemove.innerHTML = iconX();
      btnRemove.addEventListener('click', async (e) => {
        e.preventDefault(); e.stopPropagation();
        await idbDelete(itemId);
        // Reconstrói o grupo como vazio
        const newGroup = makeGroup(itemId, false);
        wrap.replaceWith(newGroup);
        showToast('Certificado removido.');
      });

      wrap.appendChild(btnPdf);
      wrap.appendChild(btnEdit);
      wrap.appendChild(btnRemove);
    } else {
      // Só o clipe
      const btnClip = document.createElement('button');
      btnClip.className = 'lc-btn lc-btn--empty';
      btnClip.title     = 'Anexar certificado PDF';
      btnClip.innerHTML = iconClip();
      btnClip.addEventListener('click', async (e) => {
        e.preventDefault(); e.stopPropagation();
        await pickFile(btnClip, itemId, wrap);
      });
      wrap.appendChild(btnClip);
    }

    return wrap;
  }

  // ── pickFile agora recebe o wrap para poder reconstituir o grupo ──────────

  async function pickFile(btnRef, itemId, wrap) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }],
        multiple: false,
      });

      const file = await handle.getFile();
      await idbPut(itemId, handle, file.name);

      // Substitui o grupo inteiro pelo grupo "attached"
      const newGroup = makeGroup(itemId, true);
      wrap.replaceWith(newGroup);

      showToast(`"${file.name}" anexado`);
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('[Lattes Cert]', err);
        showToast('Erro ao selecionar arquivo.', true);
      }
    }
  }

  // ── Injeção principal ──────────────────────────────────────────────────────

  async function inject() {
    const attachedIds = new Set(await idbGetAllKeys());
    const items = findItems();

    items.forEach((el) => {
      if (el.querySelector('.lc-wrap')) return; // já injetado

      const itemId = makeId(el);
      const group  = makeGroup(itemId, attachedIds.has(itemId));

      // Insere ao final do elemento, após o texto do título
      el.appendChild(group);
    });
  }

  // ── MutationObserver (Lattes expande seções via JS) ───────────────────────

  let debounce;
  new MutationObserver(() => {
    clearTimeout(debounce);
    debounce = setTimeout(inject, 200);
  }).observe(document.body, { childList: true, subtree: true });

  inject();

  // ── Ícones SVG ─────────────────────────────────────────────────────────────

  function iconClip() {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
      stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19
               a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>
    </svg>`;
  }

  function iconPDF() {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
      stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
      <polyline points="14 2 14 8 20 8"/>
      <line x1="16" y1="13" x2="8" y2="13"/>
      <line x1="16" y1="17" x2="8" y2="17"/>
      <polyline points="10 9 9 9 8 9"/>
    </svg>`;
  }

  function iconPencil() {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
      stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
    </svg>`;
  }

  function iconX() {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"
      stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
      <line x1="18" y1="6" x2="6" y2="18"/>
      <line x1="6" y1="6" x2="18" y2="18"/>
    </svg>`;
  }

  // ── Toast ──────────────────────────────────────────────────────────────────

  function showToast(msg, isError = false) {
    document.querySelector('.lc-toast')?.remove();
    const t = document.createElement('div');
    t.className = 'lc-toast' + (isError ? ' lc-toast--error' : '');
    t.textContent = msg;
    document.body.appendChild(t);
    requestAnimationFrame(() => t.classList.add('lc-toast--visible'));
    setTimeout(() => { t.classList.remove('lc-toast--visible'); setTimeout(() => t.remove(), 300); }, 3000);
  }

})();
