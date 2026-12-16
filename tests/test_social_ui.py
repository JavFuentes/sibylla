"""Contratos estáticos de la interacción social de las tarjetas."""

import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
REGLAS = (ROOT / "firestore.rules").read_text(encoding="utf-8")
TEMPLATE = (ROOT / "sibylla" / "templates" / "index.html.j2").read_text(
    encoding="utf-8"
)
SOCIAL_JS = (ROOT / "static" / "social.js").read_text(encoding="utf-8")


def test_video_embebido_marca_la_tarjeta_antes_de_reemplazar_la_miniatura():
    """Ver un video localmente debe contar como lectura aunque Firebase tarde."""
    marca = "carta.dataset.contenidoVisto = 'true';"
    reemplazo = "a.innerHTML = '';"

    assert marca in TEMPLATE
    assert "sibylla:contenido-visto" in TEMPLATE
    assert TEMPLATE.index(marca) < TEMPLATE.index(reemplazo)


def test_social_reconoce_video_visto_antes_de_cargar():
    """El estado DOM cubre el clic ocurrido antes de inicializar social.js."""
    assert "carta.dataset.contenidoVisto === 'true'" in SOCIAL_JS
    assert "document.addEventListener('sibylla:contenido-visto'" in SOCIAL_JS


def test_video_embebido_se_restaura_en_recarga_y_bfcache():
    """Una recarga no debe conservar ni reanudar el iframe con autoplay."""
    detener = "iframe.removeAttribute('src');"
    vaciar = "a.replaceChildren();"

    assert "data-video-href=" in TEMPLATE
    assert "data-video-image=" in TEMPLATE
    assert "function restaurarVideos()" in TEMPLATE
    assert "window.addEventListener('pagehide', restaurarVideos);" in TEMPLATE
    assert "window.addEventListener('pageshow', restaurarVideos);" in TEMPLATE
    assert TEMPLATE.index(detener) < TEMPLATE.index(vaciar)


def test_contadores_sociales_permanecen_en_flujo_con_separacion():
    """Los conteos no deben volver a quedar pegados bajo los iconos."""
    assert ".soc-btn{ position:relative; width:auto;" in TEMPLATE
    assert "justify-content:center; gap:8px;" in TEMPLATE
    assert ".soc-num{ min-width:1ch;" in TEMPLATE
    assert "bottom:-12px" not in TEMPLATE


def _patron_reglas(funcion):
    """Expresión de una función de firestore.rules, sin el `(?s).*(…).*` con que
    `matches()` (que compara la cadena entera) busca en cualquier parte."""
    m = re.search(
        rf"function {funcion}\(nombre\) \{{\s*return nombre\.lower\(\)"
        r"\.matches\('\(\?s\)\.\*\((.+)\)\.\*'\);", REGLAS)
    assert m, funcion
    return m.group(1).replace("\\\\", "\\")


def test_nombres_reservados_iguales_en_reglas_y_cliente():
    """El cliente avisa con los mismos patrones con que el servidor decide."""
    for funcion, constante in (("nombreReservado", "NOMBRE_RESERVADO"),
                               ("nombreConEnlace", "NOMBRE_CON_ENLACE")):
        m = re.search(rf"^const {constante} = /(.+)/;$", SOCIAL_JS, re.M)
        assert m, constante
        assert m.group(1) == _patron_reglas(funcion)


def test_textos_de_la_firma_llegan_a_la_pagina():
    for clave in ("social_nick_reserved", "social_official_badge"):
        assert f"TXT.{clave}" in SOCIAL_JS
        assert f'"{clave}": t.{clave}' in TEMPLATE


def test_las_consultas_de_votos_filtran_por_la_propia_cuenta():
    """Las reglas rechazan cualquier consulta de votos sin ese filtro."""
    consultas = re.findall(
        r"collection\(db, '(?:votes|commentVotes)'\),\s*(.{0,60})", SOCIAL_JS)
    assert len(consultas) == 2
    assert all(c.startswith("fsApi.where('uid', '==', ") for c in consultas)
