# M3UA

Aplicación gratuita para explorar y reproducir TV en directo, TV 24/7 y radio online. No tiene cuentas ni base de datos.

## Uso

```sh
npm ci
npm run dev                  # http://localhost:3000
npm test
npx tsc --noEmit
npm run check:architecture
npm run build && npm start
```

## Catálogos

`/api/catalog` sirve exclusivamente `TV.json`, `TV_24_7.json` y `RADIO.json` de `data/delivery/final/`. Se leen sin modificarlos y deben incluirse en el repositorio que se despliega.

El país de cada registro se calcula al leerlo (`src/modules/catalog/geography.ts` y `stationCountries.ts`) sin deducirlo del idioma ni del servidor.

## Conexión compatible

La reproducción directa sigue siendo la predeterminada. Si falla por contenido mixto o CORS, el botón **Usar conexión compatible** prueba la intermediación del mismo sitio; el botón permite volver a la conexión directa. No modifica la URL del catálogo ni desbloquea fuentes protegidas.

Para habilitarla en Vercel o localmente, configura la variable privada `M3UA_STREAM_PROXY_KEY` con 32 bytes aleatorios en hexadecimal (64 caracteres). Genera un valor con `openssl rand -hex 32`, guárdalo como variable de entorno del servidor para el entorno de despliegue correspondiente y vuelve a desplegar. No lo compartas ni lo incluyas en Git. Sin esta variable la ruta compatible devuelve 503; la reproducción directa no la necesita. Cambiar la clave invalida los enlaces de manifiestos ya emitidos.

La intermediación acepta únicamente canales del catálogo y recursos HLS derivados de sus manifiestos. Los destinos y redirecciones deben coincidir con un dominio y puerto presentes en los catálogos y resolver a IPv4 pública; se bloquean direcciones privadas, IPv6, la propia aplicación y recursos en CDN ajenas. Se admiten manifiestos HLS sin variables, segmentos, claves accesibles y rangos simples. No se añaden credenciales, `Referer` ni `User-Agent` especiales, y no se permiten recursos que requieran otros protocolos o controles de acceso.

HLS usa solicitudes independientes para manifiestos, segmentos y claves. La conexión compatible rechaza con 422 los flujos iniciales sin longitud conocida, como radio continua: requieren una conexión persistente que Vercel no garantiza. Para ellos, usa la conexión directa. Los archivos o segmentos declarados mayores de 32 MiB se rechazan; los recursos HLS sin longitud y los rangos explícitos sin longitud se leen antes de responder, con máximo 8 MiB. Los manifiestos se limitan a 1 MiB, 2.000 recursos y 2 MiB reescritos. Un origen inactivo se desconecta tras 10 segundos; las solicitudes canceladas cierran el origen.

La función configura `maxDuration = 300`: con Fluid Compute, Vercel documenta hasta 300 segundos en Hobby, incluidos los envíos en streaming. Activa Fluid Compute y comprueba el límite de tu proyecto antes de desplegar; no existe transmisión persistente ilimitada. Estos límites pueden impedir la reproducción de algunos recursos, sin modificar la opción directa.

Para contener el consumo, cada instancia admite hasta 8 solicitudes simultáneas y 240 inicios por minuto, con respuesta 429 al superar el límite. **No son límites distribuidos:** varias instancias pueden superar esas cifras. Vercel ofrece [limitación WAF](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting) en todos los planes, con contadores por región y límites y precios según el plan. Si decides usarla, configura en Firewall una regla de ruta `/api/stream`, clave IP y ventana fija; ajusta el umbral según el tráfico HLS real, revisa costes y aplica la regla manualmente. Sin ella no hay límite global fiable. El tráfico y las invocaciones también consumen los límites del plan.

Prueba en un despliegue HTTPS real, incluyendo manifiestos, segmentos, rangos, reconexiones y reproducción; el build local no garantiza la compatibilidad con el proveedor ni con Vercel. La prueba sintética prolongada se ejecuta con `M3UA_TEST_LONG=1 npm test`.

## Estados

Cada canal está Pendiente hasta que se reproduce; al reproducirse queda Activo. Los estados se guardan en `localStorage` de cada navegador (`m3ua-tv-availability-v1`). Los estados Inactivo guardados anteriormente se conservan, pero la aplicación ya no ejecuta comprobaciones que marquen canales como inactivos.

La estructura del código se describe en [docs/architecture/PROJECT_STRUCTURE.md](docs/architecture/PROJECT_STRUCTURE.md).
