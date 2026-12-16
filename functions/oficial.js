// Pone o quita el custom claim `oficial`, que permite comentar con un nombre
// reservado y con la insignia (ver firmaValida() en firestore.rules).
//
// Uso:
//   gcloud auth application-default login
//   node functions/oficial.js UID [--quitar]
//
// El UID se ve en la consola de Firebase, en Authentication. No se imprime el
// correo de la cuenta.

const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

initializeApp({ credential: applicationDefault(), projectId: 'sibylla-a81d2' });

async function main() {
  const [uid, opcion] = process.argv.slice(2);
  if (!uid || uid.startsWith('-') || (opcion && opcion !== '--quitar')) {
    throw new Error('Uso: node functions/oficial.js UID [--quitar]');
  }
  const user = await getAuth().getUser(uid);
  // setCustomUserClaims reemplaza todos los claims: se conservan los demás.
  const claims = { ...(user.customClaims || {}) };
  if (opcion === '--quitar') delete claims.oficial;
  else claims.oficial = true;
  await getAuth().setCustomUserClaims(uid, claims);
  const despues = await getAuth().getUser(uid);
  console.log(`[oficial] ${user.displayName || '(sin nombre)'}: claims = ${JSON.stringify(despues.customClaims || {})}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
