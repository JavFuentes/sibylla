// social.js — Fase social de Sibylla: votos, conteos agregados y comentarios.
//
// Isla progresiva: si Firebase/gstatic falla, no se añade body.social-on y el
// sitio permanece como estático. Los datos de build viajan en JSON inline del
// HTML para que este módulo sea cacheable.

const SDK = '10.12.0';
const G = `https://www.gstatic.com/firebasejs/${SDK}`;
const LEIDAS_KEY = 'sibylla_leidas';
const LEIDAS_MAX = 500;
const COMMENTS_PAGE = 20;
// Ventana durante la cual una tarjeta conserva su conteo optimista tras un voto
// o comentario propio, para no parpadear mientras la Cloud Function confirma.
const CONTEOS_HOLD_MS = 5000;
// Tope de texto por comentario (reglas firestore: texto.size() <= 240).
const COMENTARIO_MAX = 240;
// Tope diario de comentarios por cuenta (UTC). Coincide con limiteComentariosDia()
// de firestore.rules. Cuando existan cuentas premium (custom claim 'premium') el
// servidor sube el suyo; aquí queda el valor por defecto (no premium).
const LIMITE_COMENTARIOS_DIA = 5;
// Cooldown de votos (tarjetas y comentarios) — espeja duration.value(5,'s') —
// con un margen, porque la hora que manda es la del servidor.
const TURNO_VOTO_MS = 5000 + 600;
// «Me gusta» dados sin cuenta que esperan su turno para pasar a la cuenta con
// la que se entró: {uid, tarjetas}. Ver entrarYTraspasar().
const TRASPASO_KEY = 'sibylla_traspaso';
// Nombres reservados y con enlace, siempre en minúsculas: idénticos a
// nombreReservado() y nombreConEnlace() de firestore.rules, que son las que
// mandan. Aquí sirven para avisar antes de intentar.
const NOMBRE_RESERVADO = /s[^a-z]*(i|1|[^\x00-\x7f])[^a-z]*b[^a-z]*(y|[^\x00-\x7f])[^a-z]*l[^a-z]*(l[^a-z]*)?(a|4|[^\x00-\x7f])|(^|[^a-z])(admin|moderador|oficial|soporte)/;
const NOMBRE_CON_ENLACE = /https?:|www\.|\.(com|cl|net|org)\b/;
// Debounce del refresco de comentarios en vivo (Fase B) por tarjeta.
const REFRESCO_DEBOUNCE_MS = 1000;

function readJson(id) {
  const el = document.getElementById(id);
  if (!el) return null;
  try { return JSON.parse(el.textContent || 'null'); } catch (e) { return null; }
}

const ERR_MAP = {
  'auth/invalid-email': 'auth_err_invalid_email',
  'auth/invalid-credential': 'auth_err_wrong',
  'auth/wrong-password': 'auth_err_wrong',
  'auth/user-not-found': 'auth_err_wrong',
  'auth/missing-password': 'auth_err_wrong',
  'auth/invalid-login-credentials': 'auth_err_wrong',
  'auth/email-already-in-use': 'auth_err_email_in_use',
  'auth/weak-password': 'auth_err_weak_password',
  'auth/popup-blocked': 'auth_err_popup',
  'auth/network-request-failed': 'auth_err_network',
  'auth/too-many-requests': 'auth_err_too_many',
  'auth/unauthorized-domain': 'auth_err_popup',
};
function mapearError(code, TXT) {
  if (code === 'auth/popup-closed-by-user') return null;
  const key = ERR_MAP[code] || 'auth_err_generic';
  return TXT[key] || TXT.auth_err_generic;
}

(async () => {
  'use strict';

  const DATA = readJson('social-i18n');
  if (!DATA || !DATA.config || !DATA.texts) return;
  const TXT = DATA.texts;

  let auth, db, appApi, authApi, fsApi;
  try {
    const appMod = await import(`${G}/firebase-app.js`);
    const authMod = await import(`${G}/firebase-auth.js`);
    const fsMod = await import(`${G}/firebase-firestore.js`);
    appApi = appMod;
    authApi = authMod;
    fsApi = fsMod;
    const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(DATA.config);
    auth = authMod.getAuth(app);
    db = fsMod.getFirestore(app);

    if (DATA.config.appCheckSiteKey) {
      try {
        const acMod = await import(`${G}/firebase-app-check.js`);
        acMod.initializeAppCheck(app, {
          provider: new acMod.ReCaptchaV3Provider(DATA.config.appCheckSiteKey),
          isTokenAutoRefreshEnabled: true,
        });
      } catch (e) {
        console.warn('[sibylla/social] App Check no disponible:', e);
      }
    }
  } catch (e) {
    console.warn('[sibylla/social] Firebase no disponible:', e);
    return;
  }
  document.body.classList.add('social-on');

  const Leidas = (() => {
    let store = {};
    try { store = JSON.parse(localStorage.getItem(LEIDAS_KEY) || '{}') || {}; } catch (e) { store = {}; }
    return {
      has(id) { return !!store[id]; },
      mark(id) {
        if (store[id]) return;
        store[id] = 1;
        const keys = Object.keys(store);
        for (let i = 0; i < keys.length - LEIDAS_MAX; i++) delete store[keys[i]];
        try { localStorage.setItem(LEIDAS_KEY, JSON.stringify(store)); } catch (e) {}
      },
    };
  })();

  // La cuenta con la que se entró. Con una sesión anónima siguen en null: para
  // comentar, reportar o recibir el boletín, es como no haber entrado.
  let uid = null;
  let currentUser = null;
  // Sesión anónima de quien dio un «me gusta» sin cuenta, o null.
  let anonimo = null;
  const miVoto = new Map();
  const miVotoComentario = new Map();
  const comentariosVotosCargados = new Set();
  const conteos = new Map();
  const holdHasta = new Map();
  const enVuelo = new Set();
  const enVueloComentario = new Set();
  const commentState = new Map();
  const refrescoTimers = new Map();
  let yaReordenado = false;
  let registroReciente = false;
  // ¿La sesión tiene el custom claim `oficial` (functions/oficial.js)?
  let cuentaOficial = false;

  // Cache del contador diario de comentarios del usuario actual ({dia, hoy} o
  // null). Se carga bajo demanda al abrir el primer formulario (1 lectura a
  // users/{uid}) y se incrementa en cliente tras cada comentario exitoso. El
  // servidor (firestore.rules) es fuente de verdad: ante cualquier discrepancia
  // el permission-denied fuerza una relecura.
  let misComentarios = null;
  let misComentariosPromise = null;

  // Índice de día UTC como entero YYYYMMDD. Coincide con diaUtc() de
  // firestore.rules (request.time.year()*10000 + month()*100 + day(), en UTC):
  // el contador diario se reinicia a la misma medianoche UTC en ambos lados.
  function diaUtcLocal() {
    const d = new Date();
    return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
  }

  function cssId(id) { return (window.CSS && CSS.escape) ? CSS.escape(id) : id; }
  function cardIdDe(carta) { return carta && carta.id && carta.id.startsWith('n-') ? carta.id : null; }
  function norm(v) {
    v = v || {};
    const l = Math.max(0, Number(v.l != null ? v.l : (v.likes || 0)) || 0);
    return {
      l,
      d: Math.max(0, Number(v.d != null ? v.d : (v.dislikes || 0)) || 0),
      c: Math.max(0, Number(v.c != null ? v.c : (v.comments || 0)) || 0),
      la: Math.min(l, Math.max(0, Number(v.la) || 0)), // parte de `l` dada sin cuenta
    };
  }
  // «Me gusta» sin cuenta +1, con cuenta +3, «no me gusta» -3, comentario +5.
  // Debe coincidir con _puntaje_social_card() de sibylla/web.py.
  function score(v) { v = norm(v); return v.la + 3 * (v.l - v.la) - 3 * v.d + 5 * v.c; }
  // El cero no se escribe: sin votos ni comentarios queda sólo el icono (el CSS
  // saca del flujo el contador vacío). El número aparece desde el primero.
  function textoConteo(n) { return n > 0 ? String(n) : ''; }
  function format(tpl, vals) {
    return String(tpl || '').replace(/\{(\w+)\}/g, (_m, k) => vals[k] != null ? String(vals[k]) : '');
  }

  function nombreReservado(nombre) { return NOMBRE_RESERVADO.test(String(nombre || '').toLowerCase()); }
  // Por qué un nombre no puede firmar comentarios, o null si puede. Espeja
  // firmaValida() de firestore.rules.
  function problemaNombre(nombre) {
    const n = String(nombre || '');
    if (n.trim().length < 2 || n.length > 40 || NOMBRE_CON_ENLACE.test(n.toLowerCase())) return TXT.social_nick_error;
    if (nombreReservado(n) && !cuentaOficial) return TXT.social_nick_reserved;
    return null;
  }
  // Firma de un comentario propio: el nombre reservado va siempre con insignia.
  function firma() {
    const autor = currentUser.displayName;
    return nombreReservado(autor) ? { autor, oficial: true } : { autor };
  }

  function todosCardIds() {
    return Array.prototype.map.call(document.querySelectorAll('.soc-grupo[data-card]'), (g) => g.getAttribute('data-card'));
  }
  function setConteosBulk(raw) {
    const vals = raw || {};
    todosCardIds().forEach((id) => conteos.set(id, norm(vals[id])));
  }
  function pintarConteo(cardId, val) {
    if (val) conteos.set(cardId, norm(val));
    const cur = conteos.get(cardId) || norm();
    const grupo = document.querySelector(`.soc-grupo[data-card="${cssId(cardId)}"]`);
    if (!grupo) return;
    const lk = grupo.querySelector('[data-num="like"]');
    const dk = grupo.querySelector('[data-num="dislike"]');
    const ck = grupo.querySelector('[data-num="comments"]');
    if (lk) lk.textContent = textoConteo(cur.l);
    if (dk) dk.textContent = textoConteo(cur.d);
    if (ck) ck.textContent = textoConteo(cur.c);
    const cb = grupo.querySelector('.soc-com');
    if (cb) cb.setAttribute('aria-label', format(TXT.social_comment_count_aria || TXT.social_comments, { n: cur.c }));
  }
  function pintarTodos() { todosCardIds().forEach((id) => pintarConteo(id)); }

  const horneados = readJson('social-conteos') || {};
  setConteosBulk(horneados);
  pintarTodos();

  let unsubConteos = null;
  let primeraInstantanea = true;

  // Aplica una foto del documento agregado. No pisa las tarjetas con un voto o
  // comentario propio aún «en hold»: durante CONTEOS_HOLD_MS conservan su valor
  // optimista, así se evita el parpadeo mientras la Cloud Function recalcula y
  // confirma el conteo real. El resto se refresca al instante.
  function aplicarInstantanea(raw) {
    const vals = raw || {};
    const ahora = Date.now();
    todosCardIds().forEach((id) => {
      const hold = holdHasta.get(id);
      if (hold && hold > ahora) return;
      if (hold) holdHasta.delete(id);
      const previo = conteos.get(id);
      const nuevo = norm(vals[id]);
      conteos.set(id, nuevo);
      pintarConteo(id);
      // Fase B: si el conteo de comentarios subió y hay panel abierto, refrescar
      // comentarios en vivo (debounce por tarjeta). En hold no se refresca para
      // no competir con el conteo optimista del propio comentario.
      if (previo && nuevo.c > previo.c) programarRefresco(id);
    });
  }

  // ----- Fase B: reactividad sin listeners nuevos -----
  // El listener existente de agregados/conteos ya entrega en vivo el conteo c
  // de cada tarjeta; un c que sube es la señal de "hay comentario/respuesta
  // nueva" (las respuestas también mueven c). Si el panel de esa tarjeta está
  // abierto, se hace UNA query pequeña (índice card+oculto+ts DESC) para traer
  // lo nuevo. Cero listeners adicionales; solo con pestaña visible.
  function actualizarMaxTs(st, ts) {
    if (!ts) return;
    if (!st.maxTs) { st.maxTs = ts; return; }
    try {
      const a = ts.toMillis ? ts.toMillis() : (ts instanceof Date ? ts.getTime() : null);
      const b = st.maxTs.toMillis ? st.maxTs.toMillis() : (st.maxTs instanceof Date ? st.maxTs.getTime() : null);
      if (a != null && b != null && a > b) st.maxTs = ts;
    } catch (_e) { /* ts no comparable: ignorar */ }
  }

  function programarRefresco(cardId) {
    if (refrescoTimers.has(cardId)) return;
    refrescoTimers.set(cardId, setTimeout(() => {
      refrescoTimers.delete(cardId);
      const carta = document.getElementById(cardId);
      if (!carta) return;
      const panel = carta.querySelector('.comentarios-panel:not([hidden])');
      if (panel) refrescarComentarios(panel, cardId);
    }, REFRESCO_DEBOUNCE_MS));
  }

  // Una sola query por refresco: comments where card==cardId, oculto==false,
  // orderBy ts desc, endBefore(maxTs) → docs con ts > cursor (los nuevos).
  // Usa el índice existente card+oculto+ts DESC (sin índice nuevo).
  async function refrescarComentarios(panel, cardId) {
    const st = commentState.get(cardId);
    if (!st || !st.loaded) return; // sin primera carga no hay nada que refrescar
    // Cursor = mayor ts visto en el panel (raíces + respuestas). Si el panel no
    // tiene docs todavía, arrancar con la hora local menos un margen (cubre el
    // desfase de reloj y el dedup absorbe los solapes).
    const cursor = st.maxTs || fsApi.Timestamp.fromMillis(Date.now() - 60000);
    try {
      const snap = await fsApi.getDocs(fsApi.query(
        fsApi.collection(db, 'comments'),
        fsApi.where('card', '==', cardId),
        fsApi.where('oculto', '==', false),
        fsApi.orderBy('ts', 'desc'),
        fsApi.endBefore(cursor),
      ));
      if (snap.empty) return;
      snap.forEach((d) => {
        const data = d.data();
        actualizarMaxTs(st, data.ts);
        // Dedup: ignorar lo ya renderizado (cubre el render optimista propio y
        // cualquier solape de cursor).
        if (panel.querySelector(`.comentario[data-comment="${cssId(d.id)}"]`)) return;
        despacharComentarioNuevo(panel, d.id, data);
      });
    } catch (e) {
      console.warn('[sibylla/social] refresco en vivo:', (e && e.code) || e);
    }
  }

  function despacharComentarioNuevo(panel, docId, data) {
    const parent = typeof data.parent === 'string' ? data.parent : null;
    if (!parent) {
      // Nueva raíz: prepend con realce.
      const item = renderComentario(panel, docId, data, true);
      if (item) item.classList.add('comentario-nuevo');
      return;
    }
    const root = panel.querySelector(`.comentario[data-comment="${cssId(parent)}"]`);
    if (!root) return; // raíz no cargada en este panel: ignorar
    const toggle = root.querySelector(':scope > .comentario-rama > .comentario-respuestas-toggle');
    const hiloAbierto = toggle && toggle.getAttribute('aria-expanded') === 'true';
    if (hiloAbierto) {
      const respuestas = root.querySelector(':scope > .comentario-rama > .comentario-respuestas');
      if (respuestas) {
        respuestas.hidden = false;
        const item = construirComentario(panel, docId, data);
        item.classList.add('comentario-nuevo');
        respuestas.appendChild(item);
      }
      // El contador del toggle también sube con el hilo abierto: si el usuario
      // colapsa después, el «Ver respuestas (N)» ya queda al día.
      root.dataset.respuestas = String((Number(root.dataset.respuestas || 0) || 0) + 1);
      syncBotonRespuestas(root);
    } else {
      // Hilo colapsado: subir el contador del botón "Ver respuestas (N)" en
      // vivo; al expandir, cargarRespuestas trae el contenido.
      root.dataset.respuestas = String((Number(root.dataset.respuestas || 0) || 0) + 1);
      syncBotonRespuestas(root);
    }
  }

  function suscribirConteos() {
    if (unsubConteos) return;
    // Tope de 2 s para el reorden: si la primera foto tarda (red lenta), los
    // números sí se refrescan pero NO se reordena — nunca mover tarjetas cuando
    // el usuario ya está leyendo. Las fotos siguientes solo actualizan conteos.
    const inicio = Date.now();
    try {
      unsubConteos = fsApi.onSnapshot(
        fsApi.doc(db, 'agregados', 'conteos'),
        (snap) => {
          aplicarInstantanea(snap.exists() ? (snap.data() || {}) : {});
          if (primeraInstantanea) {
            primeraInstantanea = false;
            if (Date.now() - inicio <= 2000) reordenarSiHaceFalta();
          }
        },
        (e) => { console.warn('[sibylla/social] conteos en vivo:', (e && e.code) || e); }
      );
    } catch (e) {
      console.warn('[sibylla/social] no se pudo suscribir a conteos:', e);
    }
  }

  function desuscribirConteos() {
    if (!unsubConteos) return;
    try { unsubConteos(); } catch (e) {}
    unsubConteos = null;
  }

  function modoAleatorioActivo() {
    const feed = document.getElementById('feed');
    const cont = document.getElementById('secciones');
    return document.body.classList.contains('modo-aleatorio') || (feed && !feed.hidden) || (cont && cont.style.display === 'none');
  }
  function bloqueDatos() {
    return Array.prototype.map.call(document.querySelectorAll('#secciones .bloque'), (bloque) => {
      const rej = bloque.querySelector('.rejilla');
      const cards = rej ? Array.prototype.slice.call(rej.querySelectorAll('.carta')) : [];
      return { bloque, rej, cards, visibles: cards.filter((c) => c.style.display !== 'none').length };
    });
  }
  function needsReorder(datos) {
    return datos.some((d) => {
      const orden = d.cards.slice().sort((a, b) => score(conteos.get(b.id)) - score(conteos.get(a.id)));
      return orden.some((c, i) => c !== d.cards[i]);
    });
  }
  function crearVelo() {
    const cont = document.getElementById('secciones');
    if (!cont) return null;
    const velo = document.createElement('div');
    velo.className = 'social-velo';
    velo.setAttribute('role', 'status');
    const glifo = document.createElement('span');
    glifo.className = 'social-velo-glifo';
    glifo.textContent = '✶';
    const txt = document.createElement('span');
    txt.textContent = TXT.social_orden_cargando || '';
    velo.appendChild(glifo);
    velo.appendChild(txt);
    cont.appendChild(velo);
    return velo;
  }
  function aplicarReorden(datos) {
    datos.forEach((d) => {
      if (!d.rej) return;
      const orden = d.cards.slice().sort((a, b) => score(conteos.get(b.id)) - score(conteos.get(a.id)));
      orden.forEach((c, i) => { c.style.display = i < d.visibles ? '' : 'none'; d.rej.appendChild(c); });
      const val = d.bloque.querySelector('.card-ctrl-val');
      if (val) val.textContent = String(d.visibles);
    });
    if (window.SibyllaSocialRefreshHomes) window.SibyllaSocialRefreshHomes();
  }
  async function reordenarSiHaceFalta() {
    if (yaReordenado || modoAleatorioActivo()) return;
    yaReordenado = true;
    const started = Date.now();
    const datos = bloqueDatos();
    if (!needsReorder(datos)) return;
    const velo = crearVelo();
    aplicarReorden(datos);
    const wait = Math.max(0, 300 - (Date.now() - started));
    setTimeout(() => {
      if (!velo) return;
      velo.classList.add('is-out');
      setTimeout(() => velo.remove(), 220);
    }, wait);
  }

  // La suscripción en vivo solo existe con la pestaña visible: al ocultarla se
  // corta (no gastar lecturas de fondo) y al volver se reengancha con la foto
  // actual del documento agregado.
  function gestionVisibilidadConteos() {
    if (document.visibilityState === 'visible') suscribirConteos();
    else desuscribirConteos();
  }
  document.addEventListener('visibilitychange', gestionVisibilidadConteos);
  gestionVisibilidadConteos();

  function desbloquearGrupo(grupo) {
    grupo.querySelectorAll('.soc-btn.is-locked').forEach((b) => {
      b.classList.remove('is-locked');
      b.removeAttribute('title');
    });
  }
  function marcarLeida(carta) {
    const cardId = cardIdDe(carta);
    if (!cardId) return;
    Leidas.mark(cardId);
    const grupo = carta.querySelector('.soc-grupo');
    if (grupo) desbloquearGrupo(grupo);
  }
  // El reproductor de Divulgación sustituye la miniatura en el mismo clic.
  // Su evento explícito evita depender de un target que ya fue retirado del DOM.
  document.addEventListener('sibylla:contenido-visto', (e) => {
    marcarLeida(e.target.closest('.carta'));
  });
  document.addEventListener('click', (e) => {
    const accion = e.target.closest('.btn-resumen, .btn-original, h3 a, .carta-img');
    if (!accion) return;
    marcarLeida(accion.closest('.carta'));
  });
  document.querySelectorAll('.carta').forEach((carta) => {
    const cardId = cardIdDe(carta);
    if (cardId && carta.dataset.contenidoVisto === 'true') Leidas.mark(cardId);
    if (cardId && Leidas.has(cardId)) {
      const grupo = carta.querySelector('.soc-grupo');
      if (grupo) desbloquearGrupo(grupo);
    }
  });

  function pintarVotoPropio(grupo, v) {
    const lk = grupo.querySelector('.soc-like');
    const dk = grupo.querySelector('.soc-dislike');
    if (lk) lk.setAttribute('aria-pressed', String(v === 1));
    if (dk) dk.setAttribute('aria-pressed', String(v === -1));
  }
  function pintarMisVotos() {
    document.querySelectorAll('.soc-grupo').forEach((g) => {
      const cardId = g.getAttribute('data-card');
      if (!enVuelo.has(cardId)) pintarVotoPropio(g, miVoto.get(cardId));
    });
  }

  // Quién vota: la sesión que haya o, si no hay ninguna, una anónima. Nace aquí,
  // con el primer «me gusta», y nunca al cargar la página: quien sólo lee no
  // recibe ningún identificador.
  let creandoAnonimo = null;
  async function votante() {
    await auth.authStateReady();
    if (auth.currentUser) return auth.currentUser;
    if (!creandoAnonimo) {
      creandoAnonimo = authApi.signInAnonymously(auth).finally(() => { creandoAnonimo = null; });
    }
    return (await creandoAnonimo).user;
  }

  const pausa = (ms) => new Promise((listo) => { setTimeout(listo, Math.max(0, ms)); });
  let ultimoVotoMs = 0;
  let traspasando = false;
  // Mientras el traspaso escribe en segundo plano, el voto del lector espera su
  // turno en vez de chocar con el cooldown de las reglas.
  async function turnoDeVoto() {
    if (traspasando) await pausa(ultimoVotoMs + TURNO_VOTO_MS - Date.now());
  }

  // Escribe un voto de tarjeta: con cuenta, en `votes`; sin ella, en
  // `votosAnonimos`, que sólo guarda «me gusta» y por eso no lleva `value`.
  // Va en batch con users/{uid}: lastVoteAt es el cooldown de 5 s (tarjetas y
  // comentarios) y `ultimoVoto`, la marca por id con la que las reglas aceptan
  // una sola escritura limitada por batch. Quitar un voto no lleva nada de esto:
  // no crea contenido, y al toggle-off/on rápido lo frena el gate del create.
  async function guardarVoto(user, cardId, value) {
    const id = `${cardId}_${user.uid}`;
    const ts = fsApi.serverTimestamp();
    const batch = fsApi.writeBatch(db);
    if (user.isAnonymous) batch.set(fsApi.doc(db, 'votosAnonimos', id), { card: cardId, uid: user.uid, ts });
    else batch.set(fsApi.doc(db, 'votes', id), { card: cardId, uid: user.uid, value, ts });
    batch.set(fsApi.doc(db, 'users', user.uid), { lastVoteAt: ts, ultimoVoto: id }, { merge: true });
    await batch.commit();
    ultimoVotoMs = Date.now();
  }

  async function votar(btn) {
    const grupo = btn.closest('.soc-grupo');
    if (!grupo) return;
    const cardId = grupo.getAttribute('data-card');
    const value = Number(btn.getAttribute('data-vote'));
    if (!cardId || (value !== 1 && value !== -1)) return;
    if (btn.classList.contains('is-locked')) return;
    // El «me gusta» no pide cuenta; el «no me gusta», sí.
    if (!uid && value === -1) { abrirAuth('dislike'); return; }
    if (enVuelo.has(cardId)) return;
    enVuelo.add(cardId);

    const previo = miVoto.get(cardId);
    const nuevo = previo === value ? 0 : value;
    // Un «me gusta» en cola de traspaso se ve marcado, pero el servidor aún no
    // lo tiene: ni se descuenta ni hay nada que borrar.
    const enCola = enTraspaso(cardId);
    const base = norm(conteos.get(cardId));
    const proy = norm(base);
    if (!enCola && previo === 1) { proy.l--; if (!uid) proy.la--; } else if (previo === -1) proy.d--;
    if (nuevo === 1) { proy.l++; if (!uid) proy.la++; } else if (nuevo === -1) proy.d++;
    pintarVotoPropio(grupo, nuevo);
    pintarConteo(cardId, proy);
    holdHasta.set(cardId, Date.now() + CONTEOS_HOLD_MS);
    const deshacer = () => {
      holdHasta.delete(cardId);
      pintarVotoPropio(grupo, miVoto.get(cardId));
      pintarConteo(cardId, base);
    };

    try {
      if (nuevo === 0 && enCola) {
        miVoto.delete(cardId);
      } else {
        let user;
        try { user = await votante(); } catch (e) {
          if (e && e.code === 'auth/network-request-failed') throw e;
          // Sin sesiones anónimas (p. ej. el proveedor apagado en la consola),
          // votar vuelve a pedir cuenta.
          console.warn('[sibylla/social] voto sin cuenta:', (e && e.code) || e);
          deshacer();
          abrirAuth('vote');
          return;
        }
        if (nuevo === 0) {
          await fsApi.deleteDoc(fsApi.doc(db, user.isAnonymous ? 'votosAnonimos' : 'votes', `${cardId}_${user.uid}`));
          miVoto.delete(cardId);
        } else {
          await turnoDeVoto();
          await guardarVoto(user, cardId, nuevo);
          miVoto.set(cardId, nuevo);
          holdHasta.set(cardId, Date.now() + CONTEOS_HOLD_MS);
        }
      }
      if (enCola) sacarDeTraspaso(cardId);
    } catch (e) {
      deshacer();
      toastGlobal(e && e.code === 'permission-denied'
        ? (TXT.social_vote_rate || TXT.social_vote_error)
        : TXT.social_vote_error);
      console.warn('[sibylla/social] voto:', (e && e.code) || e);
    } finally {
      enVuelo.delete(cardId);
    }
  }

  // ----- De «sin cuenta» a la cuenta -----
  // Los «me gusta» dados sin cuenta se conservan al entrar y nunca cuentan
  // doble. Hay dos casos:
  //  - Cuenta nueva: se vincula a la sesión anónima y conserva el uid. Cada voto
  //    se convierte en un batch que borra el anónimo y crea el de la cuenta; las
  //    reglas lo aceptan sin espera.
  //  - Cuenta que ya existía: cambia el uid. Se borran los anónimos, se entra, y
  //    se vuelven a dar desde la cuenta, de a uno por turno (la cola).

  let traspaso = { uid: null, tarjetas: [] };
  try {
    const t = JSON.parse(localStorage.getItem(TRASPASO_KEY) || 'null');
    if (t && typeof t.uid === 'string' && Array.isArray(t.tarjetas)) traspaso = t;
  } catch (e) { /* sin cola pendiente */ }
  function fijarTraspaso(dueno, tarjetas) {
    traspaso = { uid: dueno, tarjetas };
    try {
      if (tarjetas.length) localStorage.setItem(TRASPASO_KEY, JSON.stringify(traspaso));
      else localStorage.removeItem(TRASPASO_KEY);
    } catch (e) { /* la cola vive sólo en memoria */ }
  }
  function enTraspaso(cardId) { return !!uid && traspaso.uid === uid && traspaso.tarjetas.includes(cardId); }
  function sacarDeTraspaso(cardId) {
    fijarTraspaso(traspaso.uid, traspaso.tarjetas.filter((id) => id !== cardId));
  }

  // Requiere miVoto cargado: si la cuenta ya votó una tarjeta, manda su voto.
  async function reanudarTraspaso(user) {
    if (traspaso.uid !== user.uid) return;
    fijarTraspaso(user.uid, traspaso.tarjetas.filter((id) => !miVoto.has(id)));
    traspaso.tarjetas.forEach((id) => miVoto.set(id, 1));
    pintarMisVotos();
    if (traspasando) return;
    traspasando = true;
    let fallos = 0;
    while (uid === user.uid && enTraspaso(traspaso.tarjetas[0])) {
      const espera = ultimoVotoMs + TURNO_VOTO_MS - Date.now();
      if (espera > 0 || enVuelo.size || enVueloComentario.size) {
        await pausa(Math.max(espera, 300));
        continue;
      }
      const cardId = traspaso.tarjetas[0];
      enVuelo.add(cardId);
      try {
        await guardarVoto(user, cardId, 1);
        sacarDeTraspaso(cardId);
        fallos = 0;
      } catch (e) {
        // Lo normal es un voto reciente desde otro dispositivo: se reintenta.
        console.warn('[sibylla/social] traspaso:', (e && e.code) || e);
        ultimoVotoMs = Date.now();
        fallos += 1;
        if (fallos >= 3) {
          fallos = 0;
          sacarDeTraspaso(cardId);
          miVoto.delete(cardId);
        }
      } finally {
        enVuelo.delete(cardId);
      }
      pintarMisVotos();
    }
    traspasando = false;
  }

  async function convertirAnonimo(user, cardId) {
    const id = `${cardId}_${user.uid}`;
    enVuelo.add(cardId);
    try {
      const batch = fsApi.writeBatch(db);
      batch.delete(fsApi.doc(db, 'votosAnonimos', id));
      batch.set(fsApi.doc(db, 'votes', id), { card: cardId, uid: user.uid, value: 1, ts: fsApi.serverTimestamp() });
      await batch.commit();
    } catch (e) {
      // Sigue contando como anónimo; se reintenta en la próxima visita.
      console.warn('[sibylla/social] convertir voto:', (e && e.code) || e);
    } finally {
      enVuelo.delete(cardId);
    }
  }

  // Borra los «me gusta» de la sesión anónima y devuelve sus tarjetas. Sólo
  // devuelve lo que de verdad se borró: lo demás ya cuenta como anónimo.
  async function retirarAnonimos(user) {
    const retiradas = [];
    try {
      const { docs } = await fsApi.getDocs(fsApi.query(
        fsApi.collection(db, 'votosAnonimos'), fsApi.where('uid', '==', user.uid)));
      for (let i = 0; i < docs.length; i += 400) {
        const tramo = docs.slice(i, i + 400);
        const batch = fsApi.writeBatch(db);
        tramo.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        tramo.forEach((d) => retiradas.push(d.data().card));
      }
    } catch (e) {
      console.warn('[sibylla/social] retirar votos sin cuenta:', (e && e.code) || e);
    }
    return retiradas;
  }

  // Entra a una cuenta que ya existe. `entrar(auth)` hace el inicio de sesión.
  // Con una sesión anónima abierta, primero se entra en una instancia aparte, en
  // memoria: así la anónima no se suelta hasta saber que la cuenta es buena (una
  // contraseña mala no pierde nada) y sus votos se borran con su propia sesión.
  async function entrarYTraspasar(entrar) {
    const previo = anonimo;
    if (!previo) { await entrar(auth); return; }
    const app = appApi.initializeApp(DATA.config, 'sibylla-entrada');
    try {
      const aparte = authApi.initializeAuth(app, { persistence: authApi.inMemoryPersistence });
      const { user } = await entrar(aparte);
      const tarjetas = await retirarAnonimos(previo);
      if (tarjetas.length) fijarTraspaso(user.uid, tarjetas);
      await authApi.updateCurrentUser(auth, user);
      // El identificador anónimo ya no sirve. Si no se puede borrar (Firebase
      // puede pedir una sesión reciente), queda sin votos y no pasa nada.
      try {
        await authApi.updateCurrentUser(aparte, previo);
        await authApi.deleteUser(aparte.currentUser);
      } catch (e) { console.warn('[sibylla/social] sesión anónima:', (e && e.code) || e); }
    } finally {
      appApi.deleteApp(app).catch(() => {});
    }
  }

  // Cuenta nueva sobre la sesión anónima: mismo uid. Vincular no dispara
  // onAuthStateChanged, así que la sesión se pinta a mano.
  async function terminarVinculo(user) {
    try {
      // Vincular Google no copia el nombre ni la foto al perfil, como sí hace
      // entrar con Google directamente.
      const google = user.providerData.find((p) => p.providerId === 'google.com');
      if (google && !user.displayName && google.displayName) {
        await authApi.updateProfile(user, { displayName: google.displayName, photoURL: google.photoURL || null });
      }
      // El token debe dejar de decir «anonymous»: las reglas miran el proveedor.
      await user.getIdToken(true);
    } catch (e) { console.warn('[sibylla/social] vincular:', (e && e.code) || e); }
    pintarSesion(user);
  }

  async function entrarConGoogle() {
    const provider = new authApi.GoogleAuthProvider();
    if (!anonimo) { await authApi.signInWithPopup(auth, provider); return; }
    try {
      const { user } = await authApi.linkWithPopup(anonimo, provider);
      await terminarVinculo(user);
    } catch (e) {
      const yaExiste = e && ['auth/credential-already-in-use', 'auth/email-already-in-use'].includes(e.code);
      const credencial = yaExiste ? authApi.GoogleAuthProvider.credentialFromError(e) : null;
      if (!credencial) throw e;
      await entrarYTraspasar((a) => authApi.signInWithCredential(a, credencial));
    }
  }

  async function registrarse(email, pass) {
    if (!anonimo) return (await authApi.createUserWithEmailAndPassword(auth, email, pass)).user;
    const credencial = authApi.EmailAuthProvider.credential(email, pass);
    const { user } = await authApi.linkWithCredential(anonimo, credencial);
    await terminarVinculo(user);
    return user;
  }

  function fechaRel(ts) {
    const d = ts && ts.toDate ? ts.toDate() : (ts instanceof Date ? ts : new Date());
    const diff = Math.max(0, Date.now() - d.getTime());
    const min = Math.floor(diff / 60000);
    if (min < 1) return 'ahora';
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    if (h < 24) return `${h} h`;
    return `${Math.floor(h / 24)} d`;
  }

  function toast(panel, msg) {
    let el = panel.querySelector('.comentarios-toast');
    if (!el) {
      el = document.createElement('p');
      el.className = 'comentarios-toast';
      el.setAttribute('role', 'status');
      panel.appendChild(el);
    }
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(el._timer);
    el._timer = setTimeout(() => { el.hidden = true; }, 3500);
  }

  // Toast global (a nivel de body) para mensajes fuera de un panel de
  // comentarios — p. ej. el cooldown de votos en tarjetas, que no tiene panel.
  function toastGlobal(msg) {
    if (!msg) return;
    let el = document.querySelector('body > .social-toast');
    if (!el) {
      el = document.createElement('p');
      el.className = 'social-toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.remove('is-out');
    el.removeAttribute('hidden');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => {
      el.classList.add('is-out');
      setTimeout(() => { el.setAttribute('hidden', ''); }, 300);
    }, 3500);
  }

  // Lee users/{uid} y cachea el contador diario. forzar=true bypassa la caché
  // (se usa tras un permission-denied para reflotar el estado real del servidor).
  async function cargarMisComentarios(forzar) {
    if (!uid) { misComentarios = null; return misComentarios; }
    if (!forzar && misComentarios) return misComentarios;
    if (!forzar && misComentariosPromise) return misComentariosPromise;
    misComentariosPromise = (async () => {
      try {
        const snap = await fsApi.getDoc(fsApi.doc(db, 'users', uid));
        const diaHoy = diaUtcLocal();
        if (snap.exists()) {
          const d = snap.data() || {};
          const dia = d.comentariosDia, hoy = d.comentariosHoy;
          // Solo cuenta si el día guardado es el de hoy; si no (día distinto o
          // campos ausentes por ser usuario legacy), hoy arranca en 0: el
          // siguiente comentario reinicia el contador en servidor.
          misComentarios = (typeof dia === 'number' && typeof hoy === 'number' && dia === diaHoy)
            ? { dia, hoy }
            : { dia: diaHoy, hoy: 0 };
        } else {
          misComentarios = { dia: diaHoy, hoy: 0 };
        }
      } catch (e) {
        console.warn('[sibylla/social] mis comentarios hoy:', (e && e.code) || e);
        misComentarios = null; // reintentar en el próximo intento
      } finally {
        misComentariosPromise = null;
      }
      return misComentarios;
    })();
    return misComentariosPromise;
  }

  function mensajeErrorComentario(mc) {
    const diaHoy = diaUtcLocal();
    if (mc && mc.dia === diaHoy && mc.hoy >= LIMITE_COMENTARIOS_DIA) return TXT.social_comment_daily_limit;
    // Cualquier otro permission-denied de comments se interpreta como el gate
    // de 30 s (o un cruce de medianoche ya sin reproducir).
    return TXT.social_comment_rate;
  }

  // Crea un comentario (raíz o respuesta) con el batch que mantiene el contador
  // diario en users/{uid}. Devuelve {ok, id} o {ok:false, error}. El render
  // optimista lo hace quien llama (conoce el panel/root). Ante un
  // permission-denied se relea users/{uid} y, si fue un cruce de medianoche UTC,
  // se reintenta una vez con el día recomputado.
  async function enviarComentario({ cardId, texto, parent }) {
    const ref = fsApi.doc(fsApi.collection(db, 'comments'));
    const commit = (dia, hoy) => {
      const b = fsApi.writeBatch(db);
      b.set(ref, {
        card: cardId, uid: currentUser.uid, ...firma(), texto,
        ts: fsApi.serverTimestamp(), reportes: 0, oculto: false, parent: parent || null,
      });
      b.set(fsApi.doc(db, 'users', currentUser.uid), {
        lastCommentAt: fsApi.serverTimestamp(),
        comentariosDia: dia,
        comentariosHoy: hoy,
        ultimoComentario: ref.id, // marca por id: un comentario por batch
      }, { merge: true });
      return b.commit();
    };
    const diaHoy = diaUtcLocal();
    const prevHoy = (misComentarios && misComentarios.dia === diaHoy) ? misComentarios.hoy : 0;
    try {
      await commit(diaHoy, prevHoy + 1);
      misComentarios = { dia: diaHoy, hoy: prevHoy + 1 };
      return { ok: true, id: ref.id };
    } catch (err) {
      if (err && err.code === 'permission-denied') {
        await cargarMisComentarios(true);
        const mc = misComentarios;
        const diaAhora = diaUtcLocal();
        // Cruce de medianoche (raro): el día del cliente cambió entre el intento
        // y ahora. Reintentar una vez con el día actual y el contador del server.
        if (diaAhora !== diaHoy && mc && mc.dia === diaAhora) {
          try {
            await commit(mc.dia, mc.hoy + 1);
            misComentarios = { dia: mc.dia, hoy: mc.hoy + 1 };
            return { ok: true, id: ref.id };
          } catch (_e2) {
            return { ok: false, error: mensajeErrorComentario(misComentarios) };
          }
        }
        return { ok: false, error: mensajeErrorComentario(mc) };
      }
      console.warn('[sibylla/social] comentario:', (err && err.code) || err);
      return { ok: false, error: TXT.social_comment_error };
    }
  }

  // Aplica la UX de tope diario a un formulario ya construido: si el usuario
  // alcanzó el límite, deshabilita textarea+botón y muestra el aviso. Se llama
  // tras pintar el form (la carga del contador es async y no bloquea el render).
  async function aplicarLimiteComentarios(form, ta, btn) {
    const mc = await cargarMisComentarios();
    const diaHoy = diaUtcLocal();
    if (!(mc && mc.dia === diaHoy && mc.hoy >= LIMITE_COMENTARIOS_DIA)) return;
    ta.disabled = true;
    btn.disabled = true;
    let aviso = form.querySelector('.comentarios-aviso');
    if (!aviso) {
      aviso = document.createElement('p');
      aviso.className = 'comentarios-aviso';
      form.appendChild(aviso);
    }
    aviso.textContent = TXT.social_comment_daily_limit;
  }

  function pintarVotoComentario(item, v) {
    const like = item.querySelector('[data-action="comment-like"]');
    const dislike = item.querySelector('[data-action="comment-dislike"]');
    if (like) like.setAttribute('aria-pressed', String(v === 1));
    if (dislike) dislike.setAttribute('aria-pressed', String(v === -1));
  }

  function pintarTodosVotosComentarios(panel) {
    panel.querySelectorAll('.comentario').forEach((item) => {
      pintarVotoComentario(item, miVotoComentario.get(item.dataset.comment));
    });
  }

  async function cargarMisVotosComentarios(cardId) {
    if (!uid || !cardId) return;
    const key = `${uid}|${cardId}`;
    if (comentariosVotosCargados.has(key)) return;
    comentariosVotosCargados.add(key);
    try {
      const snap = await fsApi.getDocs(fsApi.query(
        fsApi.collection(db, 'commentVotes'),
        fsApi.where('uid', '==', uid),
        fsApi.where('card', '==', cardId),
      ));
      snap.forEach((d) => {
        const data = d.data();
        if (data && data.comment && (data.value === 1 || data.value === -1)) {
          miVotoComentario.set(data.comment, data.value);
        }
      });
    } catch (e) {
      comentariosVotosCargados.delete(key);
      console.warn('[sibylla/social] mis votos de comentarios:', (e && e.code) || e);
    }
  }

  function crearBotonVotoComentario(docId, value, n) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'comentario-voto';
    btn.dataset.action = value === 1 ? 'comment-like' : 'comment-dislike';
    btn.dataset.vote = String(value);
    btn.setAttribute('aria-pressed', 'false');
    btn.setAttribute('aria-label', format(
      value === 1 ? TXT.social_comment_like_aria : TXT.social_comment_dislike_aria,
      { n },
    ));
    const marca = document.createElement('span');
    marca.setAttribute('aria-hidden', 'true');
    marca.textContent = value === 1 ? '+' : '-';
    const num = document.createElement('span');
    num.className = 'comentario-voto-num';
    num.dataset.num = value === 1 ? 'like' : 'dislike';
    num.textContent = textoConteo(n);
    btn.appendChild(marca);
    btn.appendChild(num);
    return btn;
  }

  function syncBotonRespuestas(item) {
    const n = Math.max(0, Number(item.dataset.respuestas || 0) || 0);
    let btn = item.querySelector(':scope > .comentario-rama > .comentario-respuestas-toggle');
    const rama = item.querySelector(':scope > .comentario-rama');
    if (!rama) return;
    if (n <= 0) {
      if (btn) btn.remove();
      return;
    }
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'comentarios-more comentario-respuestas-toggle';
      btn.dataset.action = 'toggle-replies';
      btn.setAttribute('aria-expanded', 'false');
      rama.insertBefore(btn, rama.firstChild);
    }
    const open = btn.getAttribute('aria-expanded') === 'true';
    btn.textContent = open ? TXT.social_replies_hide : format(TXT.social_replies_show, { n });
  }

  function setRootReplyCount(panel, rootId, delta) {
    const root = panel.querySelector(`.comentario[data-comment="${cssId(rootId)}"]`);
    if (!root) return;
    root.dataset.respuestas = String(Math.max(0, (Number(root.dataset.respuestas || 0) || 0) + delta));
    syncBotonRespuestas(root);
  }

  function construirComentario(panel, docId, data) {
    data = data || {};
    const eliminado = data.eliminado === true;
    const parent = typeof data.parent === 'string' ? data.parent : null;
    const isRoot = !parent;
    const item = document.createElement('article');
    item.className = `comentario${parent ? ' comentario-respuesta' : ''}${eliminado ? ' comentario-eliminado' : ''}`;
    item.dataset.comment = docId;
    item.dataset.parent = parent || '';
    item.dataset.respuestas = String(Math.max(0, Number(data.respuestas || 0) || 0));
    item.dataset.l = String(Math.max(0, Number(data.l || 0) || 0));
    item.dataset.d = String(Math.max(0, Number(data.d || 0) || 0));
    const meta = document.createElement('div');
    meta.className = 'comentario-meta';
    const fecha = document.createElement('span');
    fecha.textContent = fechaRel(data.ts);
    if (!eliminado) {
      const autor = document.createElement('strong');
      autor.textContent = data.autor || 'Sin nombre';
      // Las reglas sólo aceptan `oficial` desde la cuenta con el claim.
      if (data.oficial === true) {
        const insignia = document.createElement('span');
        insignia.className = 'comentario-oficial';
        insignia.textContent = TXT.social_official_badge;
        autor.append(' ', insignia);
      }
      meta.appendChild(autor);
    }
    meta.appendChild(fecha);
    const texto = document.createElement('p');
    texto.className = 'comentario-texto';
    texto.textContent = eliminado ? TXT.social_comment_deleted : (data.texto || '');
    if (eliminado) texto.setAttribute('aria-label', TXT.social_comment_deleted);
    const acciones = document.createElement('div');
    acciones.className = 'comentario-acciones';
    if (!eliminado) {
      acciones.appendChild(crearBotonVotoComentario(docId, 1, Number(item.dataset.l)));
      acciones.appendChild(crearBotonVotoComentario(docId, -1, Number(item.dataset.d)));
      const reply = document.createElement('button');
      reply.type = 'button';
      reply.dataset.action = 'reply';
      reply.textContent = TXT.social_reply;
      reply.setAttribute('aria-expanded', 'false');
      acciones.appendChild(reply);
    }
    if (!eliminado && currentUser && data.uid === currentUser.uid) {
      const del = document.createElement('button');
      del.type = 'button';
      del.dataset.action = 'delete';
      del.textContent = TXT.social_comment_delete;
      acciones.appendChild(del);
    } else if (!eliminado && currentUser) {
      const rep = document.createElement('button');
      rep.type = 'button';
      rep.dataset.action = 'report';
      rep.textContent = TXT.social_comment_report;
      acciones.appendChild(rep);
    }
    item.appendChild(meta);
    item.appendChild(texto);
    item.appendChild(acciones);
    pintarVotoComentario(item, miVotoComentario.get(docId));
    if (isRoot) {
      const rama = document.createElement('div');
      rama.className = 'comentario-rama';
      const respuestas = document.createElement('div');
      respuestas.className = 'comentario-respuestas';
      respuestas.hidden = true;
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'comentarios-more comentario-respuestas-more';
      more.dataset.action = 'more-replies';
      more.textContent = TXT.social_comment_more;
      more.hidden = true;
      const formWrap = document.createElement('div');
      formWrap.className = 'comentario-respuesta-form-wrap';
      rama.appendChild(respuestas);
      rama.appendChild(more);
      rama.appendChild(formWrap);
      item.appendChild(rama);
      syncBotonRespuestas(item);
    }
    return item;
  }

  function renderComentario(panel, docId, data, prepend) {
    const list = panel.querySelector('.comentarios-lista');
    const empty = panel.querySelector('.comentarios-empty');
    if (empty) empty.hidden = true;
    const item = construirComentario(panel, docId, data);
    if (prepend && list.firstChild) list.insertBefore(item, list.firstChild); else list.appendChild(item);
    return item;
  }

  function crearPanel(carta, cardId) {
    const panel = document.createElement('div');
    panel.className = 'comentarios-panel';
    panel.hidden = true;
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', TXT.social_comments_title);
    const title = document.createElement('h4');
    title.textContent = TXT.social_comments_title;
    const list = document.createElement('div');
    list.className = 'comentarios-lista';
    const empty = document.createElement('p');
    empty.className = 'comentarios-empty';
    empty.textContent = TXT.social_comment_empty;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'comentarios-more';
    more.textContent = TXT.social_comment_more;
    more.hidden = true;
    const formWrap = document.createElement('div');
    formWrap.className = 'comentarios-form-wrap';
    panel.appendChild(title);
    panel.appendChild(list);
    panel.appendChild(empty);
    panel.appendChild(more);
    panel.appendChild(formWrap);
    carta.appendChild(panel);
    commentState.set(cardId, { loaded: false, last: null, done: false, loading: false, replies: new Map(), maxTs: null });
    more.addEventListener('click', () => cargarComentarios(panel, cardId, true));
    panel.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const item = btn.closest('.comentario');
      if (!item) return;
      if (btn.dataset.action === 'delete') borrarComentario(panel, cardId, item);
      if (btn.dataset.action === 'report') reportarComentario(panel, item);
      if (btn.dataset.action === 'reply') abrirRespuesta(panel, cardId, item, btn);
      if (btn.dataset.action === 'toggle-replies') toggleRespuestas(panel, cardId, item, btn);
      if (btn.dataset.action === 'more-replies') cargarRespuestas(panel, cardId, item.closest('.comentario').dataset.comment, true);
      if (btn.dataset.action === 'comment-like' || btn.dataset.action === 'comment-dislike') votarComentario(panel, cardId, item, btn);
    });
    return panel;
  }

  async function cargarComentarios(panel, cardId, more) {
    const st = commentState.get(cardId);
    if (!st || st.loading || st.done && more) return;
    st.loading = true;
    try {
      await cargarMisVotosComentarios(cardId);
      let q = fsApi.query(
        fsApi.collection(db, 'comments'),
        fsApi.where('card', '==', cardId),
        fsApi.where('oculto', '==', false),
        fsApi.where('parent', '==', null),
        fsApi.orderBy('ts', 'desc'),
        fsApi.limit(COMMENTS_PAGE)
      );
      if (more && st.last) {
        q = fsApi.query(
          fsApi.collection(db, 'comments'),
          fsApi.where('card', '==', cardId),
          fsApi.where('oculto', '==', false),
          fsApi.where('parent', '==', null),
          fsApi.orderBy('ts', 'desc'),
          fsApi.startAfter(st.last),
          fsApi.limit(COMMENTS_PAGE)
        );
      }
      const snap = await fsApi.getDocs(q);
      snap.forEach((d) => { const data = d.data(); renderComentario(panel, d.id, data, false); actualizarMaxTs(st, data.ts); });
      st.last = snap.docs[snap.docs.length - 1] || st.last;
      st.done = snap.size < COMMENTS_PAGE;
      st.loaded = true;
      // :scope > : el toggle «Ver respuestas» de los hilos también lleva la
      // clase comentarios-more; sin acotar al hijo directo se ocultaba ese
      // botón en lugar del paginador del panel.
      panel.querySelector(':scope > .comentarios-more').hidden = st.done;
      panel.querySelector('.comentarios-empty').hidden = !!panel.querySelector('.comentario');
    } catch (e) {
      toast(panel, TXT.social_comment_error);
      console.warn('[sibylla/social] comentarios:', (e && e.code) || e);
    } finally {
      st.loading = false;
    }
  }

  async function cargarRespuestas(panel, cardId, rootId, more) {
    const st = commentState.get(cardId);
    if (!st) return;
    if (!st.replies.has(rootId)) st.replies.set(rootId, { loaded: false, last: null, done: false, loading: false });
    const rs = st.replies.get(rootId);
    if (rs.loading || rs.done && more) return;
    const root = panel.querySelector(`.comentario[data-comment="${cssId(rootId)}"]`);
    if (!root) return;
    const wrap = root.querySelector(':scope > .comentario-rama > .comentario-respuestas');
    const moreBtn = root.querySelector(':scope > .comentario-rama > .comentario-respuestas-more');
    rs.loading = true;
    try {
      await cargarMisVotosComentarios(cardId);
      let q = fsApi.query(
        fsApi.collection(db, 'comments'),
        fsApi.where('parent', '==', rootId),
        fsApi.where('oculto', '==', false),
        fsApi.orderBy('ts', 'asc'),
        fsApi.limit(COMMENTS_PAGE),
      );
      if (more && rs.last) {
        q = fsApi.query(
          fsApi.collection(db, 'comments'),
          fsApi.where('parent', '==', rootId),
          fsApi.where('oculto', '==', false),
          fsApi.orderBy('ts', 'asc'),
          fsApi.startAfter(rs.last),
          fsApi.limit(COMMENTS_PAGE),
        );
      }
      const snap = await fsApi.getDocs(q);
      snap.forEach((d) => {
        const data = d.data();
        actualizarMaxTs(st, data.ts);
        // Dedup: cada expansión del hilo reconsulta la primera página; sin esto
        // se duplican las respuestas ya renderizadas (la optimista propia y las
        // llegadas en vivo por el refresco de conteos).
        if (wrap.querySelector(`.comentario[data-comment="${cssId(d.id)}"]`)) return;
        wrap.appendChild(construirComentario(panel, d.id, data));
      });
      rs.last = snap.docs[snap.docs.length - 1] || rs.last;
      rs.done = snap.size < COMMENTS_PAGE;
      rs.loaded = true;
      if (moreBtn) moreBtn.hidden = rs.done;
      pintarTodosVotosComentarios(panel);
    } catch (e) {
      toast(panel, TXT.social_comment_error);
      console.warn('[sibylla/social] respuestas:', (e && e.code) || e);
    } finally {
      rs.loading = false;
    }
  }

  function toggleRespuestas(panel, cardId, item, btn) {
    const wrap = item.querySelector(':scope > .comentario-rama > .comentario-respuestas');
    if (!wrap) return;
    const open = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', String(!open));
    wrap.hidden = open;
    btn.textContent = open ? format(TXT.social_replies_show, { n: Number(item.dataset.respuestas || 0) || 0 }) : TXT.social_replies_hide;
    if (!open) cargarRespuestas(panel, cardId, item.dataset.comment, false);
  }

  function abrirRespuesta(panel, cardId, item, btn) {
    if (!currentUser) { abrirAuth('comment'); return; }
    if (!currentUser.emailVerified) { toast(panel, TXT.social_verify_needed); return; }
    if (problemaNombre(currentUser.displayName)) { renderForm(panel, cardId); return; }
    const rootId = item.dataset.parent || item.dataset.comment;
    const root = panel.querySelector(`.comentario[data-comment="${cssId(rootId)}"]`);
    if (!root) return;
    const wrap = root.querySelector(':scope > .comentario-rama > .comentario-respuesta-form-wrap');
    const respuestas = root.querySelector(':scope > .comentario-rama > .comentario-respuestas');
    const toggle = root.querySelector(':scope > .comentario-rama > .comentario-respuestas-toggle');
    if (respuestas) respuestas.hidden = false;
    if (toggle) { toggle.setAttribute('aria-expanded', 'true'); toggle.textContent = TXT.social_replies_hide; }
    renderReplyForm(panel, cardId, rootId, wrap, btn);
  }

  function renderForm(panel, cardId) {
    const wrap = panel.querySelector('.comentarios-form-wrap');
    wrap.replaceChildren();
    if (!currentUser) return;
    if (!currentUser.emailVerified) {
      const msg = document.createElement('p');
      msg.className = 'comentarios-aviso';
      msg.textContent = TXT.social_verify_needed;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-mini';
      btn.textContent = TXT.social_verify_resend;
      btn.addEventListener('click', async () => {
        try { await authApi.sendEmailVerification(currentUser); toast(panel, TXT.social_verify_sent); }
        catch (e) { toast(panel, TXT.social_comment_error); }
      });
      wrap.appendChild(msg);
      wrap.appendChild(btn);
      return;
    }
    // Sin nombre público, o con uno que no puede firmar (p. ej. el de una cuenta
    // de Google que coincide con uno reservado): pedir otro antes de comentar.
    const problema = problemaNombre(currentUser.displayName);
    if (problema) {
      const form = document.createElement('form');
      form.className = 'nick-form';
      const label = document.createElement('label');
      label.textContent = TXT.social_nick_label;
      const input = document.createElement('input');
      input.type = 'text';
      input.minLength = 2;
      input.maxLength = 40;
      input.placeholder = TXT.social_nick_hint;
      const btn = document.createElement('button');
      btn.type = 'submit';
      btn.textContent = TXT.social_nick_save;
      if (currentUser.displayName) {
        const aviso = document.createElement('p');
        aviso.className = 'comentarios-aviso';
        aviso.textContent = problema;
        input.value = currentUser.displayName;
        form.appendChild(aviso);
      }
      form.appendChild(label);
      form.appendChild(input);
      form.appendChild(btn);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = input.value.trim().replace(/\s+/g, ' ');
        const malo = problemaNombre(name);
        if (malo) { toast(panel, malo); return; }
        try {
          await authApi.updateProfile(currentUser, { displayName: name });
          await currentUser.getIdToken(true);
          currentUser = auth.currentUser;
          renderForm(panel, cardId);
          pintarSesion(currentUser);
        } catch (err) { toast(panel, TXT.social_nick_error); }
      });
      wrap.appendChild(form);
      return;
    }
    const form = document.createElement('form');
    form.className = 'comentario-form';
    const ta = document.createElement('textarea');
    ta.maxLength = COMENTARIO_MAX;
    ta.minLength = 2;
    ta.placeholder = TXT.social_comment_placeholder;
    const count = document.createElement('span');
    count.className = 'comentario-count';
    count.textContent = `0/${COMENTARIO_MAX}`;
    ta.addEventListener('input', () => { count.textContent = `${ta.value.length}/${COMENTARIO_MAX}`; });
    const btn = document.createElement('button');
    btn.type = 'submit';
    btn.textContent = TXT.social_comment_send;
    form.appendChild(ta);
    form.appendChild(count);
    form.appendChild(btn);
    // Tope diario: si el usuario ya llegó al límite, deshabilitar y avisar.
    aplicarLimiteComentarios(form, ta, btn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const texto = ta.value.trim();
      if (texto.length < 2) return;
      if (ta.disabled) return; // doble check del tope diario
      btn.disabled = true;
      const res = await enviarComentario({ cardId, texto, parent: null });
      if (res.ok) {
        renderComentario(panel, res.id, { uid: currentUser.uid, ...firma(), texto, ts: new Date(), parent: null }, true);
        const cur = norm(conteos.get(cardId)); cur.c++;
        pintarConteo(cardId, cur); holdHasta.set(cardId, Date.now() + CONTEOS_HOLD_MS);
        ta.value = ''; count.textContent = `0/${COMENTARIO_MAX}`;
        // Si este comentario alcanzó el tope diario, re-renderizar para mostrar
        // el aviso y dejar el formulario deshabilitado.
        if (misComentarios && misComentarios.dia === diaUtcLocal() && misComentarios.hoy >= LIMITE_COMENTARIOS_DIA) {
          renderForm(panel, cardId);
        }
      } else if (res.error) {
        toast(panel, res.error);
      }
      btn.disabled = false;
    });
    wrap.appendChild(form);
  }

  function renderReplyForm(panel, cardId, rootId, wrap, opener) {
    if (!wrap) return;
    const existing = wrap.querySelector('.comentario-form');
    if (existing) { wrap.replaceChildren(); if (opener) opener.setAttribute('aria-expanded', 'false'); return; }
    wrap.replaceChildren();
    const form = document.createElement('form');
    form.className = 'comentario-form comentario-reply-form';
    const ta = document.createElement('textarea');
    ta.maxLength = COMENTARIO_MAX;
    ta.minLength = 2;
    ta.placeholder = TXT.social_reply_placeholder;
    const count = document.createElement('span');
    count.className = 'comentario-count';
    count.textContent = `0/${COMENTARIO_MAX}`;
    ta.addEventListener('input', () => { count.textContent = `${ta.value.length}/${COMENTARIO_MAX}`; });
    const btn = document.createElement('button');
    btn.type = 'submit';
    btn.textContent = TXT.social_reply_send;
    form.appendChild(ta);
    form.appendChild(count);
    form.appendChild(btn);
    aplicarLimiteComentarios(form, ta, btn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const texto = ta.value.trim();
      if (texto.length < 2) return;
      if (ta.disabled) return; // doble check del tope diario
      btn.disabled = true;
      const res = await enviarComentario({ cardId, texto, parent: rootId });
      if (res.ok) {
        const root = panel.querySelector(`.comentario[data-comment="${cssId(rootId)}"]`);
        const respuestas = root && root.querySelector(':scope > .comentario-rama > .comentario-respuestas');
        if (respuestas) {
          respuestas.hidden = false;
          respuestas.appendChild(construirComentario(panel, res.id, {
            uid: currentUser.uid, ...firma(), texto, ts: new Date(), parent: rootId,
          }));
        }
        setRootReplyCount(panel, rootId, 1);
        const cur = norm(conteos.get(cardId)); cur.c++;
        pintarConteo(cardId, cur); holdHasta.set(cardId, Date.now() + CONTEOS_HOLD_MS);
        ta.value = ''; count.textContent = `0/${COMENTARIO_MAX}`;
        wrap.replaceChildren();
        if (opener) opener.setAttribute('aria-expanded', 'false');
      } else if (res.error) {
        toast(panel, res.error);
      }
      btn.disabled = false;
    });
    wrap.appendChild(form);
    if (opener) opener.setAttribute('aria-expanded', 'true');
    setTimeout(() => ta.focus(), 0);
  }

  async function votarComentario(panel, cardId, item, btn) {
    if (!uid) { abrirAuth('vote'); return; }
    const commentId = item.dataset.comment;
    const value = Number(btn.dataset.vote);
    if (!commentId || (value !== 1 && value !== -1) || enVueloComentario.has(commentId)) return;
    enVueloComentario.add(commentId);
    const previo = miVotoComentario.get(commentId);
    const nuevo = previo === value ? 0 : value;
    const base = { l: Number(item.dataset.l || 0) || 0, d: Number(item.dataset.d || 0) || 0 };
    const proy = { l: base.l, d: base.d };
    if (previo === 1) proy.l--; else if (previo === -1) proy.d--;
    if (nuevo === 1) proy.l++; else if (nuevo === -1) proy.d++;
    actualizarConteosComentario(item, proy);
    pintarVotoComentario(item, nuevo);
    try {
      const ref = fsApi.doc(db, 'commentVotes', `${commentId}_${uid}`);
      if (nuevo === 0) {
        await fsApi.deleteDoc(ref);
        miVotoComentario.delete(commentId);
      } else {
        // Mismo cooldown de 5 s que los votos de tarjeta (users.lastVoteAt
        // compartido). El delete del toggle-off queda sin gate.
        await turnoDeVoto();
        const batch = fsApi.writeBatch(db);
        batch.set(ref, { comment: commentId, card: cardId, uid, value: nuevo, ts: fsApi.serverTimestamp() });
        batch.set(fsApi.doc(db, 'users', uid), {
          lastVoteAt: fsApi.serverTimestamp(), ultimoVoto: `${commentId}_${uid}`,
        }, { merge: true });
        await batch.commit();
        ultimoVotoMs = Date.now();
        miVotoComentario.set(commentId, nuevo);
      }
    } catch (e) {
      actualizarConteosComentario(item, base);
      pintarVotoComentario(item, previo);
      toast(panel, e && e.code === 'permission-denied'
        ? (TXT.social_vote_rate || TXT.social_comment_vote_error)
        : TXT.social_comment_vote_error);
      console.warn('[sibylla/social] voto comentario:', (e && e.code) || e);
    } finally {
      enVueloComentario.delete(commentId);
    }
  }

  function actualizarConteosComentario(item, vals) {
    item.dataset.l = String(Math.max(0, vals.l || 0));
    item.dataset.d = String(Math.max(0, vals.d || 0));
    const like = item.querySelector('[data-num="like"]');
    const dislike = item.querySelector('[data-num="dislike"]');
    if (like) like.textContent = textoConteo(Number(item.dataset.l));
    if (dislike) dislike.textContent = textoConteo(Number(item.dataset.d));
    const likeBtn = item.querySelector('[data-action="comment-like"]');
    const dislikeBtn = item.querySelector('[data-action="comment-dislike"]');
    if (likeBtn) likeBtn.setAttribute('aria-label', format(TXT.social_comment_like_aria, { n: Number(item.dataset.l) }));
    if (dislikeBtn) dislikeBtn.setAttribute('aria-label', format(TXT.social_comment_dislike_aria, { n: Number(item.dataset.d) }));
  }

  async function borrarComentario(panel, cardId, item) {
    if (!confirm(TXT.social_comment_delete_confirm)) return;
    try {
      const respuestas = Number(item.dataset.respuestas || 0) || 0;
      const parent = item.dataset.parent || '';
      if (!parent && respuestas > 0) {
        await fsApi.updateDoc(fsApi.doc(db, 'comments', item.dataset.comment), { eliminado: true, texto: '', autor: '' });
        const nuevo = construirComentario(panel, item.dataset.comment, {
          uid: currentUser.uid, texto: '', autor: '', ts: new Date(), parent: null,
          eliminado: true, respuestas,
        });
        const ramaVieja = item.querySelector(':scope > .comentario-rama');
        const ramaNueva = nuevo.querySelector(':scope > .comentario-rama');
        if (ramaVieja && ramaNueva) ramaNueva.replaceChildren(...Array.from(ramaVieja.childNodes));
        item.replaceWith(nuevo);
      } else {
        await fsApi.deleteDoc(fsApi.doc(db, 'comments', item.dataset.comment));
        item.remove();
        if (parent) setRootReplyCount(panel, parent, -1);
      }
      const cur = norm(conteos.get(cardId)); cur.c = Math.max(0, cur.c - 1);
      pintarConteo(cardId, cur); holdHasta.set(cardId, Date.now() + CONTEOS_HOLD_MS);
    } catch (e) { toast(panel, TXT.social_comment_error); }
  }
  async function reportarComentario(panel, item) {
    if (!currentUser || !currentUser.emailVerified) { toast(panel, TXT.social_verify_needed); return; }
    if (!confirm(TXT.social_comment_report_confirm)) return;
    const commentId = item.dataset.comment;
    try {
      await fsApi.runTransaction(db, async (tx) => {
        const cref = fsApi.doc(db, 'comments', commentId);
        const snap = await tx.get(cref);
        if (!snap.exists()) return;
        const data = snap.data();
        const next = (data.reportes || 0) + 1;
        tx.update(cref, { reportes: next, oculto: next >= 3 || !!data.oculto });
        tx.set(fsApi.doc(db, 'reports', `${commentId}_${currentUser.uid}`), {
          comment: commentId, uid: currentUser.uid, ts: fsApi.serverTimestamp(),
        });
        tx.set(fsApi.doc(db, 'users', currentUser.uid), {
          lastReportAt: fsApi.serverTimestamp(), ultimoReporte: `${commentId}_${currentUser.uid}`,
        }, { merge: true });
      });
      item.remove();
      const parent = item.dataset.parent || '';
      if (parent) setRootReplyCount(panel, parent, -1);
      toast(panel, TXT.social_comment_reported);
    } catch (e) {
      if (e && e.code === 'permission-denied') toast(panel, TXT.social_comment_reported);
      else toast(panel, TXT.social_comment_error);
    }
  }
  function comentarios(btn) {
    if (!uid) { abrirAuth('comment'); return; }
    const carta = btn.closest('.carta');
    if (!carta) return;
    const cardId = cardIdDe(carta);
    if (!cardId) return;
    let panel = carta.querySelector('.comentarios-panel');
    if (!panel) panel = crearPanel(carta, cardId);
    const mostrar = panel.hidden;
    panel.hidden = !mostrar;
    btn.setAttribute('aria-expanded', String(mostrar));
    if (mostrar) {
      const st = commentState.get(cardId);
      if (st && !st.loaded) cargarComentarios(panel, cardId, false);
      else cargarMisVotosComentarios(cardId).then(() => pintarTodosVotosComentarios(panel));
      renderForm(panel, cardId);
      const ta = panel.querySelector('textarea');
      if (ta) setTimeout(() => ta.focus(), 0);
    }
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.soc-btn');
    if (!btn) return;
    if (btn.classList.contains('soc-com')) comentarios(btn);
    else votar(btn);
  });

  const AUTH = document.getElementById('auth');
  const authSub = document.getElementById('auth-sub');
  const authMsg = document.getElementById('auth-msg');
  const authForm = document.getElementById('auth-form');
  const authSubmit = document.getElementById('auth-submit');
  const authAlternar = document.getElementById('auth-alternar');
  const authOlvide = document.getElementById('auth-olvide');
  const authEmail = document.getElementById('auth-email');
  const authPass = document.getElementById('auth-pass');
  let modoRegistro = false;
  let intencionBoletin = false;
  let authPrevFocus = null;

  function focosDialogo(dialogo) {
    return Array.from(dialogo.querySelectorAll(
      'a[href], button:not([disabled]):not([hidden]), input:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"])'
    )).filter((el) => !el.closest('[hidden]'));
  }
  function atraparTab(dialogo, evento) {
    if (evento.key !== 'Tab') return;
    const focos = focosDialogo(dialogo);
    if (!focos.length) return;
    const first = focos[0], last = focos[focos.length - 1];
    if (evento.shiftKey && document.activeElement === first) { evento.preventDefault(); last.focus(); }
    else if (!evento.shiftKey && document.activeElement === last) { evento.preventDefault(); first.focus(); }
  }
  function restaurarFoco(elemento, alternativo) {
    const visible = (el) => !!(el && el.focus && document.body.contains(el)
      && !el.closest('[hidden]') && el.getClientRects().length);
    const destino = visible(elemento) ? elemento : (visible(alternativo) ? alternativo : null);
    if (destino) destino.focus();
  }

  function setModo(registro) {
    modoRegistro = registro;
    authSubmit.textContent = registro ? TXT.auth_signup : TXT.auth_signin;
    authAlternar.textContent = registro ? TXT.auth_to_signin : TXT.auth_to_signup;
    authPass.setAttribute('autocomplete', registro ? 'new-password' : 'current-password');
    mostrarMsgAuth('');
  }
  function mostrarMsgAuth(texto, ok) {
    authMsg.textContent = texto || '';
    authMsg.hidden = !texto;
    if (ok) authMsg.setAttribute('data-ok', ''); else authMsg.removeAttribute('data-ok');
  }
  function abrirAuth(motivo) {
    if (!AUTH) return;
    authPrevFocus = document.activeElement && document.activeElement !== document.body
      ? document.activeElement : sesionEntrar;
    authSub.textContent = motivo === 'comment' ? authSub.getAttribute('data-comment')
      : motivo === 'newsletter' ? authSub.getAttribute('data-newsletter')
      : motivo === 'dislike' ? authSub.getAttribute('data-dislike')
      : authSub.getAttribute('data-vote');
    intencionBoletin = motivo === 'newsletter';
    mostrarMsgAuth('');
    AUTH.hidden = false;
    document.body.classList.add('auth-abierto');
    setTimeout(() => { (authEmail || AUTH).focus(); }, 0);
  }
  function cerrarAuth(restaurar = true) {
    if (!AUTH) return;
    AUTH.hidden = true;
    document.body.classList.remove('auth-abierto');
    if (restaurar) restaurarFoco(authPrevFocus, sesionEntrar);
    authPrevFocus = null;
  }
  document.getElementById('auth-cerrar').addEventListener('click', cerrarAuth);
  AUTH.addEventListener('click', (e) => { if (e.target === AUTH) cerrarAuth(); });
  AUTH.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { cerrarAuth(); return; }
    atraparTab(AUTH, e);
  });
  authAlternar.addEventListener('click', () => setModo(!modoRegistro));
  document.getElementById('auth-google').addEventListener('click', () => {
    entrarConGoogle().catch((e) => {
      const msg = mapearError(e && e.code, TXT);
      if (msg) mostrarMsgAuth(msg);
    });
  });
  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    mostrarMsgAuth('');
    const email = authEmail.value.trim();
    const pass = authPass.value;
    try {
      if (modoRegistro) {
        registroReciente = true;
        await authApi.sendEmailVerification(await registrarse(email, pass));
        mostrarMsgAuth(TXT.social_verify_sent, true);
      } else {
        await entrarYTraspasar((a) => authApi.signInWithEmailAndPassword(a, email, pass));
      }
    } catch (err) {
      registroReciente = false;
      mostrarMsgAuth(mapearError(err && err.code, TXT));
    }
  });
  authOlvide.addEventListener('click', async () => {
    const email = authEmail.value.trim();
    if (!email) { mostrarMsgAuth(TXT.auth_err_invalid_email); authEmail.focus(); return; }
    try { await authApi.sendPasswordResetEmail(auth, email); mostrarMsgAuth(TXT.auth_reset_sent, true); }
    catch (err) { mostrarMsgAuth(mapearError(err && err.code, TXT)); }
  });
  setModo(false);

  const sesionEntrar = document.getElementById('sesion-entrar');
  const sesionChip = document.getElementById('sesion-chip');
  const sesionNombre = document.getElementById('sesion-nombre');
  const sesionCorreo = document.getElementById('sesion-correo');
  const sesionMenu = document.getElementById('sesion-menu');
  const sesionSalir = document.getElementById('sesion-salir');
  const sesionApodo = document.getElementById('sesion-apodo');
  const sesionApodoForm = document.getElementById('sesion-apodo-form');
  const sesionApodoInput = document.getElementById('sesion-apodo-input');
  const sesionApodoMsg = document.getElementById('sesion-apodo-msg');
  const NICK_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000; // 1 cambio de apodo al mes

  // Votos propios: los de la cuenta y los dados sin ella. Que una cuenta tenga
  // de los segundos significa que acaba de crearse sobre una sesión anónima (o
  // que esa conversión quedó a medias): se convierten aquí.
  async function cargarMisVotos(user) {
    miVoto.clear();
    const leer = async (coleccion) => (await fsApi.getDocs(fsApi.query(
      fsApi.collection(db, coleccion), fsApi.where('uid', '==', user.uid)))).docs.map((d) => d.data());
    try {
      const [votos, sueltos] = await Promise.all([
        user.isAnonymous ? [] : leer('votes'), leer('votosAnonimos'),
      ]);
      if (!auth.currentUser || auth.currentUser.uid !== user.uid) return;
      votos.forEach((v) => { if (v.card && (v.value === 1 || v.value === -1)) miVoto.set(v.card, v.value); });
      sueltos.forEach((v) => { if (!miVoto.has(v.card)) miVoto.set(v.card, 1); });
      if (!user.isAnonymous) {
        pintarMisVotos();
        sueltos.forEach((v) => convertirAnonimo(user, v.card));
        reanudarTraspaso(user);
      }
    } catch (e) { console.warn('[sibylla/social] mis votos:', (e && e.code) || e); }
    pintarMisVotos();
  }
  function inicial(user) { return (user.displayName || user.email || '?').trim().charAt(0).toUpperCase(); }
  function pintarAvatar(user) {
    sesionChip.textContent = '';
    sesionChip.classList.remove('has-img');
    if (user.photoURL) {
      const img = document.createElement('img');
      img.src = user.photoURL;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => { sesionChip.classList.remove('has-img'); sesionChip.textContent = inicial(user); };
      sesionChip.classList.add('has-img');
      sesionChip.appendChild(img);
    } else {
      sesionChip.textContent = inicial(user);
    }
  }
  // Lee el claim `oficial` del token. Sólo cambia algo si el nombre de la cuenta
  // es reservado: entonces los formularios abiertos pasan a aceptar comentarios.
  async function cargarCuentaOficial(user) {
    try {
      const { claims } = await user.getIdTokenResult();
      if (uid !== user.uid || claims.oficial !== true) return;
      cuentaOficial = true;
      if (!nombreReservado(user.displayName)) return;
      document.querySelectorAll('.comentarios-panel:not([hidden])').forEach((panel) => {
        const carta = panel.closest('.carta');
        if (carta) renderForm(panel, carta.id);
      });
    } catch (e) { console.warn('[sibylla/social] cuenta:', (e && e.code) || e); }
  }
  function pintarSesion(user) {
    // Una sesión anónima no es una cuenta: salvo por sus «me gusta», el sitio
    // sigue como si nadie hubiera entrado.
    anonimo = user && user.isAnonymous ? user : null;
    if (anonimo) user = null;
    if (!user || user.uid !== uid) cuentaOficial = false;
    currentUser = user || null;
    uid = user ? user.uid : null;
    // El contador diario es por usuario: resetear la caché en cada cambio de
    // sesión para que se relea users/{uid} del nuevo usuario.
    misComentarios = null;
    misComentariosPromise = null;
    if (user) {
      miVotoComentario.clear();
      comentariosVotosCargados.clear();
      sesionEntrar.hidden = true;
      sesionChip.hidden = false;
      pintarAvatar(user);
      sesionChip.setAttribute('aria-label', user.email || TXT.auth_logout);
      if (sesionNombre) sesionNombre.textContent = user.displayName || 'Sibylla';
      sesionCorreo.textContent = user.email || '';
      cargarMisVotos(user);
      if (!cuentaOficial) cargarCuentaOficial(user);
      if (AUTH && !AUTH.hidden && !registroReciente) cerrarAuth();
      registroReciente = false;
      if (intencionBoletin) {
        intencionBoletin = false;
        cerrarAuth();
        abrirBoletin();
      } else if (CORREO && !CORREO.hidden) {
        pintarBoletin();
      }
      document.querySelectorAll('.comentarios-panel:not([hidden])').forEach((panel) => {
        const carta = panel.closest('.carta');
        if (carta) {
          cargarMisVotosComentarios(carta.id).then(() => pintarTodosVotosComentarios(panel));
          renderForm(panel, carta.id);
        }
      });
    } else {
      sesionEntrar.hidden = false;
      sesionChip.hidden = true;
      cerrarSesionMenu();
      miVoto.clear();
      miVotoComentario.clear();
      comentariosVotosCargados.clear();
      if (anonimo) cargarMisVotos(anonimo); else pintarMisVotos();
      document.querySelectorAll('.comentarios-panel').forEach((panel) => pintarTodosVotosComentarios(panel));
      if (CORREO && !CORREO.hidden) pintarBoletin();
    }
  }
  function cerrarSesionMenu() {
    if (!sesionMenu) return;
    sesionMenu.removeAttribute('data-abierto');
    if (sesionChip) sesionChip.setAttribute('aria-expanded', 'false');
    if (sesionApodoForm) sesionApodoForm.hidden = true;
  }
  authApi.onAuthStateChanged(auth, pintarSesion);
  sesionEntrar.addEventListener('click', () => abrirAuth('vote'));
  sesionChip.addEventListener('click', (e) => {
    e.stopPropagation();
    const abierto = sesionMenu.hasAttribute('data-abierto');
    if (abierto) cerrarSesionMenu();
    else { sesionMenu.setAttribute('data-abierto', ''); sesionChip.setAttribute('aria-expanded', 'true'); }
  });
  document.addEventListener('click', (e) => {
    if (sesionMenu && sesionMenu.hasAttribute('data-abierto') && !e.target.closest('#sesion')) cerrarSesionMenu();
  });
  sesionSalir.addEventListener('click', () => { authApi.signOut(auth).catch(() => {}); cerrarSesionMenu(); });

  // ---- Cambiar apodo (una vez al mes) ----
  // El límite lo refuerza la regla de Firestore sobre users/{uid}.lastNickChangeAt
  // (gate de 30 días en servidor); aquí solo espejamos el estado en la UI.
  async function ultimoCambioApodo(user) {
    try {
      const snap = await fsApi.getDoc(fsApi.doc(db, 'users', user.uid));
      const ts = snap.exists() ? snap.data().lastNickChangeAt : null;
      return ts && ts.toMillis ? ts.toMillis() : null;
    } catch (e) { console.warn('[sibylla/social] apodo:', (e && e.code) || e); return null; }
  }
  function bloqueoApodo(ultimo) {
    if (!ultimo || Date.now() - ultimo >= NICK_COOLDOWN_MS) return null;
    const fecha = new Date(ultimo + NICK_COOLDOWN_MS).toLocaleDateString();
    return format(TXT.auth_nick_locked, { date: fecha });
  }
  function msgApodo(texto) {
    if (!sesionApodoMsg) return;
    if (texto) { sesionApodoMsg.textContent = texto; sesionApodoMsg.hidden = false; }
    else { sesionApodoMsg.hidden = true; }
  }
  if (sesionApodo && sesionApodoForm && sesionApodoInput) {
    const btnApodo = sesionApodoForm.querySelector('button[type="submit"]');
    sesionApodo.addEventListener('click', async () => {
      if (!currentUser) return;
      if (!sesionApodoForm.hidden) { sesionApodoForm.hidden = true; return; }
      msgApodo(null);
      sesionApodoInput.value = currentUser.displayName || '';
      sesionApodoInput.disabled = false;
      if (btnApodo) btnApodo.disabled = false;
      sesionApodoForm.hidden = false;
      sesionApodoInput.focus();
      const bloqueo = bloqueoApodo(await ultimoCambioApodo(currentUser));
      if (bloqueo) {
        msgApodo(bloqueo);
        sesionApodoInput.disabled = true;
        if (btnApodo) btnApodo.disabled = true;
      }
    });
    sesionApodoForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!currentUser) return;
      const name = sesionApodoInput.value.trim().replace(/\s+/g, ' ');
      const problema = problemaNombre(name);
      if (problema) { msgApodo(problema); return; }
      const bloqueo = bloqueoApodo(await ultimoCambioApodo(currentUser));
      if (bloqueo) { msgApodo(bloqueo); return; }
      if (btnApodo) btnApodo.disabled = true;
      try {
        // Primero el doc de Firestore: la regla users/{uid}.lastNickChangeAt
        // aplica el gate de 30 días en servidor. Si lo rechaza (muy pronto),
        // NO llegamos a updateProfile, así que el apodo no cambia sin registro.
        await fsApi.setDoc(fsApi.doc(db, 'users', currentUser.uid),
          { lastNickChangeAt: fsApi.serverTimestamp() }, { merge: true });
        await authApi.updateProfile(currentUser, { displayName: name });
        await currentUser.getIdToken(true);
        currentUser = auth.currentUser;
        pintarSesion(currentUser);
        sesionApodoForm.hidden = true;
      } catch (err) {
        const code = err && err.code;
        console.warn('[sibylla/social] cambiar apodo:', code || err);
        msgApodo(code === 'permission-denied'
          ? bloqueoApodo(await ultimoCambioApodo(currentUser)) || TXT.social_nick_error
          : TXT.social_nick_error);
      } finally { if (btnApodo) btnApodo.disabled = false; }
    });
  }

  // ---- Boletín diario (suscripciones/{uid}) ----
  // Debe coincidir con temasBoletin() de firestore.rules y TEMAS_VALIDOS de
  // sibylla/newsletter.py y sibylla/suscriptores.py.
  const TEMAS_BOLETIN = ['nacional', 'ai', 'medicine', 'astronomia', 'divulgacion'];
  const CORREO = document.getElementById('correo');
  const correoSinSesion = document.getElementById('correo-sin-sesion');
  const correoSinVerificar = document.getElementById('correo-sin-verificar');
  const correoConfig = document.getElementById('correo-config');
  const correoChips = document.getElementById('correo-chips');
  const correoCuenta = document.getElementById('correo-cuenta');
  const correoMsg = document.getElementById('correo-msg');
  const correoGuardar = document.getElementById('correo-guardar');
  const correoBaja = document.getElementById('correo-baja');
  const correoBorrar = document.getElementById('correo-borrar');
  let correoPrevFocus = null;
  const sesionBoletin = document.getElementById('sesion-boletin');
  const pieBoletin = document.getElementById('pie-boletin');
  let suscripcionActual = null;
  let temasSeleccionados = [];

  function mostrarCorreoEstado(el) {
    [correoSinSesion, correoSinVerificar, correoConfig].forEach((x) => {
      if (x) x.hidden = x !== el;
    });
  }
  function msgCorreo(texto, ok) {
    if (!correoMsg) return;
    correoMsg.textContent = texto || '';
    correoMsg.hidden = !texto;
    if (ok) correoMsg.setAttribute('data-ok', ''); else correoMsg.removeAttribute('data-ok');
  }
  function temasIniciales() {
    let visibles = [];
    try {
      visibles = window.SibyllaPrefs && window.SibyllaPrefs.temasVisibles
        ? window.SibyllaPrefs.temasVisibles() : [];
    } catch (e) { visibles = []; }
    visibles = visibles.filter((x, i) => TEMAS_BOLETIN.includes(x) && visibles.indexOf(x) === i);
    return visibles.length ? visibles : TEMAS_BOLETIN.slice();
  }
  function pintarChipsBoletin() {
    if (!correoChips) return;
    correoChips.innerHTML = '';
    TEMAS_BOLETIN.forEach((tema) => {
      const bloque = document.querySelector('.bloque[data-topic="' + tema + '"]');
      const h = bloque && bloque.querySelector('.tema h2');
      const btn = document.createElement('button');
      const pos = temasSeleccionados.indexOf(tema);
      btn.type = 'button';
      btn.className = 'chip-tema';
      btn.dataset.topic = tema;
      btn.setAttribute('aria-pressed', pos >= 0 ? 'true' : 'false');
      const sello = document.createElement('span');
      sello.className = 'chip-sello';
      sello.setAttribute('aria-hidden', 'true');
      sello.textContent = pos >= 0 ? ['I','II','III','IV','V'][pos] : '';
      const nombre = document.createElement('span');
      nombre.textContent = h ? h.textContent : tema;
      btn.append(sello, nombre);
      correoChips.appendChild(btn);
    });
  }
  async function leerSuscripcion() {
    if (!currentUser) return null;
    const snap = await fsApi.getDoc(fsApi.doc(db, 'suscripciones', currentUser.uid));
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  }
  async function pintarBoletin() {
    msgCorreo('');
    if (!currentUser) {
      suscripcionActual = null;
      mostrarCorreoEstado(correoSinSesion);
      return;
    }
    if (!currentUser.emailVerified) {
      suscripcionActual = null;
      mostrarCorreoEstado(correoSinVerificar);
      return;
    }
    mostrarCorreoEstado(correoConfig);
    if (correoCuenta) correoCuenta.textContent = currentUser.email || '';
    try {
      suscripcionActual = await leerSuscripcion();
      if (suscripcionActual && suscripcionActual.email !== currentUser.email) {
        // Mantiene el correo clavado al token tras un cambio en Firebase Auth.
        // El doc completo conserva `creada`; la regla rechaza cualquier campo
        // extra y aplica el cooldown del servidor.
        try {
          await fsApi.setDoc(fsApi.doc(db, 'suscripciones', currentUser.uid), {
            v: 1, uid: currentUser.uid, email: currentUser.email,
            activa: !!suscripcionActual.activa,
            temas: (suscripcionActual.temas || []).filter((x) => TEMAS_BOLETIN.includes(x)),
            creada: suscripcionActual.creada, actualizada: fsApi.serverTimestamp(),
          });
          suscripcionActual = await leerSuscripcion();
        } catch (e) {
          console.warn('[sibylla/social] sincronizar correo del boletín:', (e && e.code) || e);
        }
      }
      temasSeleccionados = suscripcionActual && Array.isArray(suscripcionActual.temas)
        ? suscripcionActual.temas.filter((x) => TEMAS_BOLETIN.includes(x))
        : temasIniciales();
      if (!temasSeleccionados.length) temasSeleccionados = temasIniciales();
      pintarChipsBoletin();
      const activa = !!(suscripcionActual && suscripcionActual.activa);
      correoGuardar.textContent = suscripcionActual ? TXT.news_save : TXT.news_subscribe;
      correoBaja.hidden = !activa;
      correoBorrar.hidden = !suscripcionActual;
      if (suscripcionActual) msgCorreo(activa ? TXT.news_active : TXT.news_inactive, true);
    } catch (e) {
      console.warn('[sibylla/social] leer boletín:', (e && e.code) || e);
      msgCorreo(TXT.news_err_generic);
    }
  }
  function abrirBoletin() {
    if (!CORREO) return;
    correoPrevFocus = document.activeElement;
    cerrarSesionMenu();
    CORREO.hidden = false;
    document.body.classList.add('auth-abierto');
    pintarBoletin();
    setTimeout(() => document.getElementById('correo-cerrar').focus(), 0);
  }
  function cerrarBoletin(restaurar = true) {
    if (!CORREO) return;
    CORREO.hidden = true;
    document.body.classList.remove('auth-abierto');
    if (restaurar) restaurarFoco(correoPrevFocus, sesionChip || pieBoletin);
    correoPrevFocus = null;
  }
  async function guardarSuscripcion(activa) {
    if (!currentUser || !currentUser.emailVerified) return;
    if (!temasSeleccionados.length) { msgCorreo(TXT.news_min_one); return; }
    correoGuardar.disabled = true;
    try {
      const ref = fsApi.doc(db, 'suscripciones', currentUser.uid);
      const creada = suscripcionActual && suscripcionActual.creada
        ? suscripcionActual.creada : fsApi.serverTimestamp();
      await fsApi.setDoc(ref, {
        v: 1, uid: currentUser.uid, email: currentUser.email,
        activa: !!activa, temas: temasSeleccionados.slice(),
        creada, actualizada: fsApi.serverTimestamp(),
      });
      suscripcionActual = await leerSuscripcion();
      correoGuardar.textContent = TXT.news_save;
      correoBaja.hidden = !activa;
      correoBorrar.hidden = false;
      msgCorreo(activa ? TXT.news_saved : TXT.news_off, true);
    } catch (e) {
      console.warn('[sibylla/social] guardar boletín:', (e && e.code) || e);
      msgCorreo(e && e.code === 'permission-denied' ? TXT.news_err_denied : TXT.news_err_generic);
    } finally { correoGuardar.disabled = false; }
  }
  if (correoChips) correoChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip-tema');
    if (!btn) return;
    const tema = btn.dataset.topic;
    const pos = temasSeleccionados.indexOf(tema);
    if (pos >= 0) temasSeleccionados.splice(pos, 1); else temasSeleccionados.push(tema);
    pintarChipsBoletin();
  });
  if (correoGuardar) correoGuardar.addEventListener('click', () => guardarSuscripcion(true));
  if (correoBaja) correoBaja.addEventListener('click', () => guardarSuscripcion(false));
  if (correoBorrar) correoBorrar.addEventListener('click', async () => {
    if (!currentUser || !confirm(TXT.news_delete_confirm)) return;
    try {
      await fsApi.deleteDoc(fsApi.doc(db, 'suscripciones', currentUser.uid));
      suscripcionActual = null;
      temasSeleccionados = temasIniciales();
      pintarChipsBoletin();
      correoGuardar.textContent = TXT.news_subscribe;
      correoBaja.hidden = true; correoBorrar.hidden = true;
      msgCorreo(TXT.news_off, true);
    } catch (e) { msgCorreo(TXT.news_err_generic); }
  });
  const correoEntrar = document.getElementById('correo-entrar');
  if (correoEntrar) correoEntrar.addEventListener('click', () => { cerrarBoletin(false); abrirAuth('newsletter'); });
  const correoVerificar = document.getElementById('correo-verificar');
  if (correoVerificar) correoVerificar.addEventListener('click', async () => {
    if (!currentUser) return;
    try { await authApi.sendEmailVerification(currentUser); msgCorreo(TXT.social_verify_sent, true); }
    catch (e) { msgCorreo(TXT.news_err_generic); }
  });
  if (CORREO) {
    document.getElementById('correo-cerrar').addEventListener('click', cerrarBoletin);
    CORREO.addEventListener('click', (e) => { if (e.target === CORREO) cerrarBoletin(); });
    CORREO.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { cerrarBoletin(); return; }
      atraparTab(CORREO, e);
    });
  }
  if (sesionBoletin) sesionBoletin.addEventListener('click', abrirBoletin);
  if (pieBoletin) pieBoletin.addEventListener('click', (e) => { e.preventDefault(); abrirBoletin(); });

  const boletinParam = new URLSearchParams(location.search).get('boletin');
  if (boletinParam) {
    history.replaceState(null, '', location.pathname + location.hash);
    abrirBoletin();
  }
})();
