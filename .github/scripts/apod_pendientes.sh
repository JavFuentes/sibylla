#!/usr/bin/env bash
# Decide qué APOD le faltan al sitio: el de hoy y los huecos de los últimos días.
#
# Mira los archivos ya publicados por HTTPS, no por SSH: no necesita la clave de
# deploy y sigue funcionando cuando el SSH del host no responde. Escribe en
# $GITHUB_OUTPUT (o en pantalla, si se corre a mano):
#   hoy=true|false        falta publicar el APOD de hoy (UTC)
#   faltantes=<fechas>    días anteriores sin apod-i18n/<fecha>.json
#   desplegar=true|false  hay algo que hacer
#
# Variables: SITIO (por defecto https://sibylla.cl), DIAS (cuántos días hacia
# atrás revisar, por defecto 7) y FORZAR_HOY=true (publicar el de hoy igual).
set -uo pipefail

SITIO="${SITIO:-https://sibylla.cl}"; SITIO="${SITIO%/}"
DIAS="${DIAS:-7}"
[[ "$DIAS" =~ ^[0-9]{1,2}$ ]] || { echo "⚠ DIAS inválido; uso 7."; DIAS=7; }
SALIDA="${GITHUB_OUTPUT:-/dev/stdout}"
# El rescate parte de aquí: lo anterior se deja tal como quedó publicado, aunque
# DIAS alcance más atrás.
RESCATE_DESDE="2026-12-07"
sello=$(date +%s)     # evita que una CDN devuelva una copia vieja

hoy=$(date -u +%F)
falta_hoy=true
publicado=$(curl -fsS -m 20 "$SITIO/apod-i18n.json?t=$sello" \
  | grep -oE '"date": *"[0-9]{4}-[0-9]{2}-[0-9]{2}"' | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}' | head -n 1)
if [ "${FORZAR_HOY:-false}" = "true" ]; then
  echo "→ Disparo manual: el APOD de hoy ($hoy) se publica siempre."
elif [ "$publicado" = "$hoy" ]; then
  echo "→ El APOD de hoy ($hoy) ya está publicado."
  falta_hoy=false
else
  # Si no se pudo leer, se publica: repetir un APOD es inocuo, perderlo no.
  echo "→ Publicado: '${publicado:-no se pudo leer}'; hoy es $hoy: hace falta publicar el de hoy."
fi

faltantes=()
for ((i = 1; i <= 10#$DIAS; i++)); do
  dia=$(date -u -d "-$i day" +%F)
  [[ "$dia" < "$RESCATE_DESDE" ]] && break
  codigo=$(curl -sS -m 20 -o /dev/null -w '%{http_code}' "$SITIO/apod-i18n/$dia.json?t=$sello")
  case "$codigo" in
    200) ;;
    404) faltantes+=("$dia") ;;
    # Sólo un 404 prueba que falta. Con el sitio caído no se regenera nada.
    *) echo "⚠ $dia respondió '$codigo'; dejo de buscar huecos en esta corrida."; break ;;
  esac
done
echo "→ Días anteriores sin publicar: ${faltantes[*]:-ninguno}"

desplegar=false
if [ "$falta_hoy" = true ] || [ "${#faltantes[@]}" -gt 0 ]; then desplegar=true; fi
{
  echo "hoy=$falta_hoy"
  echo "faltantes=${faltantes[*]:-}"
  echo "desplegar=$desplegar"
} >> "$SALIDA"
