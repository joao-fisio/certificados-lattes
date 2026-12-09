// Lattes Certificados — popup da extensão
(async function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const local = chrome.storage.local;

  // ── LinkedIn ──────────────────────────────────────────────────────────────
  const all = await local.get(null);
  const settings = all.settings || {};
  const liCount = Object.keys(all).filter((k) => k.startsWith('li:')).length;
  $('linkedin').checked = !!settings.linkedin;
  const showCount = (on) => {
    $('li-count').hidden = !on;
    $('li-count').textContent = `${liCount} atividade${liCount === 1 ? '' : 's'} marcada${liCount === 1 ? '' : 's'} como publicada${liCount === 1 ? '' : 's'}.`;
  };
  showCount(!!settings.linkedin);
  $('linkedin').addEventListener('change', async (e) => {
    const cur = (await local.get('settings')).settings || {};
    await local.set({ settings: { ...cur, linkedin: e.target.checked } });
    showCount(e.target.checked);
  });

  // ── Aba atual: é um currículo do Lattes novo? ─────────────────────────────
  let tab = null;
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch (_) {}
  let info = null;
  if (tab && tab.id != null) {
    try { info = await chrome.tabs.sendMessage(tab.id, { type: 'lc:ping' }); } catch (_) { info = null; }
  }

  const btn = $('dossie');
  if (info && info.isCv) {
    btn.disabled = false;
    btn.textContent = info.attached ? `Gerar relatório (${info.attached} comprovante${info.attached === 1 ? '' : 's'})` : 'Gerar relatório deste currículo';
    $('status').textContent = info.attached
      ? `${info.attached} comprovante${info.attached === 1 ? '' : 's'} neste currículo`
      : 'Nenhum comprovante anexado neste currículo ainda';
    btn.addEventListener('click', async () => {
      try { await chrome.tabs.sendMessage(tab.id, { type: 'lc:dossie' }); } catch (_) {}
      window.close();
    });
  } else if (info && info.mode === 'legacy') {
    btn.textContent = 'Disponível no currículo do novo Lattes';
  }

  // ── Migração da versão anterior ───────────────────────────────────────────
  const exp = all.v1export;
  const imp = all.v1import;
  if (exp && exp.items && exp.items.length) {
    $('mig').hidden = false;
    if (imp && imp.done) {
      const d = new Date(imp.at).toLocaleDateString('pt-BR');
      $('mig-text').textContent = `${imp.restored} comprovante(s) restaurado(s) em ${d}. Você pode refazer a restauração se precisar.`;
      $('mig-btn').textContent = 'Refazer a restauração';
    } else {
      $('mig-text').textContent = `${exp.items.length} comprovante(s) da versão antiga prontos para restaurar no seu currículo.`;
    }
    if (info && info.isCv) {
      $('mig-btn').hidden = false;
      $('mig-btn').addEventListener('click', async () => {
        try { await chrome.tabs.sendMessage(tab.id, { type: 'lc:migracao' }); } catch (_) {}
        window.close();
      });
    } else {
      $('mig-text').textContent += ' Abra o seu currículo no novo Lattes para continuar.';
    }
  }
})();
