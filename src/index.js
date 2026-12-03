(async () => {
  // Prueba automática de la API administrativa de PawNest (fase 7.2).
  // Crea una categoría y un producto marcados como EJEMPLO, los modifica, los comprueba
  // en la tienda pública y al final los limpia. Pégalo en la consola del navegador (F12)
  // estando en https://pawnest.pawnest.workers.dev y con la sesión iniciada.
  const out = [];
  const t = (name, ok, detail = '') =>
    out.push({ prueba: name, resultado: ok ? 'OK' : 'FALLA', detalle: ok ? '' : String(detail).slice(0, 220) });

  const me = await fetch('/api/admin/me').then((r) => r.json()).catch(() => null);
  if (!me || !me.success) {
    console.error('Primero inicia sesión en /auth/login y luego vuelve a pegar este código.');
    return;
  }
  const csrf = me.csrf_token;
  const call = async (path, method = 'GET', body, withToken = true) => {
    const headers = { 'Content-Type': 'application/json' };
    if (withToken) headers['X-CSRF-Token'] = csrf;
    const r = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let j = null;
    try { j = await r.json(); } catch (e) {}
    return { s: r.status, j };
  };

  const slug = 'ejemplo-prueba-' + Date.now().toString(36);
  const today = new Date().toISOString().slice(0, 10);
  let productId = null;
  let categoryCreated = false;

  try {
    // 1. Categorías
    let r = await call('/api/admin/categories');
    t('Listar categorías (6 existentes)', r.s === 200 && r.j.categories.length >= 6, r.s);

    r = await call('/api/admin/categories', 'POST', {
      name_en: 'EXAMPLE test category', name_es: 'EJEMPLO categoría de prueba',
      slug, is_active: false, display_order: 999
    });
    categoryCreated = r.s === 201;
    t('Crear categoría de prueba (inactiva, oculta al público)', r.s === 201, JSON.stringify(r.j));
    if (!categoryCreated) throw new Error('No se pudo crear la categoría');

    r = await call('/api/admin/categories', 'POST', { name_en: 'x', name_es: 'x', slug });
    t('Slug repetido es rechazado (409)', r.s === 409, r.s);

    r = await fetch('/api/categories').then((x) => x.json());
    t('La categoría inactiva NO aparece en la tienda pública', !r.categories.some((c) => c.slug === slug), '');

    // 2. Productos: borrador
    r = await call('/api/admin/products', 'POST', { name_en: 'EXAMPLE product', category_id: slug });
    t('Crear borrador incompleto', r.s === 201 && r.j.product.status === 'draft', JSON.stringify(r.j));
    if (r.s !== 201) throw new Error('No se pudo crear el producto');
    productId = r.j.product.id;

    r = await fetch('/api/products/' + productId);
    t('El borrador NO es visible en la tienda pública (404)', r.status === 404, r.status);

    r = await call('/api/admin/products/' + productId, 'PUT', { status: 'published' });
    t('Publicar incompleto es rechazado (400) y dice qué falta', r.s === 400 && r.j.error.fields.length > 0, JSON.stringify(r.j));

    r = await call('/api/admin/products/' + productId, 'PUT', { affiliate_url: 'http://inseguro.example' });
    t('Enlace sin https es rechazado (400)', r.s === 400, r.s);
    r = await call('/api/admin/products/' + productId, 'PUT', { affiliate_url: 'javascript:alert(1)' });
    t('Enlace javascript: es rechazado (400)', r.s === 400, r.s);

    // 3. Publicar completo
    r = await call('/api/admin/products/' + productId, 'PUT', {
      name_en: 'EXAMPLE product', name_es: 'EJEMPLO producto',
      short_description_en: 'Example short text', short_description_es: 'Texto breve de ejemplo',
      description_en: 'Example full description', description_es: 'Descripción completa de ejemplo',
      species: ['dog', 'cat'], price_cents: 1999, price_segment: 'budget', price_checked_at: today,
      retailer_name: 'EJEMPLO tienda', affiliate_url: 'https://example.com/ejemplo',
      is_featured: true, status: 'published'
    });
    t('Completar y publicar el producto', r.s === 200 && r.j.product.status === 'published', JSON.stringify(r.j));

    // 4. Tienda pública
    r = await fetch('/api/products/' + productId + '?lang=es').then((x) => x.json());
    t('TIENDA: la ficha aparece en español al instante', r.success && r.product.name === 'EJEMPLO producto' && r.product.price_cents === 1999, JSON.stringify(r));
    r = await fetch('/api/products?species=cat&limit=60').then((x) => x.json());
    t('TIENDA: aparece en el filtro de gatos', r.products.some((p) => p.id === productId), '');
    r = await fetch('/api/products?species=dog&limit=60').then((x) => x.json());
    t('TIENDA: aparece en el filtro de perros', r.products.some((p) => p.id === productId), '');
    r = await fetch('/api/products?featured=1').then((x) => x.json());
    t('TIENDA: aparece entre los destacados', r.products.some((p) => p.id === productId), '');
    r = await fetch('/api/products?q=EJEMPLO&lang=es').then((x) => x.json());
    t('TIENDA: la búsqueda lo encuentra', r.products.some((p) => p.id === productId), '');

    // 5. Prueba fundamental: editar y ver el cambio sin publicar código
    r = await call('/api/admin/products/' + productId, 'PUT', { price_cents: 2599 });
    t('Cambiar el precio', r.s === 200 && r.j.product.price_cents === 2599, JSON.stringify(r.j));
    r = await fetch('/api/products/' + productId).then((x) => x.json());
    t('TIENDA: el nuevo precio se ve al instante (sin redeploy)', r.product && r.product.price_cents === 2599, JSON.stringify(r));

    // 6. Categoría con productos no se borra
    r = await call('/api/admin/categories/' + slug, 'DELETE');
    t('No se puede borrar una categoría con productos (409)', r.s === 409, r.s);

    // 7. Eliminar y restaurar
    r = await call('/api/admin/products/' + productId, 'DELETE');
    t('Eliminar el producto (eliminación lógica)', r.s === 200 && !!r.j.product.deleted_at, JSON.stringify(r.j));
    r = await fetch('/api/products/' + productId);
    t('TIENDA: el eliminado ya no se ve (404)', r.status === 404, r.status);
    r = await call('/api/admin/products?deleted=1');
    t('PANEL: aparece en la lista de eliminados', r.s === 200 && r.j.products.some((p) => p.id === productId), r.s);
    r = await call('/api/admin/products/' + productId + '/restore', 'POST');
    t('Restaurar: vuelve como BORRADOR, no publicado', r.s === 200 && r.j.product.status === 'draft', JSON.stringify(r.j));
    r = await fetch('/api/products/' + productId);
    t('TIENDA: el restaurado sigue oculto hasta publicarlo (404)', r.status === 404, r.status);

    // 8. Seguridad
    r = await call('/api/admin/products', 'POST', { name_en: 'sin token' }, false);
    t('SEGURIDAD: una escritura sin token CSRF es rechazada (403)', r.s === 403, r.s);
    r = await fetch('/api/admin/products', { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: '{"name_en":"sin sesion"}' });
    t('SEGURIDAD: una escritura sin sesión es rechazada (401)', r.status === 401, r.status);
  } catch (e) {
    t('La prueba se interrumpió', false, e.message);
  } finally {
    // Limpieza: deja el producto como borrador sin categoría, borra la categoría y elimina el producto.
    try {
      if (productId) await call('/api/admin/products/' + productId, 'PUT', { status: 'draft', category_id: null });
      if (categoryCreated) {
        const d = await call('/api/admin/categories/' + slug, 'DELETE');
        t('Limpieza: categoría de prueba borrada', d.s === 200, d.s);
      }
      if (productId) await call('/api/admin/products/' + productId, 'DELETE');
    } catch (e) {
      t('Limpieza', false, e.message);
    }
    const pub = await fetch('/api/categories').then((x) => x.json()).catch(() => null);
    t('Final: la tienda sigue mostrando 6 categorías', !!pub && pub.categories.length === 6, JSON.stringify(pub));
    console.table(out);
    const bad = out.filter((x) => x.resultado === 'FALLA').length;
    console.log(bad === 0 ? 'TODO OK (' + out.length + ' pruebas)' : bad + ' DE ' + out.length + ' PRUEBAS FALLARON: envíame la tabla.');
  }
})();
