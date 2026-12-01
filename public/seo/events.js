(() => {
  const destination = document.body.dataset.seoDestination;
  const allowed = new Set(['seo_tour_detail_click', 'seo_supplier_outbound_click']);
  function onClick(event) {
    if (event.type === 'auxclick' && event.button !== 1) return;
    const name = event.target?.closest?.('a[data-seo-event]')?.dataset.seoEvent;
    if (!allowed.has(name)) return;
    const payload = { destination };
    // Same integration surface as the React app. No collector or cookies here.
    try { (window.dataLayer ??= []).push({ event: name, ...payload }); } catch { /* optional collector */ }
    window.dispatchEvent(new CustomEvent('tour-analytics', { detail: { name, ...payload } }));
  }
  document.addEventListener('click', onClick);
  document.addEventListener('auxclick', onClick);
})();
