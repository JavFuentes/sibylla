# Functions de Sibylla

Mantiene `agregados/conteos` con `{cardId: {l, d, c, la}}` para que el sitio lea
un solo documento por visita y el build pueda hornear el orden social inicial.
`l` suma los «me gusta» con cuenta (`votes`) y sin cuenta (`votosAnonimos`); `la`
es sólo la parte sin cuenta, que pesa menos en el orden.

## Sólo tarjetas reales

La función no abre una entrada nueva en `agregados/conteos` para una tarjeta que
no esté en `https://sibylla.cl/tarjetas-vigentes.json`, la lista que publica el
build con los ids que la portada ofrece para votar (`tarjetas.js`). Las tarjetas
que ya tenían entrada se siguen actualizando. Sin el filtro, votos a ids
inventados podrían llenar el documento hasta su tope de 1 MiB. Si la lista no se
puede leer, no se abren entradas nuevas; el siguiente voto sobre esa tarjeta
recalcula su conteo completo.

Pruebas (sin red): `npm --prefix functions test`.

## Deploy manual

```bash
npm --prefix functions install
firebase deploy --only functions
```

## Seed inicial

Los votos existentes de Fase 1 no disparan los triggers hasta que alguien vuelve
a votar. Tras el primer deploy:

```bash
gcloud auth application-default login
npm --prefix functions run seed
```

Si un contador deriva, volver a correr el seed reconstruye `agregados/conteos`.

## Cuenta oficial

Los nombres reservados (`nombreReservado()` en `firestore.rules`) sólo los puede
usar una cuenta con el custom claim `oficial`. Sus comentarios con ese nombre
llevan la insignia «Oficial». El claim se pone y se quita a mano:

```bash
gcloud auth application-default login
node functions/oficial.js UID            # pone el claim
node functions/oficial.js UID --quitar   # lo quita
```

La cuenta recibe el cambio al renovar su token: cerrar sesión y volver a entrar, o
esperar hasta una hora.

## Backfill de hilos

`backfill-hilos.js` es una migración one-shot de la Fase social 3. Debe correrse una vez después de desplegar la función actualizada y antes de publicar el cliente nuevo:

```bash
gcloud auth application-default login
node functions/backfill-hilos.js
```

La migración añade `parent: null` a comentarios antiguos e inicializa `l`, `d` y `respuestas` cuando faltan.
