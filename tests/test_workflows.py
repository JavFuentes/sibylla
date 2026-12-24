"""Los workflows de deploy cambian de máquina si el hosting no responde por SSH.

Un job al que el hosting no le contesta termina en verde y le deja el trabajo al
siguiente. Si algún paso suyo olvidara el `if`, correría en las dos máquinas: LLM
y lecturas de X pagadas dos veces, o el boletín enviado dos veces.
"""

from pathlib import Path

import pytest
import yaml

WORKFLOWS = Path(__file__).resolve().parent.parent / ".github" / "workflows"
CASOS = [("regenerate.yml", "build-and-deploy"), ("regenerate-apod.yml", "publish-apod")]
CONECTO = "steps.ssh.outputs.conecto == 'true'"


def _jobs(archivo):
    return yaml.safe_load((WORKFLOWS / archivo).read_text(encoding="utf-8"))["jobs"]


@pytest.mark.parametrize("archivo, job", CASOS)
def test_nada_corre_si_el_hosting_no_respondio(archivo, job):
    pasos = _jobs(archivo)[job]["steps"]
    sonda = next(i for i, p in enumerate(pasos) if p.get("id") == "ssh")
    # Antes de saber si hay conexión, sólo lo que hace falta para preguntarlo.
    assert [p["name"] for p in pasos[:sonda]] == ["Checkout", "Preparar clave SSH"]
    assert len(pasos) > sonda + 1
    for paso in pasos[sonda + 1:]:
        condicion = paso.get("if", "")
        assert condicion.endswith(CONECTO), paso["name"]
        assert "||" not in condicion, paso["name"]


@pytest.mark.parametrize("archivo, job", CASOS)
def test_los_respaldos_repiten_el_mismo_trabajo_en_cadena(archivo, job):
    jobs = _jobs(archivo)
    assert set(jobs) == {"chequeo-previo", job, f"{job}-2", f"{job}-3"}
    for previo, respaldo in ((job, f"{job}-2"), (f"{job}-2", f"{job}-3")):
        assert jobs[respaldo]["needs"] == ["chequeo-previo", previo]
        assert jobs[respaldo]["if"] == f"needs.{previo}.outputs.conecto == 'false'"
        for clave in ("runs-on", "timeout-minutes", "outputs", "env", "steps"):
            assert jobs[respaldo].get(clave) == jobs[job].get(clave), clave


@pytest.mark.parametrize("archivo, job", CASOS)
def test_solo_el_ultimo_intento_falla_por_conexion(archivo, job):
    sonda = next(p for p in _jobs(archivo)[job]["steps"] if p.get("id") == "ssh")
    assert sonda["env"]["ULTIMO_INTENTO"] == f"${{{{ github.job == '{job}-3' }}}}"
