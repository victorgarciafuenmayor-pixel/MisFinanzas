# Sincronización privada

La función es opcional. Hasta que el propietario configure Firebase, la app conserva su comportamiento local y los datos existentes. El código público no contiene contraseñas ni claves de administrador.

## Preparación del proyecto

1. Crea un proyecto Firebase y registra una aplicación web. En Authentication habilita «Correo electrónico y contraseña». Añade el dominio de GitHub Pages de la app a los dominios autorizados.
2. Crea una base Cloud Firestore en modo de producción. Publica las reglas de `firestore.rules` antes de activar la función. Prueba con el simulador que un usuario no puede leer ni escribir rutas de otro UID ni acceder sin verificar su correo.
3. Copia la configuración web del proyecto a `src/firebase-config.js` como objeto `firebaseConfig` (`apiKey`, `authDomain`, `projectId`, `appId`, etc.). Estos identificadores son públicos; la protección está en Authentication y las reglas del servidor.
4. Ejecuta `npm ci`, `npm test` y `npm run build`; publica `_site/`. GitHub Actions ejecuta esos pasos al subir a `main`.

No se requiere Cloud Storage: las capturas JPEG se dividen en documentos privados de Firestore. Esta versión limita el estado financiero a 900 KB y las capturas a 3 MB.

## Primera vinculación

En el dispositivo que tiene los datos correctos, abre Ajustes, crea una cuenta, confirma el correo e inicia sesión. Pulsa «Vincular este dispositivo» y guarda el respaldo que ofrece la app. En el segundo dispositivo, abre la misma app, entra con la misma cuenta y vincúlalo. Si ya tiene registros propios, se guardará un respaldo y se combinarán entradas con identificadores distintos. Una entrada modificada de forma diferente en ambos dispositivos bloquea la combinación para evitar pérdidas.

Los cambios posteriores se envían cuando vuelve la conexión. Si ambos dispositivos editaron mientras estaban desconectados, no se sustituye ninguna versión automáticamente; Ajustes permite guardar un respaldo y seleccionar explícitamente la versión de la nube. El respaldo JSON continúa disponible.

## Privacidad del dispositivo

La copia local permanece en el navegador. El cierre de sesión bloquea la interfaz, pero alguien con acceso al mismo perfil de navegador podría inspeccionar su almacenamiento local con herramientas técnicas. Usa un dispositivo y perfil de confianza. La separación entre usuarios en la nube depende de las reglas de Firestore, no del código visible en GitHub.
