# Mis Finanzas VE

PWA de finanzas personales para Venezuela. Se publica con un build estático en GitHub Pages. La sincronización opcional usa Firebase Authentication y Cloud Firestore.

Para configurar la sincronización privada, consulta [SYNC.md](SYNC.md). La actualización conserva los datos locales de todas las instalaciones hasta que cada persona vincula su cuenta.

## Funciones

- **Tasas**: BCV dólar, BCV euro y Binance P2P (USDT/VES), con brecha Binance vs BCV, antigüedad del dato, actualización automática cada 60 s (y al volver a abrir la app) y edición manual.
- **Movimientos**: ingresos y egresos en USD, EUR o Bs., con categoría, nota y fecha; balance por moneda y total valorado en USD (con tasa BCV o Binance a elección).
- **Convertir**: cualquier combinación USD/EUR/Bs. con tasa BCV, Binance o personalizada, y comparación entre fuentes.
- **Cuentas**: saldo de cada cuenta (banco, efectivo…) con nombre y moneda, total en USD; sección independiente que no modifica Movimientos.
- **Deudas**: lo que debes y lo que te deben, con abonos, vencimientos y balance neto en USD; los abonos pueden registrarse también en Movimientos.
- **Metas de ahorro**: objetivo en USD, fecha límite opcional, aportes, progreso y cuánto ahorrar al mes.
- Funciona offline (service worker) y se puede exportar/importar un respaldo JSON.
- Interfaz con temas claro y oscuro; el botón del encabezado cambia entre ambos, y Ajustes permite seguir el tema del teléfono.

## Instalar en el iPhone

1. Ejecuta `npm ci && npm run build` y publica `_site/` en cualquier hosting estático con HTTPS (GitHub Pages, Netlify, Cloudflare Pages…). Los service workers y la instalación requieren HTTPS.
2. Abre la URL en **Safari** → Compartir → **Añadir a pantalla de inicio**.

Local: `npm start` (sirve en http://localhost:8080) y `npm test` para las pruebas.

## Fuentes de tasas

El BCV no publica una API JSON oficial y Binance bloquea las consultas automáticas a sus anuncios P2P (probado: devuelve 403 tanto desde navegador como desde servidores en la nube; no se intenta eludir). Por eso:

| Tarjeta | Fuente | Estado |
|---|---|---|
| BCV Dólar / Euro | `https://ve.dolarapi.com/v1/dolares` y `/v1/euros` (servicio comunitario, `fuente: "oficial"`) | No oficial |
| Binance / Paralelo | Tasa `paralelo` del mismo servicio + un **ajuste** en Bs. configurable en Ajustes | Referencia: verificada a mano contra Binance (1.001 vs 1.004), no es el precio de un anuncio |

Cada fuente falla por separado: si una cae, se muestra el último valor guardado o puedes fijar la tasa a mano (Editar). Verifica con la fuente oficial antes de operaciones importantes.

## Datos y privacidad

Los datos se guardan en el iPhone en dos copias (`localStorage` e IndexedDB); si iOS borra una, la app se recupera de la otra, y pide al navegador almacenamiento persistente. Instalada en la pantalla de inicio, iOS la trata mucho mejor que en una pestaña de Safari.

Eso **no** protege contra borrar la app, cambiar de teléfono o limpiar los datos del sitio. Para eso están el respaldo (se guarda en Archivos / iCloud Drive con la hoja de compartir) y un aviso cada 7 días. La sincronización entre dispositivos está disponible de forma opcional cuando se configura el proyecto Firebase; consulta SYNC.md.

Los montos se guardan como enteros (centavos) y las tasas con 8 decimales usando `BigInt`; no se usa coma flotante para dinero.

## Pendiente / ideas

- Fuente propia/alternativa para BCV y paralelo (menos dependencia de un servicio comunitario).
- Notificaciones push.
- Editar movimientos; categorías propias; gráficos.
