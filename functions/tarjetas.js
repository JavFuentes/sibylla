// Tarjetas vigentes: la lista que publica el build en web/tarjetas-vigentes.json.
//
// La función sólo abre una entrada nueva en agregados/conteos si la tarjeta
// está en esa lista. Sin este filtro, cualquiera podría votar o comentar ids
// inventados (con el formato bueno, las reglas no los distinguen) y llenar el
// documento hasta su tope de 1 MiB: los conteos se congelarían para todas las
// tarjetas y cada visita descargaría el documento entero.
//
// Si la lista no se puede leer, no se abren entradas nuevas (falla cerrada).
// No se pierde nada: los votos y comentarios quedan guardados, y como la
// función recalcula la tarjeta entera en cada escritura, el siguiente voto
// sobre esa tarjeta deja el conteo al día.

const URL_LISTA = process.env.SIBYLLA_TARJETAS_URL || 'https://sibylla.cl/tarjetas-vigentes.json';
const TTL_MS = 10 * 60 * 1000;    // la lista se da por fresca 10 min
const REINTENTO_MS = 60 * 1000;   // como mucho una lectura por minuto
const TIMEOUT_MS = 5000;
const FORMATO = /^n-[0-9a-f]{12}$/; // igual que _card_id (sibylla/web.py) y las reglas

const estado = { ids: null, leida: 0, intento: 0 };

async function leerLista(fetchImpl, ahora) {
  // El parámetro evita una copia vieja en cachés intermedias del hosting.
  const res = await fetchImpl(`${URL_LISTA}?t=${ahora}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!data || !Array.isArray(data.tarjetas)) throw new Error('formato inesperado');
  return new Set(data.tarjetas.filter((id) => typeof id === 'string' && FORMATO.test(id)));
}

// ¿Está la tarjeta en la lista vigente? Relee la lista si está vieja o si no
// trae la tarjeta (puede ser de un build más nuevo), a lo sumo una vez por minuto.
async function esVigente(card, opts = {}) {
  const ahora = opts.ahora ?? Date.now();
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof card !== 'string' || !FORMATO.test(card)) return false;
  const fresca = estado.ids && ahora - estado.leida < TTL_MS;
  if (fresca && estado.ids.has(card)) return true;
  if (!estado.ids || ahora - estado.intento >= REINTENTO_MS) {
    estado.intento = ahora;
    try {
      estado.ids = await leerLista(fetchImpl, ahora);
      estado.leida = ahora;
    } catch (err) {
      console.warn(`[tarjetas] no se pudo leer ${URL_LISTA}: ${(err && err.message) || err}`);
    }
  }
  return !!(estado.ids && estado.ids.has(card));
}

// Sólo para pruebas: vuelve al estado inicial.
function _reiniciar() {
  estado.ids = null;
  estado.leida = 0;
  estado.intento = 0;
}

module.exports = { esVigente, FORMATO, URL_LISTA, _reiniciar };
