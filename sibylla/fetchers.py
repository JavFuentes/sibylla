"""Fetchers: cada función habla con una fuente y devuelve List[NewsItem].

Conjunto del prototipo (todo gratis y verificado):
  - arXiv API .............. preprints (Tier 1)
  - PubMed E-utilities ..... biomedicina (Tier 1)
  - Hacker News (Algolia) .. discusión tech (Tier 3)
  - Google News RSS ........ descubrimiento amplio (Tier 3)
  - RSS/Atom genérico ...... para añadir medios después
"""
from __future__ import annotations

import base64
import calendar
import json
import logging
import random as _random
import re
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Optional
from urllib.parse import parse_qs, unquote, urljoin, urlparse

import feedparser
import requests
from dateutil import parser as dateparser

from .config import ROOT, Source, get_youtube_api_key, load_social_config
from .models import NewsItem, clean_text as _clean_text, nombre_con_plataforma
from .net import safe_error

log = logging.getLogger("sibylla")

UA = "Sibylla/0.1 (news research aggregator; +https://example.local)"
_session = requests.Session()
_session.headers.update({"User-Agent": UA})


# --- Consultas por tema -----------------------------------------------------
# news = consulta booleana para Google News (admite OR y comillas)
# hn   = consulta simple de texto para Hacker News (Algolia no entiende booleanos)
# arxiv= categoría de arXiv (si aplica)
# pubmed = True si el tema es biomédico (se consulta PubMed)
TOPIC_CONFIG: dict[str, dict] = {
    "ai":             {"news": '"artificial intelligence" OR "machine learning" OR "large language model" OR "quantum computing" OR semiconductor OR cybersecurity OR ransomware', "hn": "artificial intelligence cybersecurity", "arxiv": "cs.AI"},
    "computing":      {"news": '"computer science" OR semiconductor OR "quantum computing" OR chip', "hn": "computing", "arxiv": "cs.AR"},
    "space":          {"news": 'NASA OR astronomy OR "space exploration" OR telescope', "hn": "space astronomy", "arxiv": "astro-ph.EP"},
    "physics":        {"news": 'physics OR quantum OR "particle physics"', "hn": "physics", "arxiv": "physics.gen-ph"},
    "biotech":        {"news": 'biotechnology OR CRISPR OR "gene editing" OR genomics', "hn": "CRISPR biotech", "arxiv": "q-bio.GN", "pubmed": True},
    "medicine":       {"news": '"clinical trial" OR "medical breakthrough" OR "new treatment" OR "drug approval" OR "gene therapy"', "hn": "medicine health", "pubmed": True},
    "neuroscience":   {"news": 'neuroscience OR "brain research" OR neurology', "hn": "neuroscience brain", "arxiv": "q-bio.NC", "pubmed": True},
    "climate":        {"news": '"climate change" OR "global warming" OR "renewable energy"', "hn": "climate change"},
    "energy":         {"news": 'nuclear fusion OR "grid battery" OR "renewable energy" OR "solar power"', "hn": "fusion battery energy"},
    "general_science":{"news": 'science discovery research breakthrough', "hn": "science"},
    "general_tech":   {"news": 'technology OR software OR startup', "hn": "technology"},
    # Nacional (Chile): NO se filtra por palabras clave (todo lo que publican
    # estos medios ya es noticia nacional). Config vacía a propósito: las fuentes
    # nacionales son RSS pass-through + google_news_nacional (consulta `site:`),
    # ambas atadas al tema vía `topics: [nacional]` en sources.yaml.
    "nacional":       {},
    # Astronomía: como `nacional`, las fuentes oficiales (agencias, ALMA, CATA,
    # SOCHIAS) publican solo contenido relevante. Config vacía = pass-through.
    "astronomia":     {},
    # Divulgación: canales curados de YouTube. Cada feed ya es relevante para la
    # sección; sin keywords = pass-through.
    "divulgacion":   {},
}

# Palabras clave por tema (bilingüe ES/EN, sin tildes) para filtrar el ruido de
# los agregadores y clasificar los medios. Las cortas (<=3) usan límite de palabra
# para no casar dentro de otra (p. ej. 'ai' NO debe casar con 'airport').
TOPIC_KEYWORDS: dict[str, tuple[str, ...]] = {
    "ai": ("ai", "artificial intelligence", "inteligencia artificial", "machine learning",
           "aprendizaje automatico", "deep learning", "neural", "neuronal", "llm",
           "language model", "modelo de lenguaje", "gpt", "chatbot", "openai", "anthropic",
           "deepmind", "algorithm", "algoritmo", "model", "modelo", "generativ",
           "semiconductor", "chip", "gpu", "processor", "procesador",
           "quantum comput", "computacion cuantica", "hardware", "software",
           "data center", "centro de datos",
           "cybersecurity", "ciberseguridad", "seguridad informatica", "infosec",
           "ransomware", "malware", "vulnerab", "exploit", "cve", "phishing",
           "hacker", "breach", "brecha de datos"),
    "computing": ("computing", "comput", "semiconductor", "chip", "processor", "procesador",
                  "gpu", "quantum comput", "computacion cuantica", "software", "hardware",
                  "data center", "centro de datos"),
    "space": ("nasa", "esa", "space", "espacio", "astronom", "telescope", "telescopio",
              "galaxy", "galaxia", "planet", "planeta", "mars", "marte", "moon", "luna",
              "rocket", "cohete", "satellite", "satelite", "cosmic", "cosmico", "asteroid",
              "spacex", "orbit"),
    "physics": ("physic", "fisic", "quantum", "cuantic", "particle", "particula", "photon",
                "foton", "laser", "fusion", "relativ"),
    "biotech": ("biotech", "biotecnolog", "crispr", "genetic", "genom", "dna", "adn", "rna",
                "arn", "protein", "proteina", "stem cell", "celula madre", "enzyme", "enzima",
                "gene editing", "edicion genetica"),
    "medicine": ("medic", "clinic", "trial", "ensayo", "drug", "farmac", "therap", "terap",
                 "treatment", "tratamiento", "patient", "pacient", "disease", "enfermedad",
                 "cancer", "vaccine", "vacuna", "surgery", "cirug", "diagnos", "health",
                 "salud", "fda", "tumor", "alzheimer", "diabet", "antibod", "anticuerp",
                 "infection", "infeccion", "neuro"),
    "neuroscience": ("neuro", "brain", "cerebr", "cogniti", "neuron", "synap", "sinap",
                     "dementia", "demencia", "alzheimer"),
    "climate": ("climate", "clima", "warming", "calentamiento", "carbon", "emission",
                "emision", "renewable", "renovable", "solar", "greenhouse", "invernadero",
                "co2", "temperature", "temperatura"),
    "energy": ("energy", "energia", "battery", "bateria", "fusion", "solar", "nuclear",
               "grid", "hydrogen", "hidrogeno", "renewable", "renovable"),
    "general_science": ("science", "ciencia", "research", "investigac", "study", "estudio",
                        "discover", "descubr", "scientist", "cientific", "experiment"),
    "general_tech": ("tech", "tecnolog", "software", "app", "startup", "gadget", "device",
                     "dispositivo", "chip", "robot"),
}


def _strip_accents(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s)
                   if unicodedata.category(c) != "Mn")


def pick_lens(network: str, lenses: list[dict], seed_str: str) -> dict:
    """Elige una lente por azar ponderado, sembrado por (fecha, network).

    Devuelve el dict de la lente elegida. Si `lenses` está vacío, devuelve {}.
    """
    if not lenses:
        return {}
    rng = _random.Random(seed_str + "|" + network)
    total = sum(l.get("weight", 1) for l in lenses)
    target = rng.uniform(0, total)
    acc = 0.0
    for l in lenses:
        acc += l.get("weight", 1)
        if target <= acc:
            return l
    return lenses[-1]


def is_relevant(title: str, topic: str) -> bool:
    """True si el texto contiene alguna palabra clave del tema (ES/EN, sin tildes)."""
    kws = TOPIC_KEYWORDS.get(topic)
    if not kws:
        return True
    low = _strip_accents(title.lower())
    for k in kws:
        if len(k) <= 3:
            if re.search(rf"\b{re.escape(k)}\b", low):
                return True
        elif k in low:
            return True
    return False


def classify_topics(title: str, summary: str, topics: list[str]) -> list[str]:
    """Temas (de los pedidos) con los que el ítem es relevante (para medios RSS)."""
    text = f"{title}. {summary}"
    return [t for t in topics if is_relevant(text, t)]


# --- helpers de fecha y HTTP ------------------------------------------------
def _from_struct(st) -> Optional[datetime]:
    """time.struct_time (UTC, como da feedparser) -> datetime aware."""
    if not st:
        return None
    return datetime.fromtimestamp(calendar.timegm(st), tz=timezone.utc)


def _parse_date(s: str) -> Optional[datetime]:
    if not s:
        return None
    try:
        return dateparser.parse(s, fuzzy=True)
    except (ValueError, OverflowError):
        return None


_IMG_SRC_RE = re.compile(r"<img[^>]+src=[\"']([^\"']+)[\"']", re.IGNORECASE)


def _valid_image_url(s: str) -> Optional[str]:
    """Devuelve la URL si es http(s) válida; None si está vacía o no lo es."""
    if not s:
        return None
    s = s.strip()
    if s.lower().startswith(("http://", "https://")):
        return s
    return None


def _rss_image(e) -> Optional[str]:
    """Extrae la primera imagen útil de una entrada de feed (feedparser).

    Orden de búsqueda (estándares de RSS/Atom/Media RSS):
      1. <media:content>     -> e.media_content[0]['url']
      2. <media:thumbnail>   -> e.media_thumbnail[0]['url']
      3. <enclosure>         -> e.enclosures[0]['href']  (solo si es imagen)
      4. <img src> del cuerpo-> primer src en e.summary o e.content[0].value
    Devuelve None si no hay ninguna imagen usable.
    """
    for m in (e.get("media_content") or []):
        url = _valid_image_url((m or {}).get("url"))
        if url:
            return url
    for m in (e.get("media_thumbnail") or []):
        url = _valid_image_url((m or {}).get("url"))
        if url:
            return url
    for enc in (e.get("enclosures") or []):
        if isinstance(enc, dict) and "image" in str(enc.get("type", "")).lower():
            url = _valid_image_url(enc.get("href"))
            if url:
                return url
    # Último recurso: <img> dentro del HTML del resumen o del contenido.
    for cuerpo in (e.get("summary"), (e.get("content") or [{}])[0].get("value")):
        if cuerpo:
            m = _IMG_SRC_RE.search(cuerpo)
            if m:
                url = _valid_image_url(m.group(1))
                if url:
                    return url
    return None


def _get(url: str, params: dict | None = None, timeout: int = 25,
         headers: dict | None = None) -> requests.Response:
    if headers:
        r = requests.get(url, params=params, timeout=timeout,
                         headers={**dict(_session.headers), **headers})
    else:
        r = _session.get(url, params=params, timeout=timeout)
    r.raise_for_status()
    return r


# --- resolución de URLs de Google News --------------------------------------
_GNEWS_TOKEN_RE = re.compile(r"/(?:articles|read)/([A-Za-z0-9_\-]+)")
_URL_IN_BYTES_RE = re.compile(rb"https?://[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+")


def resolve_google_news_url(url: str) -> str:
    """Best-effort: saca la URL real del medio del enlace-redirección de Google News.

    El token tras /articles/ es base64 de un protobuf que (en el formato CBMi…)
    lleva la URL del medio como texto. Si no se puede decodificar, se devuelve la
    URL de Google original (que igualmente funciona al hacer clic).
    """
    if "news.google.com" not in url:
        return url
    m = _GNEWS_TOKEN_RE.search(url)
    if not m:
        return url
    token = m.group(1)
    try:
        raw = base64.urlsafe_b64decode(token + "=" * (-len(token) % 4))
    except Exception:  # noqa: BLE001
        return url
    found = _URL_IN_BYTES_RE.search(raw)
    if not found:
        return url
    cand = found.group(0).decode("latin-1").split("\\")[0].rstrip("\x01\x02\x03 ")
    if cand.startswith("http") and "google.com" not in cand:
        return cand
    return url


# --- reparación de <link> malformados (feeds Drupal p. ej. Interferencia) -----
_ANCHOR_HREF_RE = re.compile(r"""<a\b[^>]*href=["']([^"']+)["']""", re.IGNORECASE)


def _repair_link(link: str, base_url: str = "") -> str:
    """Sana un <link> de feed cuando el CMS mete el ancla HTML dentro del enlace.

    Caso real (Interferencia, Drupal): el feed sirve algo como
        https://interferencia.cl/%3Ca%20href%3D%22/articulos/slug%22%3E...%3C/a%3E
    en lugar de un permalink limpio. Aquí recuperamos la URL real desde el href
    embebido. Si no hay HTML anómalo, devolvemos el link tal cual; si lo hay pero
    no podemos extraer un href válido, devolvemos "" para que el llamador
    descarte el ítem (mejor no mostrarlo que servir un enlace a una página vacía).
    """
    if not link:
        return ""
    raw = link.strip()
    # Solo inspeccionamos si hay señales de HTML (crudo o URL-encodeado).
    if "<" not in raw and "%3C" not in raw and "%3c" not in raw:
        return raw
    decoded = unquote(raw)
    m = _ANCHOR_HREF_RE.search(decoded)
    if not m:
        return ""
    path = m.group(1).strip()
    if not path:
        return ""
    if path.lower().startswith(("http://", "https://")):
        return path
    if base_url:
        return urljoin(base_url, path)
    return ""


# --- fetchers concretos -----------------------------------------------------
def fetch_arxiv(source: Source, category: str, limit: int) -> list[NewsItem]:
    url = "https://export.arxiv.org/api/query"
    params = {
        "search_query": f"cat:{category}",
        "start": 0,
        "max_results": limit,
        "sortBy": "submittedDate",
        "sortOrder": "descending",
    }
    feed = feedparser.parse(_get(url, params=params).content)
    items = []
    for e in feed.entries[:limit]:
        items.append(NewsItem(
            title=e.get("title", ""),
            url=e.get("link", ""),
            source_id=source.id,
            source_name=source.name,
            tier=source.tier,
            published=_from_struct(e.get("published_parsed")),
            summary=e.get("summary", ""),
            authors=[a.get("name", "") for a in e.get("authors", [])],
            extra={"kind": "preprint", "category": category},
        ))
    return items


def _fetch_pubmed_abstracts(ids: list[str], common: dict) -> dict[str, str]:
    """Devuelve {pmid: abstract} vía efetch.fcgi (XML). {} si falla (degradación).

    Un mismo PMID puede traer varios <AbstractText Label="..."> (BACKGROUND,
    METHODS, ...); se concatenan prefijando la etiqueta para dar contexto al LLM.
    Sin red en caso de fallo: el llamador deja summary="" (camino de antes).
    """
    import xml.etree.ElementTree as ET
    base = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
    try:
        xml_bytes = _get(f"{base}/efetch.fcgi", params={
            **common, "id": ",".join(ids), "rettype": "abstract", "retmode": "xml",
        }).content
        root = ET.fromstring(xml_bytes)
    except Exception as exc:  # noqa: BLE001  (timeout, 4xx/5xx, XML malformado...)
        log.warning("efetch PubMed falló (%s); tarjetas sin abstract.", safe_error(exc))
        return {}
    out: dict[str, str] = {}
    for art in root.findall(".//PubmedArticle"):
        pmid_el = art.find(".//PMID")
        if pmid_el is None or not (pmid_el.text or "").strip():
            continue
        parts: list[str] = []
        for el in art.findall(".//Abstract/AbstractText"):
            txt = " ".join(el.itertext()).strip()
            if not txt:
                continue
            label = el.get("Label")
            parts.append(f"{label}: {txt}" if label else txt)
        if parts:
            out[pmid_el.text.strip()] = " ".join(parts)
    return out


def fetch_pubmed(source: Source, query: str, limit: int) -> list[NewsItem]:
    import os
    base = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
    common = {"db": "pubmed"}
    if os.getenv("NCBI_API_KEY"):
        common["api_key"] = os.environ["NCBI_API_KEY"]
    es = _get(f"{base}/esearch.fcgi", params={
        **common, "term": query, "retmax": limit, "sort": "date", "retmode": "json",
    }).json()
    ids = es.get("esearchresult", {}).get("idlist", [])
    if not ids:
        return []
    summ = _get(f"{base}/esummary.fcgi", params={
        **common, "id": ",".join(ids), "retmode": "json",
    }).json().get("result", {})
    # abstract completos vía efetch: puebla summary para el camino "robusto" del
    # resumen/snippet. Sin red o si falla -> {} y cada tarjeta queda sin abstract.
    abstracts = _fetch_pubmed_abstracts(ids, common)
    items = []
    for pmid in summ.get("uids", []):
        d = summ.get(pmid, {})
        journal = d.get("fulljournalname") or d.get("source", "")
        items.append(NewsItem(
            title=d.get("title", ""),
            url=f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/",
            source_id=source.id,
            source_name=nombre_con_plataforma(journal, source.name),
            tier=source.tier,
            published=_parse_date(d.get("sortpubdate") or d.get("pubdate", "")),
            summary=abstracts.get(pmid, ""),
            extra={"pmid": pmid, "journal": journal, "kind": "paper"},
        ))
    return items


def fetch_hackernews(source: Source, query: str, limit: int, min_points: int = 15) -> list[NewsItem]:
    r = _get("https://hn.algolia.com/api/v1/search_by_date", params={
        "query": query, "tags": "story", "hitsPerPage": limit,
        "numericFilters": f"points>{min_points}",
    }).json()
    items = []
    for h in r.get("hits", []):
        oid = h.get("objectID")
        hn_url = f"https://news.ycombinator.com/item?id={oid}"
        items.append(NewsItem(
            title=h.get("title") or h.get("story_title") or "",
            url=h.get("url") or hn_url,
            source_id=source.id,
            source_name=source.name,
            tier=source.tier,
            published=_parse_date(h.get("created_at")),
            summary="",
            extra={"points": h.get("points"), "num_comments": h.get("num_comments"), "hn_url": hn_url},
        ))
    return items


def fetch_googlenews(source: Source, query: str, limit: int,
                     lang: str = "en-US", country: str = "US") -> list[NewsItem]:
    ceid = f"{country}:{lang.split('-')[0]}"
    r = _get("https://news.google.com/rss/search", params={
        "q": query, "hl": lang, "gl": country, "ceid": ceid,
    })
    feed = feedparser.parse(r.content)
    items = []
    for e in feed.entries[:limit]:
        publisher = ""
        if e.get("source"):
            publisher = e.source.get("title", "")
        items.append(NewsItem(
            title=e.get("title", ""),
            url=resolve_google_news_url(e.get("link", "")),
            source_id=source.id,
            source_name=nombre_con_plataforma(publisher, source.name),
            tier=source.tier,
            published=_from_struct(e.get("published_parsed")),
            summary="",  # la descripción de Google News solo repite el título; no aporta
            image=_rss_image(e),
            extra={"publisher": publisher, "gnews_url": e.get("link", "")},
        ))
    return items


def fetch_generic_rss(source: Source, limit: int) -> list[NewsItem]:
    """RSS/Atom genérico para medios que se añadan más adelante."""
    if not source.url:
        return []
    feed = feedparser.parse(_get(source.url).content)
    items = []
    for pos, e in enumerate(feed.entries[:limit]):
        url = _repair_link(e.get("link", ""), source.url)
        if not url:
            continue  # link irrecuperable: descartamos antes que ofrecer un enlace muerto
        items.append(NewsItem(
            title=e.get("title", ""),
            url=url,
            source_id=source.id,
            source_name=source.name,
            tier=source.tier,
            published=_from_struct(e.get("published_parsed") or e.get("updated_parsed")),
            summary=e.get("summary", ""),
            image=_rss_image(e),
            # `feed_pos` = orden en el feed (0 = titular del medio): señal de
            # prominencia editorial que aprovecha el score de la sección Nacional.
            extra={"feed_pos": pos},
        ))
    return items


# --- YouTube (feeds Atom por canal; sección Divulgación) --------------------
# El endpoint `feeds/videos.xml` de YouTube es FRÁGIL: devuelve 404/500/429 de
# forma intermitente cuando se le hace polling, y las IPs de CI (GitHub Actions)
# están especialmente penalizadas. Estrategia de robustez:
#   1) reintentar con backoff exponencial + jitter;
#   2) si aun así falla, caer al CACHÉ en disco de la última corrida buena.
# Así la sección Divulgación se mantiene poblada aunque un feed falle en un
# build puntual. La miniatura se construye desde el videoId (no del media:content
# del feed, que apunta al player flash y rompía la imagen de la tarjeta).
_YT_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
          "(KHTML, like Gecko) Chrome/122.0 Safari/537.36")
_YT_RETRY_CODES = {403, 404, 408, 425, 429, 500, 502, 503, 504}
_YT_CACHE_PATH = ROOT / "data" / "youtube_cache.json"
_YT_CACHE_TTL_DAYS = 30
_YT_API_ENDPOINT = "https://www.googleapis.com/youtube/v3/playlistItems"
# Títulos que YouTube pone en huecos de la playlist de subidas (videos que ya no
# son públicos); no son tarjetas válidas.
_YT_DEAD_TITLES = {"Private video", "Deleted video", "This video is private"}


def _youtube_thumb(video_id: str) -> Optional[str]:
    """Miniatura estable de un video. `hqdefault.jpg` existe para todo video
    público y no depende de cómo feedparser exponga el <media:group>."""
    return f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg" if video_id else None


def _yt_cache_load() -> dict:
    try:
        return json.loads(_YT_CACHE_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError, OSError):
        return {}


def _yt_cache_save(data: dict) -> None:
    try:
        _YT_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        _YT_CACHE_PATH.write_text(
            json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    except OSError as exc:  # noqa: BLE001
        log.warning("No se pudo guardar el caché de YouTube: %s", exc)


def _yt_cache_put(source_id: str, items: list[NewsItem]) -> None:
    data = _yt_cache_load()
    data[source_id] = {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "items": [{
            "title": it.title,
            "url": it.url,
            "published": it.published.isoformat() if it.published else None,
            "summary": it.summary,
            "video_id": it.extra.get("video_id", ""),
        } for it in items],
    }
    _yt_cache_save(data)


def _yt_cache_get(source: Source, limit: int) -> list[NewsItem]:
    entry = _yt_cache_load().get(source.id)
    if not entry:
        return []
    ts = _parse_date(entry.get("fetched_at") or "")
    if ts and (datetime.now(timezone.utc) - ts).days > _YT_CACHE_TTL_DAYS:
        return []  # demasiado viejo: mejor sin tarjeta que un video rancio
    out: list[NewsItem] = []
    for d in (entry.get("items") or [])[:limit]:
        if not d.get("url"):
            continue
        out.append(NewsItem(
            title=d.get("title", ""),
            url=d["url"],
            source_id=source.id,
            source_name=source.name,
            tier=source.tier,
            published=_parse_date(d.get("published") or ""),
            summary=d.get("summary", ""),
            image=_youtube_thumb(d.get("video_id", "")),
            extra={"kind": "video", "video_id": d.get("video_id", ""), "from_cache": True},
        ))
    return out


def _youtube_entries(source: Source, feed, limit: int) -> list[NewsItem]:
    items: list[NewsItem] = []
    for e in feed.entries[:limit]:
        vid = e.get("yt_videoid") or ""
        url = e.get("link") or (f"https://www.youtube.com/watch?v={vid}" if vid else "")
        if not url:
            continue
        items.append(NewsItem(
            title=e.get("title", ""),
            url=url,
            source_id=source.id,
            source_name=source.name,
            tier=source.tier,
            published=_from_struct(e.get("published_parsed") or e.get("updated_parsed")),
            summary=e.get("summary", ""),
            image=_youtube_thumb(vid),
            extra={"kind": "video", "video_id": vid},
        ))
    return items


def _yt_channel_id(source: Source) -> str:
    """channel_id (UC...) del canal. Se toma del campo `channel_id` del YAML si
    existe; si no, se extrae del parámetro de la URL del feed Atom."""
    cid = str(source.raw.get("channel_id") or "").strip()
    if cid:
        return cid
    try:
        return (parse_qs(urlparse(source.url or "").query).get("channel_id") or [""])[0].strip()
    except Exception:  # noqa: BLE001
        return ""


def _youtube_api_fetch(source: Source, limit: int, api_key: str) -> list[NewsItem]:
    """Últimos videos de un canal vía YouTube Data API v3 (robusta, sin throttling).

    Trucode cuota: la playlist de 'subidas' de un canal es su channel_id con el
    prefijo UC->UU (convención estable de YouTube), así se evita la llamada a
    channels.list y basta 1 unidad de cuota por canal. Devuelve [] ante cualquier
    fallo (clave inválida, cuota agotada, red, parseo) para que el caller caiga al
    feed RSS + caché.
    """
    cid = _yt_channel_id(source)
    if not cid.startswith("UC"):
        return []
    uploads = "UU" + cid[2:]
    try:
        r = requests.get(_YT_API_ENDPOINT, timeout=20, params={
            "part": "snippet",
            "playlistId": uploads,
            "maxResults": min(max(limit, 1) + 3, 50),  # margen por huecos privados
            "key": api_key,
        })
        if r.status_code == 403:
            log.warning("  %-16s [youtube] API v3 403 (¿cuota agotada o clave inválida?); uso RSS+caché.", source.id)
            return []
        r.raise_for_status()
        data = r.json()
    except Exception as exc:  # noqa: BLE001
        log.warning("  %-16s [youtube] API v3 falló (%s); uso RSS+caché.", source.id, safe_error(exc))
        return []

    items: list[NewsItem] = []
    for entry in (data.get("items") or []):
        snip = entry.get("snippet") or {}
        vid = str((snip.get("resourceId") or {}).get("videoId") or "").strip()
        title = str(snip.get("title") or "").strip()
        if not vid or title in _YT_DEAD_TITLES:
            continue
        items.append(NewsItem(
            title=title,
            url=f"https://www.youtube.com/watch?v={vid}",
            source_id=source.id,
            source_name=source.name,
            tier=source.tier,
            published=_parse_date(str(snip.get("publishedAt") or "")),
            summary=str(snip.get("description") or ""),
            image=_youtube_thumb(vid),
            extra={"kind": "video", "video_id": vid},
        ))
        if len(items) >= limit:
            break
    return items


def fetch_youtube(source: Source, limit: int, attempts: int = 4) -> list[NewsItem]:
    """Videos recientes de un canal de YouTube (sección Divulgación).

    Vía preferente: la YouTube Data API v3 (si hay YOUTUBE_API_KEY), que es
    robusta y no sufre el throttling del endpoint RSS. Sin clave o si la API
    falla, cae al feed Atom con reintentos y, en último término, al caché en disco
    de la última corrida buena. Nunca lanza: devuelve [] en el peor caso.
    """
    if not source.url:
        return []

    # 1) API oficial: evita los 404/500 engañosos que YouTube devuelve al feed RSS
    #    desde IPs de datacenter (GitHub Actions). Al tener éxito, siembra el caché.
    api_key = get_youtube_api_key()
    if api_key:
        api_items = _youtube_api_fetch(source, limit, api_key)
        if api_items:
            _yt_cache_put(source.id, api_items)
            return api_items

    # 2) Fallback RSS. Throttle suave: recorrer ~37 canales de golpe dispara el rate-limit.
    time.sleep(_random.uniform(0.2, 0.5))
    last = ""
    for i in range(attempts):
        try:
            r = requests.get(source.url, timeout=25, headers={
                "User-Agent": _YT_UA, "Accept-Language": "es-ES,es;q=0.9"})
            if r.status_code in _YT_RETRY_CODES:
                last = f"HTTP {r.status_code}"
                raise requests.HTTPError(last)
            r.raise_for_status()
            items = _youtube_entries(source, feedparser.parse(r.content), limit)
            if items:
                _yt_cache_put(source.id, items)
                return items
            last = "feed 200 sin entradas"
        except Exception as exc:  # noqa: BLE001
            last = safe_error(exc)
        if i < attempts - 1:
            time.sleep((2 ** i) + _random.uniform(0, 0.6))  # 1s, 2s, 4s + jitter
    cached = _yt_cache_get(source, limit)
    if cached:
        log.warning("  %-16s [youtube] feed falló (%s); caché: %d videos.",
                    source.id, last, len(cached))
    else:
        log.warning("  %-16s [youtube] feed falló (%s) y sin caché.", source.id, last)
    return cached


# --- Mastodon / Fediverso (gratis, sin auth en instancias públicas) ---------
def _mastodon_effective(p: dict) -> dict:
    """Status 'efectiva' para mostrar/enlazar.

    Un boost/reblog de Mastodon es por fuera la actividad `Announce`: su
    `content`, `media_attachments`, contadores y `url` propios están vacíos
    (y su `uri` apunta al JSON ActivityStreams del Announce). El post original
    boosteado vive anidado en `p['reblog']`. Deref-lo aquí para que la tarjeta
    muestre y enlace la publicación original, no el repost.
    """
    reblog = p.get("reblog")
    return reblog if isinstance(reblog, dict) and reblog else p


def _mastodon_image(attachments: list) -> Optional[str]:
    """Primera imagen (type=image) de un post Mastodon. URL completa."""
    for a in attachments or []:
        if isinstance(a, dict) and a.get("type") == "image":
            url = _valid_image_url(a.get("url") or a.get("preview_url"))
            if url:
                return url
    return None


def fetch_mastodon(source: Source, lens: dict, limit: int) -> list[NewsItem]:
    """Mastodon: trends o hashtag según la lente. Sin auth en instancias públicas."""
    import os
    instance = os.getenv("MASTODON_INSTANCE", "mastodon.social")
    base = f"https://{instance}/api/v1"
    try:
        if lens.get("trend"):
            url = f"{base}/trends/statuses"
            params = {"limit": limit}
        else:
            tag = str(lens.get("mastodon_tag", "")).strip().lower().lstrip("#")
            if not tag:
                log.warning("  mastodon: lente sin mastodon_tag y sin trend; se omite")
                return []
            url = f"{base}/timelines/tag/{tag}"
            params = {"limit": limit}
        r = _get(url, params=params)
        data = r.json()
        posts = data if isinstance(data, list) else data.get("data", [])
    except Exception as ex:
        log.warning("  mastodon: fallo al consultar %s: %s", instance, ex)
        return []
    items = []
    for p in posts[:limit]:
        eff = _mastodon_effective(p)
        acc = eff.get("account", {}) or {}
        username = acc.get("acct") or acc.get("username", "")
        author_url = acc.get("url", "")
        pid = eff.get("id", "") or p.get("id", "")
        post_url = eff.get("url") or eff.get("uri") or (f"{author_url}/{pid}" if author_url else "")
        text = _clean_text(eff.get("content") or "")
        title = text[:90] + ("…" if len(text) > 90 else "") or f"post {pid}"
        created = eff.get("created_at", "")
        is_repost = eff is not p
        items.append(NewsItem(
            title=title,
            url=post_url,
            source_id=source.id,
            source_name=nombre_con_plataforma(username and f"@{username}", source.name),
            tier=source.tier,
            published=_parse_date(created),
            summary=text,
            image=_mastodon_image(eff.get("media_attachments") or []),
            extra={"kind": "post", "network": "mastodon",
                   "likes": eff.get("favourites_count", 0),
                   "reposts": eff.get("reblogs_count", 0),
                   "author": username, "is_repost": is_repost},
        ))
    log.info("  %-16s [lente:%s] -> %d posts", source.id,
             lens.get("name", "?"), len(items))
    return items


# --- Bluesky / AT Protocol (gratis, requiere app password) ------------------
def _bluesky_image(post: dict) -> Optional[str]:
    """Primera imagen de un post Bluesky (fullsize). Cubre embed.images y embed.external."""
    embed = post.get("embed") if isinstance(post, dict) else None
    if not isinstance(embed, dict):
        return None
    # app.bsky.embed.images: lista de imágenes propias.
    for img in (embed.get("images") or []):
        if isinstance(img, dict):
            url = _valid_image_url(img.get("fullsize") or img.get("thumb"))
            if url:
                return url
    # app.bsky.embed.external: tarjeta con miniatura (enlace previsualizado).
    ext = embed.get("external")
    if isinstance(ext, dict):
        url = _valid_image_url(ext.get("thumb"))
        if url:
            return url
    return None


_bluesky_jwt: str | None = None


def _bluesky_auth() -> str | None:
    """Autentica en Bluesky y devuelve el accessJwt. Cacheado por corrida."""
    global _bluesky_jwt
    if _bluesky_jwt:
        return _bluesky_jwt
    import os
    identifier = os.getenv("BLUESKY_IDENTIFIER")
    password = os.getenv("BLUESKY_APP_PASSWORD")
    if not (identifier and password):
        log.warning("  bluesky: falta BLUESKY_IDENTIFIER o BLUESKY_APP_PASSWORD en .env")
        return None
    try:
        r = requests.post(
            "https://bsky.social/xrpc/com.atproto.server.createSession",
            json={"identifier": identifier, "password": password},
            timeout=25,
        )
        r.raise_for_status()
        _bluesky_jwt = r.json().get("accessJwt")
        return _bluesky_jwt
    except Exception as ex:
        log.warning("  bluesky: fallo createSession: %s", ex)
        return None


def fetch_bluesky(source: Source, lens: dict, limit: int) -> list[NewsItem]:
    """Bluesky: feed What's Hot o searchPosts según la lente. Requiere auth."""
    jwt = _bluesky_auth()
    if not jwt:
        return []
    base_public = "https://public.api.bsky.app/xrpc"
    headers = {"Authorization": f"Bearer {jwt}"}
    try:
        if lens.get("trend"):
            # Feed "What's Hot": público, sin auth. DID verificado en vivo 2026-06-23.
            url = f"{base_public}/app.bsky.feed.getFeed"
            params = {
                "feed": "at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/whats-hot",
                "limit": limit,
            }
        else:
            query = str(lens.get("query", "")).strip()
            if not query:
                log.warning("  bluesky: lente sin query y sin trend; se omite")
                return []
            # searchPosts requiere el appview autenticado (api.bsky.app, no el público).
            url = "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts"
            params = {"q": query, "sort": "top", "limit": limit}
        r = _get(url, params=params, timeout=25, headers=headers)
        data = r.json()
        raw_posts = data.get("feed", data.get("posts", [])) if isinstance(data, dict) else []
    except Exception as ex:
        log.warning("  bluesky: fallo API: %s", ex)
        return []
    items = []
    for entry in raw_posts[:limit]:
        post = entry.get("post", entry) if isinstance(entry, dict) else entry
        author = post.get("author", {}) or {}
        handle = author.get("handle", "")
        rkey_raw = str((post.get("uri") or "").split("/")[-1]) if post.get("uri") else ""
        tid = post.get("cid", "")
        post_url = f"https://bsky.app/profile/{handle}/post/{rkey_raw}" if handle and rkey_raw else ""
        text = (post.get("record", {}).get("text") if isinstance(post.get("record"), dict) else "") or ""
        title = text[:90] + ("…" if len(text) > 90 else "") or f"post {tid}"
        created = post.get("record", {}).get("createdAt", "") if isinstance(post.get("record"), dict) else ""
        items.append(NewsItem(
            title=title,
            url=post_url,
            source_id=source.id,
            source_name=nombre_con_plataforma(handle and f"@{handle}", source.name),
            tier=source.tier,
            published=_parse_date(created),
            summary=text,
            image=_bluesky_image(post),
            extra={"kind": "post", "network": "bluesky",
                   "likes": post.get("likeCount", 0),
                   "reposts": post.get("repostCount", 0),
                   "author": handle, "is_repost": False},
        ))
    log.info("  %-16s [lente:%s] -> %d posts", source.id,
             lens.get("name", "?"), len(items))
    return items


# --- House posts: cuentas propias de Sibylla ---------------------------------
def _fetch_house_mastodon(handle: str) -> list[NewsItem]:
    """Feed de una cuenta Mastodon (incluye reposts/blogs)."""
    import os
    instance = os.getenv("MASTODON_INSTANCE", "mastodon.social")
    handle_clean = handle.lstrip("@").strip()
    base = f"https://{instance}/api/v1"
    # Resolver account id
    try:
        r = _get(f"{base}/accounts/lookup", params={"acct": handle_clean})
        acc = r.json()
        acc_id = acc.get("id")
        if not acc_id:
            return []
    except Exception as ex:
        log.warning("  house/mastodon: lookup falló para %s: %s", handle, ex)
        return []
    try:
        r = _get(f"{base}/accounts/{acc_id}/statuses",
                 params={"limit": 10, "exclude_replies": "false"})
        posts = r.json()
    except Exception as ex:
        log.warning("  house/mastodon: statuses falló para %s: %s", handle, ex)
        return []
    items = []
    for p in posts[:10]:
        eff = _mastodon_effective(p)
        acc = eff.get("account", {}) or {}
        username = acc.get("acct") or acc.get("username", "") or acc.get("display_name", "")
        pid = eff.get("id", "") or p.get("id", "")
        post_url = eff.get("url") or eff.get("uri") or ""
        text = _clean_text(eff.get("content") or "")
        title = text[:90] + ("…" if len(text) > 90 else "") or f"post {pid}"
        created = eff.get("created_at", "")
        is_repost = eff is not p  # p traía reblog -> esta tarjeta muestra un boost
        # feed_ts: hora de la actividad en la cuenta (el boost externo si es
        # repost, el propio post si no). Ordena por recencia sin tocar la fecha
        # visible (`published` sigue siendo la del post original).
        feed_ts = _parse_date(p.get("created_at", "")) or _parse_date(created)
        items.append(NewsItem(
            title=title,
            url=post_url,
            source_id="mastodon",
            source_name=nombre_con_plataforma(f"@{username}", "Mastodon"),
            tier=3,
            published=_parse_date(created),
            summary=text,
            image=_mastodon_image(eff.get("media_attachments") or []),
            extra={"kind": "post", "network": "mastodon", "house": True,
                   "likes": eff.get("favourites_count", 0),
                   "reposts": eff.get("reblogs_count", 0),
                   "author": username, "is_repost": is_repost,
                   "feed_ts": feed_ts},
        ))
    return items


def _fetch_house_bluesky(handle: str) -> list[NewsItem]:
    """Feed de una cuenta Bluesky (incluye reposts nativos)."""
    jwt = _bluesky_auth()
    if not jwt:
        return []
    try:
        r = _get(
            "https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed",
            params={"actor": handle, "limit": 10},
            headers={"Authorization": f"Bearer {jwt}"},
            timeout=25,
        )
        data = r.json()
        feed = data.get("feed", [])
    except Exception as ex:
        log.warning("  house/bluesky: falló para %s: %s", handle, ex)
        return []
    items = []
    for entry in feed[:10]:
        post = entry.get("post", entry) if isinstance(entry, dict) else entry
        author = post.get("author", {}) or {}
        h = author.get("handle", "")
        rkey_raw = str((post.get("uri") or "").split("/")[-1]) if post.get("uri") else ""
        post_url = f"https://bsky.app/profile/{h}/post/{rkey_raw}" if h and rkey_raw else ""
        text = (post.get("record", {}).get("text") if isinstance(post.get("record"), dict) else "") or ""
        title = text[:90] + ("…" if len(text) > 90 else "") or "post"
        created = post.get("record", {}).get("createdAt", "") if isinstance(post.get("record"), dict) else ""
        reason = entry.get("reason") if isinstance(entry, dict) else None
        is_repost = bool(reason)
        # feed_ts: hora de la actividad en la cuenta (el repost si lo es, vía
        # `reason.indexedAt`; el propio post si no). No altera la fecha visible.
        feed_iso = (reason.get("indexedAt") if isinstance(reason, dict) else "") or created
        feed_ts = _parse_date(feed_iso)
        items.append(NewsItem(
            title=title,
            url=post_url,
            source_id="bluesky",
            source_name=nombre_con_plataforma(f"@{h}", "Bluesky"),
            tier=3,
            published=_parse_date(created),
            summary=text,
            image=_bluesky_image(post),
            extra={"kind": "post", "network": "bluesky", "house": True,
                   "likes": post.get("likeCount", 0),
                   "reposts": post.get("repostCount", 0),
                   "author": h, "is_repost": is_repost,
                   "feed_ts": feed_ts},
        ))
    return items


def _x_monthly_budget() -> int:
    """Tope mensual de lecturas de X (x_twitter.monthly_read_budget; def. 300)."""
    try:
        from .config import load_registry, index_by_id
        _, sources = load_registry()
        x = index_by_id(sources).get("x_twitter")
        if x:
            return int(x.raw.get("monthly_read_budget", 300) or 300)
    except Exception:  # noqa: BLE001
        pass
    return 300


def _x_house_cache_path():
    from .config import ROOT
    return ROOT / "data" / "x_house.json"


def _x_house_to_cache(it: NewsItem) -> dict:
    """Serializa un house item de X a JSON (para data/x_house.json)."""
    ft = it.extra.get("feed_ts")
    return {
        "title": it.title, "url": it.url, "source_name": it.source_name,
        "published": it.published.isoformat() if it.published else None,
        "summary": it.summary, "image": it.image,
        "likes": it.extra.get("likes", 0), "reposts": it.extra.get("reposts", 0),
        "is_repost": it.extra.get("is_repost", False),
        "feed_ts": ft.isoformat() if ft else None,
    }


def _x_house_from_cache(d: dict, handle: str) -> NewsItem:
    """Reconstruye un house item de X desde el JSON cacheado."""
    return NewsItem(
        title=d.get("title", ""), url=d.get("url", ""), source_id="x_twitter",
        source_name=nombre_con_plataforma(f"@{handle}", "X"), tier=3,
        published=_parse_date(d.get("published") or ""),
        summary=d.get("summary", ""), image=d.get("image"),
        extra={"kind": "post", "network": "x", "house": True,
               "likes": d.get("likes", 0), "reposts": d.get("reposts", 0),
               "author": handle, "is_repost": d.get("is_repost", False),
               "feed_ts": _parse_date(d.get("feed_ts") or "")},
    )


def _fetch_house_x(handle: str, limit: int = 5) -> list[NewsItem]:
    """Últimas publicaciones (incl. retweets) de la cuenta propia de X.

    DE PAGO: el endpoint de timeline exige `max_results >= 5`, así que cada
    lectura real cuesta 5 posts. Para no repetir el gasto en builds del mismo
    día se cachea el resultado en `data/x_house.json` por FECHA CALENDARIO (UTC):
    la primera corrida del día hace la lectura real; las demás corridas de ese
    mismo día (p. ej. un `workflow_dispatch` manual tras el cron) reutilizan el
    caché. Respeta el tope mensual duro compartido (`data/x_usage.json`). Sin
    token o sin presupuesto devuelve [] (degradación elegante).
    """
    import json
    import os
    handle_clean = handle.lstrip("@").strip()
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    cache_path = _x_house_cache_path()
    # 1) Caché del día -> 0 lecturas.
    try:
        c = json.loads(cache_path.read_text(encoding="utf-8"))
        fetched_at = c.get("fetched_at", "")
        if c.get("handle") == handle_clean and fetched_at[:10] == today:
            return [_x_house_from_cache(d, handle_clean) for d in c.get("items", [])]
    except Exception:  # noqa: BLE001
        pass

    bearer = os.getenv("X_BEARER_TOKEN")
    if not bearer:
        log.warning("  house/x: falta X_BEARER_TOKEN en .env; se omite")
        return []
    month, used = _x_load_usage()
    budget = _x_monthly_budget()
    if budget - used < limit:
        log.warning("  house/x: presupuesto del mes agotado (%d/%d); se omite",
                    used, budget)
        return []
    hdr = {"Authorization": f"Bearer {bearer}"}
    # 2) id de la cuenta (un lookup; no devuelve posts, no cuenta como lectura).
    try:
        r = _get(f"https://api.twitter.com/2/users/by/username/{handle_clean}",
                 headers=hdr)
        uid = (r.json().get("data") or {}).get("id")
        if not uid:
            return []
    except Exception as ex:  # noqa: BLE001
        log.warning("  house/x: lookup falló para %s: %s", handle, ex)
        return []
    # 3) timeline (incluye retweets). max_results>=5 es el mínimo de la API.
    params = {
        "max_results": max(5, limit),
        "tweet.fields": "created_at,public_metrics,referenced_tweets",
        "expansions": ("referenced_tweets.id,attachments.media_keys,"
                       "referenced_tweets.id.attachments.media_keys"),
        "media.fields": "url,preview_image_url",
    }
    try:
        r = _get(f"https://api.twitter.com/2/users/{uid}/tweets",
                 params=params, headers=hdr)
        payload = r.json()
    except Exception as ex:  # noqa: BLE001
        log.warning("  house/x: timeline falló para %s: %s", handle, ex)
        return []
    tweets = payload.get("data", []) or []
    _x_save_usage(month, used + len(tweets))  # se cobra por post leído
    incl = {t.get("id"): t for t in payload.get("includes", {}).get("tweets", []) or []}
    media: dict[str, str] = {}
    for m in payload.get("includes", {}).get("media", []) or []:
        mk = m.get("media_key")
        if mk:
            url = _valid_image_url(m.get("url") or m.get("preview_image_url"))
            if url:
                media[mk] = url
    items: list[NewsItem] = []
    for tw in tweets[:limit]:
        # feed_ts: hora de la actividad en la cuenta (del RT si es retweet).
        feed_ts = _parse_date(tw.get("created_at", ""))
        # Desreferenciar retweet -> tweet original (enlace/contenido/imagen).
        ref = next((rt for rt in (tw.get("referenced_tweets") or [])
                    if rt.get("type") == "retweeted"), None)
        is_repost = ref is not None
        eff = incl.get(ref.get("id")) if ref else None
        eff = eff or tw
        text = eff.get("text", "")
        oid = eff.get("id", "") or tw.get("id", "")
        img = None
        for mk in (eff.get("attachments", {}) or {}).get("media_keys", []) or []:
            if mk in media:
                img = media[mk]
                break
        post_url = f"https://x.com/i/web/status/{oid}" if oid else ""
        pm = eff.get("public_metrics", {}) or {}
        items.append(NewsItem(
            title=(text[:90] + ("…" if len(text) > 90 else "")) or f"post {oid}",
            url=post_url,
            source_id="x_twitter",
            source_name=nombre_con_plataforma(f"@{handle_clean}", "X"),
            tier=3,
            published=_parse_date(eff.get("created_at", "")),
            summary=text,
            image=img,
            extra={"kind": "post", "network": "x", "house": True,
                   "likes": pm.get("like_count", 0),
                   "reposts": pm.get("retweet_count", 0),
                   "author": handle_clean, "is_repost": is_repost,
                   "feed_ts": feed_ts},
        ))
    # 4) Guardar caché (best-effort; no rompe si falla).
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(json.dumps({
            "handle": handle_clean,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
            "items": [_x_house_to_cache(it) for it in items],
        }), encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass
    return items


def fetch_house_posts(accounts: list[dict], include_x: bool = False) -> list[NewsItem]:
    """Consulta el feed de cada cuenta propia, incluyendo reposts.

    `accounts`: [{"network": "bluesky", "handle": "sibylla.cl"}, ...]
    Devuelve ítems con `extra["house"]=True`. Cada cuenta que falla se aísla.
    X es DE PAGO: solo se consulta si `include_x` (lo cablea `--with-x`).
    """
    items: list[NewsItem] = []
    for acc in accounts:
        net = str(acc.get("network", "")).strip().lower()
        handle = str(acc.get("handle", "")).strip()
        if not net or not handle:
            continue
        try:
            if net == "mastodon":
                items.extend(_fetch_house_mastodon(handle))
            elif net == "bluesky":
                items.extend(_fetch_house_bluesky(handle))
            elif net == "x" or net == "x_twitter":
                # X house solo con --with-x (X es de pago por uso). Sin él, se
                # omite limpio y Mastodon+Bluesky cubren las 2 tarjetas.
                if include_x:
                    items.extend(_fetch_house_x(handle))
            else:
                log.warning("  house: red desconocida '%s' para %s; se omite", net, handle)
        except Exception as ex:  # noqa: BLE001
            log.warning("  house/%s: %s FALLÓ: %s", net, handle, ex)
    return items


# --- X / Twitter (DE PAGO: recent search con tope de presupuesto) -----------
def _x_usage_path():
    from .config import ROOT
    return ROOT / "data" / "x_usage.json"


def _x_load_usage() -> tuple[str, int]:
    import json
    month = datetime.now(timezone.utc).strftime("%Y-%m")
    try:
        d = json.loads(_x_usage_path().read_text(encoding="utf-8"))
        if d.get("month") == month:
            return month, int(d.get("reads", 0))
    except Exception:  # noqa: BLE001
        pass
    return month, 0


def _x_save_usage(month: str, reads: int) -> None:
    import json
    p = _x_usage_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"month": month, "reads": reads}), encoding="utf-8")


def x_usage_reads() -> int:
    """Devuelve las lecturas acumuladas de X en el mes actual (0 si no hay archivo)."""
    _, reads = _x_load_usage()
    return reads


def _x_recent_cache_path():
    from .config import ROOT
    return ROOT / "data" / "x_recent.json"


def _x_recent_to_cache(it: NewsItem) -> dict:
    """Serializa un post orgánico de X a JSON (para data/x_recent.json)."""
    return {
        "title": it.title, "url": it.url,
        "source_id": it.source_id, "source_name": it.source_name, "tier": it.tier,
        "published": it.published.isoformat() if it.published else None,
        "summary": it.summary, "image": it.image,
        "likes": it.extra.get("likes"), "reposts": it.extra.get("reposts"),
        "author": it.extra.get("author", ""), "curated": it.extra.get("curated", False),
    }


def _x_recent_from_cache(d: dict) -> NewsItem:
    """Reconstruye un post orgánico de X desde el JSON cacheado."""
    return NewsItem(
        title=d.get("title", ""), url=d.get("url", ""),
        source_id=d.get("source_id", "x_twitter"),
        source_name=d.get("source_name", ""), tier=int(d.get("tier", 3)),
        published=_parse_date(d.get("published") or ""),
        summary=d.get("summary", ""), image=d.get("image"),
        extra={"kind": "post", "network": "x",
               "likes": d.get("likes"), "reposts": d.get("reposts"),
               "author": d.get("author", ""), "curated": d.get("curated", False)},
    )


def fetch_x(source: Source, query: str, limit: int, monthly_budget: int,
            curated_handles: frozenset[str] = frozenset(),
            freshness_hours: int = 48) -> list[NewsItem]:
    """Recent search de X. DE PAGO (~$0.005/post leído). Tope mensual DURO.

    Solo lee si queda presupuesto del mes (persistido en data/x_usage.json).
    `curated_handles` (en minúsculas, sin @) marca los posts de cuentas de alta
    señal con `extra["curated"]=True` para que el ranking social los anteponga.
    `freshness_hours` acota la ventana (recent search llega hasta 7 días).

    Se cachea el resultado en `data/x_recent.json` por FECHA CALENDARIO (UTC) +
    query exacta: la primera corrida del día hace la lectura real; las demás
    corridas de ese mismo día (p. ej. un `workflow_dispatch` manual tras el cron)
    reutilizan el caché y no gastan presupuesto. Si cambian las cuentas curadas
    o la lente del día, la query cambia y el caché se invalida solo.
    """
    query_full = f"({query}) -is:retweet -is:reply -job -hiring -\"job alert\" lang:en"
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    cache_path = _x_recent_cache_path()
    try:
        c = json.loads(cache_path.read_text(encoding="utf-8"))
        if c.get("date") == today and c.get("query") == query_full:
            log.info("  x_twitter: caché del día (0 lecturas nuevas)")
            return [_x_recent_from_cache(d) for d in c.get("items", [])]
    except Exception:  # noqa: BLE001
        pass

    import os
    bearer = os.getenv("X_BEARER_TOKEN")
    if not bearer:
        log.warning("  x_twitter: falta X_BEARER_TOKEN en .env; se omite")
        return []
    month, used = _x_load_usage()
    remaining = monthly_budget - used
    if remaining < 10:  # recent search exige max_results >= 10
        log.warning("  x_twitter: presupuesto del mes agotado (%d/%d lecturas); se omite",
                    used, monthly_budget)
        return []
    max_results = max(10, min(limit, remaining, 25))
    params = {
        "query": query_full,
        "max_results": max_results,
        "tweet.fields": "created_at,public_metrics,lang,author_id,attachments",
        "expansions": "author_id,attachments.media_keys",
        "user.fields": "username",
        "media.fields": "url,preview_image_url",
    }
    # Ventana de frescura: solo posts recientes (más "buzz" actual, mismo costo).
    if freshness_hours and freshness_hours > 0:
        start = datetime.now(timezone.utc) - timedelta(hours=freshness_hours)
        params["start_time"] = start.strftime("%Y-%m-%dT%H:%M:%SZ")
    r = requests.get(
        "https://api.twitter.com/2/tweets/search/recent",
        params=params, headers={"Authorization": f"Bearer {bearer}"}, timeout=25,
    )
    if r.status_code >= 400:
        log.warning("  x_twitter: HTTP %s %s", r.status_code, r.text[:200])
        return []
    payload = r.json()
    tweets = payload.get("data", []) or []
    # author_id -> username (las expansiones no cuestan lecturas extra).
    users = {u.get("id"): (u.get("username") or "")
             for u in payload.get("includes", {}).get("users", []) or []}
    # media_key -> URL de imagen (foto). El video trae preview_image_url.
    media: dict[str, str] = {}
    for m in payload.get("includes", {}).get("media", []) or []:
        mk = m.get("media_key")
        if not mk:
            continue
        # type=="photo" -> url; video/anim_gif -> preview_image_url.
        url = _valid_image_url(m.get("url") or m.get("preview_image_url"))
        if url:
            media[mk] = url
    _x_save_usage(month, used + len(tweets))  # se cobra por post leído
    items = []
    for tw in tweets:
        text = tw.get("text", "")
        tid = tw.get("id")
        m = tw.get("public_metrics", {}) or {}
        username = users.get(tw.get("author_id"), "")
        curated = username.lower() in curated_handles
        # Primera foto adjunta al tweet (si la hay).
        img = None
        for mk in (tw.get("attachments", {}) or {}).get("media_keys", []) or []:
            if mk in media:
                img = media[mk]
                break
        post_url = (f"https://x.com/{username}/status/{tid}" if username
                    else f"https://x.com/i/web/status/{tid}")
        items.append(NewsItem(
            title=(text[:90] + ("…" if len(text) > 90 else "")) or f"post {tid}",
            url=post_url,
            source_id=source.id,
            source_name=nombre_con_plataforma(username and f"@{username}", source.name),
            tier=source.tier,
            published=_parse_date(tw.get("created_at")),
            summary=text,
            image=img,
            extra={"kind": "post", "network": "x",
                   "likes": m.get("like_count"),
                   "reposts": m.get("retweet_count"),
                   "author": username, "curated": curated},
        ))
    n_cur = sum(1 for it in items if it.extra.get("curated"))
    log.info("  %-16s -> %d posts (%d curados; lecturas del mes: %d/%d)",
             source.id, len(tweets), n_cur, used + len(tweets), monthly_budget)
    # Guardar caché del día (best-effort; no rompe si falla).
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(json.dumps({
            "date": today,
            "query": query_full,
            "items": [_x_recent_to_cache(it) for it in items],
        }), encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass
    return items


def _build_nacional_gnews_query(source: Source) -> str:
    """Consulta única de Google News para los medios CL sin RSS nativo.

    Une los dominios de `sites` con `site:a OR site:b …` y acota la ventana con
    `when:Nd` (N = `freshness_days`). Devuelve "" si no hay dominios."""
    sites = [s.strip() for s in (source.raw.get("sites") or []) if s.strip()]
    if not sites:
        return ""
    days = int(source.raw.get("freshness_days", 1) or 1)
    return "(" + " OR ".join(f"site:{s}" for s in sites) + f") when:{days}d"


QUERY_SOURCES = {"arxiv_api", "pubmed_eutils", "hacker_news", "google_news_rss"}

# Fuentes que alimentan "Voces de la red" (cada una se consulta con UNA lente,
# no por tema). Los ítems van sin `topics` y se seleccionan en `_select_social`.
SOCIAL_API_SOURCES = {"mastodon", "bluesky"}


def fetch_source(source: Source, topic_cfgs: list[tuple[str, dict]], limit: int) -> list[NewsItem]:
    """Dispatcher: enruta a cada fetcher y etiqueta los ítems por tema.

    - Fuentes por consulta (arXiv/PubMed/HN/Google News): una búsqueda por tema.
    - Medios por RSS: se baja el feed una vez y se clasifica cada ítem por relevancia.
    Cada fuente que falla solo registra un warning; nunca rompe la corrida.
    """
    topics = [t for t, _ in topic_cfgs]
    items: list[NewsItem] = []

    if source.id == "x_twitter":
        # X NO enriquece los temas: va solo a "Voces de la red". Una SOLA consulta
        # por corrida. La lente (elegida al azar por día) determina el tema de
        # las palabras clave; las cuentas curadas siempre entran.
        budget = int(source.raw.get("monthly_read_budget", 300) or 300)
        freshness = int(source.raw.get("social_freshness_hours", 48) or 48)
        handles = [h.strip().lstrip("@")
                   for h in (source.raw.get("curated_accounts") or []) if h.strip()]
        curated_set = frozenset(h.lower() for h in handles)
        # Elegir lente para X (misma semilla que las otras redes)
        sc = load_social_config()
        lenses = sc.get("lenses", [])
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        lens = pick_lens("x_twitter", lenses, today) if lenses else {}
        x_topic = lens.get("x_topic", "")
        cfg = TOPIC_CONFIG.get(x_topic, {})
        keywords = cfg.get("news", "") if cfg else ""
        if not keywords:
            keywords = (source.raw.get("social_query") or "").strip()
        # Armar query: cuentas curadas OR keywords de la lente
        parts: list[str] = []
        if handles:
            parts.append("(" + " OR ".join(f"from:{h}" for h in handles) + ")")
        if keywords:
            parts.append(f"({keywords})")
        query = " OR ".join(parts) if parts else keywords
        try:
            items.extend(fetch_x(source, query, limit, budget,
                                 curated_handles=curated_set, freshness_hours=freshness))
        except Exception as ex:  # noqa: BLE001
            log.warning("  x_twitter FALLÓ: %s", safe_error(ex))
        return items

    if source.id in SOCIAL_API_SOURCES:
        # Mastodon, Bluesky: una lente al azar por red (estable en el día),
        # una sola consulta. Ítems SIN topic (van solo a "Voces de la red").
        try:
            sc = load_social_config()
            lenses = sc.get("lenses", [])
            if not lenses:
                log.warning("  %-16s: sin lentes configurados; se omite", source.id)
                return []
            today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            lens = pick_lens(source.id, lenses, today)
            if source.id == "mastodon":
                items.extend(fetch_mastodon(source, lens, limit))
            elif source.id == "bluesky":
                items.extend(fetch_bluesky(source, lens, limit))
        except Exception as ex:  # noqa: BLE001
            log.warning("  %-16s FALLÓ: %s", source.id, safe_error(ex))
        return items

    if source.id == "google_news_nacional":
        # Una sola consulta `site:` combinada para los regionales CL sin RSS.
        # Independiente de las keywords de tema: van todos al tema 'nacional'.
        try:
            query = _build_nacional_gnews_query(source)
            if query:
                lang = source.raw.get("lang") or "es-419"
                country = source.raw.get("country") or "CL"
                got = fetch_googlenews(source, query, max(limit, 20), lang=lang, country=country)
                scope = source.raw.get("scope", "")
                for it in got:
                    it.topics = ["nacional"]
                    it.extra["scope"] = scope
                items.extend(got)
                log.info("  %-16s [nacional] -> %d ítems (site: GN)", source.id, len(got))
        except Exception as ex:  # noqa: BLE001
            log.warning("  %-16s [nacional] FALLÓ: %s", source.id, safe_error(ex))
        return items

    if source.raw.get("category") == "youtube":
        # Canal de YouTube -> sección Divulgación. Fetcher propio (reintentos +
        # caché + miniatura por videoId). Solo se ingiere si se pidió el tema.
        if "divulgacion" not in topics:
            return items
        try:
            got = fetch_youtube(source, max(limit, 15))
            for it in got:
                it.topics = ["divulgacion"]
            items.extend(got)
            log.info("  %-16s [youtube] -> %d videos", source.id, len(got))
        except Exception as ex:  # noqa: BLE001
            log.warning("  %-16s [youtube] FALLÓ: %s", source.id, safe_error(ex))
        return items

    if source.id in QUERY_SOURCES:
        for topic, cfg in topic_cfgs:
            try:
                if source.id == "arxiv_api" and cfg.get("arxiv"):
                    got = fetch_arxiv(source, cfg["arxiv"], limit)
                elif source.id == "pubmed_eutils" and cfg.get("pubmed") and cfg.get("news"):
                    got = fetch_pubmed(source, cfg["news"], limit)
                elif source.id == "hacker_news" and cfg.get("hn"):
                    got = fetch_hackernews(source, cfg["hn"], limit)
                elif source.id == "google_news_rss" and cfg.get("news"):
                    got = [it for it in fetch_googlenews(source, cfg["news"], limit)
                           if is_relevant(it.title, topic)]
                else:
                    continue  # esta fuente no sirve este tema (p. ej. 'nacional')
                for it in got:
                    it.topics = [topic]
                items.extend(got)
                log.info("  %-16s [%s] -> %d ítems", source.id, topic, len(got))
            except Exception as ex:  # noqa: BLE001  (aislamos cada fuente)
                log.warning("  %-16s [%s] FALLÓ: %s", source.id, topic, safe_error(ex))

    elif source.type in ("rss", "atom") and source.url:
        try:
            # Acota a los temas que la fuente declara servir (`topics:` en
            # sources.yaml); si no declara ninguno, sirve todos los pedidos. Evita
            # que un medio nacional se cuele en temas de ciencia y viceversa
            # (clave porque 'nacional' no tiene keywords → casaría con todo).
            allowed = source.topics or topics
            topics_for_source = [t for t in topics if t in allowed]
            scope = source.raw.get("scope", "")
            raw = fetch_generic_rss(source, max(limit, 25))
            for it in raw:
                matched = classify_topics(it.title, it.summary, topics_for_source)
                if matched:
                    it.topics = matched[:1]
                    if scope:
                        it.extra["scope"] = scope
                    items.append(it)
            log.info("  %-16s [rss] -> %d/%d relevantes", source.id, len(items), len(raw))
        except Exception as ex:  # noqa: BLE001
            log.warning("  %-16s [rss] FALLÓ: %s", source.id, safe_error(ex))

    return items
