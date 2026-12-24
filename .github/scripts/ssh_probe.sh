#!/usr/bin/env bash
# ¿Responde por SSH el hosting desde ESTA máquina de Actions?
#
# A veces el hosting no le contesta a una máquina en concreto, y entonces
# insistir desde ella no sirve: la siguiente entra a la primera. Por eso cada job
# de deploy pregunta esto ANTES de generar nada y, si la respuesta es no, sus
# demás pasos se omiten y sigue el job «-2» (y luego el «-3»), que GitHub ejecuta
# en otra máquina.
#
# Escribe `conecto=true|false` en $GITHUB_OUTPUT. Que no conecte no es un error,
# salvo con ULTIMO_INTENTO=true: ahí ya no queda otra máquina y la corrida falla.
#
# Variables: DEPLOY_HOST, DEPLOY_USER, DEPLOY_PORT (opcional) y ULTIMO_INTENTO.
set -euo pipefail
source "$(dirname "$0")/ssh_retry.sh"
RETRIES=2     # pocos a propósito: lo que sirve es cambiar de máquina
PORT="${DEPLOY_PORT:-22}"

probar_ssh() { ssh $SSH_OPTS -p "$PORT" -i ~/.ssh/id_deploy "$DEPLOY_USER@$DEPLOY_HOST" "echo SSH OK"; }

if reintentar "conexión SSH con el hosting" probar_ssh; then
  echo "conecto=true" >> "$GITHUB_OUTPUT"
  exit 0
fi

echo "conecto=false" >> "$GITHUB_OUTPUT"
if [ "${ULTIMO_INTENTO:-false}" = "true" ]; then
  echo "::error::El hosting no respondió por SSH desde ninguna de las máquinas; no se publicó nada."
  exit 1
fi
echo "::notice::El hosting no respondió por SSH a esta máquina; se intenta desde otra."
