<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/turno-browser-logo-dark.svg">
    <img src="docs/assets/turno-browser-logo-light.svg" alt="turno browser" width="300" height="51">
  </picture>
</p>

<p align="center">
  <b>Un navegador que tus agentes usan con tus cuentas.</b>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/turno-browser"><img alt="npm" src="https://img.shields.io/npm/v/turno-browser?color=2457F5"></a>
  <a href="https://github.com/wimo-dev/turno-browser/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wimo-dev/turno-browser/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="Licencia: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/wimo-dev/turno-browser"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/wimo-dev/turno-browser/badge"></a>
</p>

<p align="center">
  <a href="https://turno.wimo.dev/es"><b>turno.wimo.dev</b></a> · <a href="https://turno.wimo.dev/es/docs/browser">Documentación</a> · <a href="https://turno.wimo.dev/es/releases/browser">Versiones</a> · <a href="https://turno.wimo.dev/es/blog">Blog</a> · <a href="README.md">English</a> · Español
</p>

<p align="center">
  <a href="https://turno.wimo.dev/es"><img src="docs/assets/readme/hero.webp" alt="Una página en la que trabajan dos agentes, cada uno con su cursor, entre dos paneles laterales: uno lista los pasos del agente y el otro dice que es tu turno" width="830"></a>
</p>

```sh
npm install --global turno-browser
turno-browser init
```

Funciona en macOS, Linux y Windows 10 y 11 (x64). El soporte para Windows está en beta.

Tu agente de código recibe un Chrome real, sigiloso y listo para usar, que conserva la sesión de
tus cuentas. Inicia sesión con tus contraseñas, códigos y passkeys sin mostrárselos al modelo, se
mueve y escribe como una persona, hace clic en las casillas de captcha que le permitas y lee una
página con muchos menos tokens. El clic que paga se queda contigo hasta que tú lo cedas.

> **Este repositorio tiene dos herramientas.** Esta página es de **turno browser**.
> **turno CLI** (una cuenta por carpeta de proyecto y un solo gateway MCP para tus agentes de
> código) tiene su propia página: [packages/turno](packages/turno/README.es.md) ·
> [turno-cli.wimo.dev](https://turno-cli.wimo.dev/es)

## Qué hace

turno browser es un servidor MCP. Maneja el Chrome instalado en tu máquina (o Brave o Edge) con un
perfil persistente por identidad.

<table>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/identities"><img src="docs/assets/readme/signed-in.webp" alt="Tres identidades, personal, work y client, cada una un orbe con sus colores; work tiene la sesión iniciada y el puntero del agente" width="400"></a>

**Con tu sesión iniciada**

Cada identidad es un perfil real de Chrome que conserva sus cookies. Inicias sesión a mano una vez y el agente trabaja ahí después. [Identidades](https://turno.wimo.dev/es/docs/browser/identities)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/vault"><img src="docs/assets/readme/secrets.webp" alt="Un campo de contraseña lleno con un candado; debajo, lo que recibe el modelo en su lugar: [vault: mail password]" width="400"></a>

**Tus contraseñas no llegan al modelo**

El agente inicia sesión con las contraseñas, los códigos de un solo uso y las passkeys de tu bóveda, y los resultados ocultan los valores. Las capturas de pantalla tapan los campos con una contraseña, un código, un número de tarjeta o un secreto. [Bóveda](https://turno.wimo.dev/es/docs/browser/vault)

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/actions#human-like-input"><img src="docs/assets/readme/stealth.webp" alt="El recorrido de un puntero hasta un botón: una curva que lo pasa un poco y regresa; debajo, teclas con pausas desiguales" width="400"></a>

**Stealth**

El Chrome instalado en tu máquina, con un puntero que recorre una curva y texto escrito tecla por tecla. En páginas públicas de detección no falló ninguna de las 31 pruebas de Sannysoft, marcó 0% headless en CreepJS y pasó 16 de 16 en rebrowser ([cómo](#medido)). [Puntero y teclado como los de una persona](https://turno.wimo.dev/es/docs/browser/actions#human-like-input)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/natural-language-and-captchas#captcha-solving"><img src="docs/assets/readme/captchas.webp" alt="Tres tipos de verificación: una casilla marcada con el puntero encima, un deslizador casi al final y un botón que se mantiene presionado" width="400"></a>

**Captchas**

Con `--consent full`, el navegador hace clic en la casilla de Turnstile o hCaptcha con la entrada propia de Chrome; agrega `--last-click true` y los clics que pagan siguen siendo tuyos. Un rompecabezas de imágenes va al servicio que configures, si lo hay, o a ti. Los deslizadores y los botones de mantener presionado tienen [sus propios interruptores](#stealth-captchas-y-red). [Resolución de captchas](https://turno.wimo.dev/es/docs/browser/natural-language-and-captchas#captcha-solving)

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/actions#snapshots"><img src="docs/assets/readme/tokens.webp" alt="Una página dibujada como muchas líneas grises y unas pocas brillantes; una flecha lleva a una lista corta solo con las brillantes, cada una con su ref" width="400"></a>

**Menos tokens**

Un snapshot compacto conserva cada elemento sobre el que el agente puede actuar, con su ref. La portada de Hacker News pasa de 12,238 tokens a 3,786, y una página que sigue siendo larga llega como un índice. [Snapshots](https://turno.wimo.dev/es/docs/browser/actions#snapshots)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/actions#actions"><img src="docs/assets/readme/speed.webp" alt="Veinte acciones lado a lado en una sola cápsula, con el nombre browser_batch debajo" width="400"></a>

**Pasos más rápidos**

La espera después de una acción termina en cuanto la página responde y queda quieta. En nuestras páginas de prueba locales, el commit que trajo esta espera, junto con otros tres cambios, bajó un clic de 842 ms a 419 ms en la mediana. Una sola llamada puede correr hasta 20 acciones. [Acciones](https://turno.wimo.dev/es/docs/browser/actions#actions)

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/live-view"><img src="docs/assets/readme/your-turn.webp" alt="Un botón de pago de $95.50 con un anillo ámbar: el puntero del agente se detuvo antes y el orbe de una persona está sobre él" width="400"></a>

**Tú sigues al mando**

El agente te pregunta antes de un clic que hace un pedido, paga, envía, publica o confirma un borrado, salvo que le cedas ese clic con `--last-click false`, o con `--consent full` sin `--last-click true`. Mira sus pasos en el panel lateral, toma el control cuando quieras y recibe el aviso en tu teléfono con tu propio relay de ntfy. [Vista en vivo y tomar el control](https://turno.wimo.dev/es/docs/browser/live-view)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/flows"><img src="docs/assets/readme/flows.webp" alt="Un flujo de cinco pasos que corre otra vez: tres pasan, el cuarto encuentra otro elemento y la corrida se detiene ahí; debajo, sign-in.spec.ts y results.xml" width="400"></a>

**Repetible**

Cada sesión se guarda como un flujo, y puedes enseñarle uno haciendo la tarea una vez. Una repetición revisa el elemento de cada paso antes de actuar. `--report junit` le da un reporte a tu CI, y `--flow-export on` te deja escribir un flujo como una prueba de Playwright. [Flujos](https://turno.wimo.dev/es/docs/browser/flows)

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/tabs"><img src="docs/assets/readme/light.webp" alt="Ocho pestañas: dos trabajando, a color, y seis estacionadas, atenuadas" width="400"></a>

**Ligero para la máquina**

Las páginas que nadie usa se estacionan y luego se cierran, y Chrome se cierra cuando ningún agente lo llama. El modo de pocos recursos mantiene 2 páginas abiertas: una sesión de cinco pestañas pasó de unos 875 MB a unos 385 MB. [Pestañas y ciclo de vida](https://turno.wimo.dev/es/docs/browser/tabs)

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/exits-and-shapes#named-exits"><img src="docs/assets/readme/exits.webp" alt="El orbe de una identidad con un globo y tres salidas, llamadas office, peer y cloud; la de office está encendida" width="400"></a>

**Una red por identidad**

Ponles nombre a tus proxies una vez y dale a una identidad una rotación entre ellos: round-robin toma el siguiente cada vez que inicias sesión a mano o arranca un servidor en segundo plano, y un agente conserva su salida toda la sesión. Su zona horaria, sus idiomas y su configuración regional se mantienen iguales entre sesiones. [Salidas con nombre](https://turno.wimo.dev/es/docs/browser/exits-and-shapes#named-exits)

</td>
</tr></tbody>
</table>

No tiene cuenta, ni servidor propio, ni telemetría.
[Qué sale de tu máquina](https://turno.wimo.dev/es/docs/browser/what-leaves-your-machine) lista
cada vía por la que pueden salir datos además de los sitios que abres, y lo que nunca sale.

## Medido

<table>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/actions#snapshots"><img src="docs/assets/readme/stat-tokens.webp" alt="De 12,238 tokens a 3,786 en un snapshot de la portada de Hacker News" width="400"></a>

Un snapshot de la portada de Hacker News, completo y compacto; tokens contados a 4 bytes cada uno

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/actions#actions"><img src="docs/assets/readme/stat-click.webp" alt="De 842 ms a 419 ms en un clic, en la mediana" width="400"></a>

Un clic en la mediana en nuestras páginas de prueba locales, headless, antes y después del commit que trajo la nueva espera y otros tres cambios

</td>
</tr></tbody>
<tbody><tr>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/tabs#what-it-saves"><img src="docs/assets/readme/stat-memory.webp" alt="De unos 875 MB a unos 385 MB de memoria en una sesión de cinco pestañas" width="400"></a>

Memoria aproximada de Chrome con 5 pestañas abiertas, y en el modo de pocos recursos, que mantiene 2 páginas abiertas

</td>
<td width="50%" valign="top">
<a href="https://turno.wimo.dev/es/docs/browser/benchmarks#fingerprint-and-event-bench"><img src="docs/assets/readme/stat-detectors.webp" alt="0 de 31 pruebas de Sannysoft fallidas, 16 de 16 de rebrowser pasadas, 0% headless en CreepJS" width="400"></a>

0 de 31 pruebas de Sannysoft fallidas, 16 de 16 revisiones de rebrowser pasadas, 0% headless en CreepJS

</td>
</tr></tbody>
</table>

Cada fila compara la misma tarea de dos maneras, en la fecha indicada. La documentación dice cómo
se midió cada una, con el archivo de resultados cuando lo hay.

| Qué | Antes | Después | Medido | Método |
|---|---|---|---|---|
| Memoria de Chrome en una sesión de cinco pestañas: con los valores por defecto y luego en modo de pocos recursos, que mantiene 2 páginas abiertas mientras el agente trabaja | unos 875 MB | unos 385 MB | 2026-11-30 | [Memoria](https://turno.wimo.dev/es/docs/browser/tabs#what-it-saves) |
| Un snapshot de la portada de Hacker News, completo y compacto; cada elemento sobre el que el agente puede actuar conservó su ref | 12,238 tokens | 3,786 tokens | 2026-11-25 | [Snapshots](https://turno.wimo.dev/es/docs/browser/actions#snapshots) |
| Un clic en la mediana en nueve tareas del conjunto de evaluación local, antes y después del commit que trajo la espera que termina cuando la página acabó; también cambió otras tres cosas | 842 ms | 419 ms | 2026-11-30 | [Espera](https://turno.wimo.dev/es/docs/browser/actions#actions) |
| Un flujo repetido sobre cinco versiones cambiadas de un formulario: pasos hechos en el elemento equivocado, antes y después de que cada paso revisara su elemento. Con la revisión, la repetición se detiene en un paso cuyo elemento cambió, así que llega a menos pasos; 6 de los 39 se rechazaron | 3 de 45 | 0 de 39 | 2026-11-30 | [Repeticiones](https://turno.wimo.dev/es/docs/browser/flows#the-element-must-be-the-same-one) |

Las páginas de detección se midieron una vez, con una ventana en pantalla: fallaron 0 de 31
pruebas de Sannysoft, CreepJS marcó 0% headless, rebrowser pasó 16 de 16 (Chrome 157) y las
huellas JA4 y HTTP/2 fueron idénticas a las de un Chrome normal. Pasar una página de detección
dice poco sobre cómo califica una visita un sitio real.
[Cómo se midieron las páginas de detección](https://turno.wimo.dev/es/docs/browser/benchmarks#fingerprint-and-event-bench).

## Míralo funcionar

<table>
<tr>
<td width="50%" valign="top" align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://turno.wimo.dev/browser-side-panel-dark.png">
  <img src="https://turno.wimo.dev/browser-side-panel.png" alt="El panel lateral en la ventana de Chrome del agente, con el paso que corre el agente o el paso que espera que hagas tú" width="300">
</picture>
<br>
El panel lateral en la ventana del agente: el paso que corre ahora, los anteriores y una tarjeta
ámbar cuando te espera.
</td>
<td width="50%" valign="top" align="center">
<img src="https://turno.wimo.dev/browser-teach-review.png" alt="La revisión de un inicio de sesión enseñado en el panel lateral, con tres opciones lado a lado para guardar el valor de Username y, debajo de los pasos, Save flow y Discard" width="300">
<br>
La revisión del modo enseñar: lo que escribiste solo aparece como su largo, y la contraseña nunca
se guarda.
</td>
</tr>
</table>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://turno.wimo.dev/browser-live-view-panel-dark.png">
  <img src="https://turno.wimo.dev/browser-live-view-panel.png" alt="La vista en vivo: la pestaña del agente en un formulario de pago, con el paso actual del agente o lo que te pide, junto a Pause y Hand back" width="900">
</picture>

La vista en vivo: la pestaña del agente con cada acción dibujada en su propio color, la línea de
tiempo de sus pasos, Pause y Hand back.

## Funciona con

<p align="center">
  <a href="https://turno.wimo.dev/es/docs/browser/reference/cli#turno-browser-setup"><img src="docs/assets/readme/works-with.webp" alt="Claude Code, Codex, Cursor, Copilot, Gemini y Antigravity, con Chrome, Brave y Edge" width="830"></a>
</p>

`turno-browser setup` conoce Claude Code, Codex, Cursor, Copilot, Gemini y Antigravity, e imprime
una entrada JSON genérica para otros clientes MCP. El navegador es Google Chrome, Brave o Microsoft
Edge.

`init` te pide un nombre para la identidad, abre Chrome para que inicies sesión a mano una vez y
le da la identidad a tu agente. Cada paso también es un comando propio (`turno-browser add`,
`login` y `setup`), y con `--identity`, `--agent`, `--yes` y `--json` corre sin preguntar nada. En
una máquina sin ningún navegador basado en Chromium, `turno-browser install-browser` descarga
Chrome for Testing en la caché de tu usuario, sin permisos de administrador.

¿No hay Node en la máquina? Cada [versión en GitHub](https://github.com/wimo-dev/turno-browser/releases)
de turno-browser trae un ejecutable independiente para macOS (Apple silicon e Intel) y Linux (x64), con
`SHA256SUMS` y atestaciones de procedencia de la compilación; el de Windows es experimental.
[Instalar sin Node](https://turno.wimo.dev/es/docs/browser/get-started#install-without-node)
tiene los pasos. La documentación empieza en
[Primeros pasos](https://turno.wimo.dev/es/docs/browser/get-started).

## Todo lo que hace

Abre un grupo para ver sus funciones. Cada una enlaza a su página en la documentación, con sus
comandos y flags. `turno-browser show <id>` lista cada ajuste de una identidad y de dónde salió.

### Identidades e inicio de sesión

<details>
<summary>Identidades · Bóveda de credenciales · Passkeys · Códigos por correo o SMS · Salud de la sesión y reputación · Cookies y almacenamiento · Exportar e importar una sesión · Varios agentes, un navegador · Color de la ventana y del Dock</summary>

- [Identidades](https://turno.wimo.dev/es/docs/browser/identities): un perfil real de Chrome por identidad, con su zona horaria, idiomas y configuración regional fijos; inicias sesión una vez con `login`.
- [Bóveda de credenciales](https://turno.wimo.dev/es/docs/browser/vault): un usuario, una contraseña y el secreto de un código de un solo uso por sitio en el almacén de secretos del sistema, que se llenan solo en las direcciones de ese sitio.
- [Passkeys](https://turno.wimo.dev/es/docs/browser/vault#passkeys): hasta 8 por sitio de la bóveda; `browser_login` inicia sesión con una, y ninguna herramienta MCP exporta una.
- [Códigos por correo o SMS](https://turno.wimo.dev/es/docs/browser/vault#codes-sent-by-email-or-sms-a-one-time-code-helper): un programa tuyo consigue el código y `browser_login` se lo pide; turno browser nunca lee un buzón ni un teléfono.
- [Salud de la sesión y reputación](https://turno.wimo.dev/es/docs/browser/identities#session-health): una revisión de que la identidad sigue con sesión iniciada, y un registro de los desafíos que mostró cada sitio.
- [Cookies y almacenamiento](https://turno.wimo.dev/es/docs/browser/vault#cookies-and-stored-tokens): léelos y cámbialos, con los valores que mantienen tu sesión enmascarados.
- [Exportar e importar una sesión](https://turno.wimo.dev/es/docs/browser/moving-a-session): una sesión iniciada en un solo archivo, cifrado con tu frase de contraseña (scrypt y AES-256-GCM), que vence.
- [Varios agentes, un navegador](https://turno.wimo.dev/es/docs/browser/sharing): las sesiones de agente que llegan al mismo servidor (el gateway de turno CLI, o `turno-browser do`) comparten el Chrome de una identidad, cada una en sus propias pestañas.
- [Color de la ventana y del Dock](https://turno.wimo.dev/es/docs/browser/identities#window-color): `set <id> --window-color on` le da su color a la ventana de la identidad en Chrome y Chrome for Testing, y también a su ícono del Dock en macOS.

</details>

### Stealth, captchas y red

<details>
<summary>Puntero y teclado como los de una persona · Captchas de casilla · Deslizadores y botones de mantener presionado · Servicio de captchas · Un tipo de captcha apagado · Complemento nativo en Linux · Proxy y user agent · Salidas con nombre y rotación · Forma del navegador desde un archivo · Páginas más ligeras</summary>

- [Puntero y teclado como los de una persona](https://turno.wimo.dev/es/docs/browser/actions#human-like-input): un puntero que recorre una curva y texto escrito tecla por tecla, con un nivel que depende de la página.
- [Captchas de casilla](https://turno.wimo.dev/es/docs/browser/natural-language-and-captchas#the-checkbox-click-under-consent): `set <id> --consent full` deja que el navegador haga clic en la casilla de Turnstile o hCaptcha y en el botón de Friendly Captcha; cada clic es una línea en el registro de reputación. El [consentimiento](https://turno.wimo.dev/es/docs/browser/policy#consent) también deja que el agente escriba códigos de un solo uso, corra scripts en el contexto de la página y haga el último clic, que con `--last-click true` sigue siendo tuyo.
- [Deslizadores y botones de mantener presionado](https://turno.wimo.dev/es/releases/browser/0-31-1#changes): `--captcha-local <tipo>=on`, con el mismo consentimiento, deja que el puntero del navegador intente el deslizador de GeeTest v4 (en Linux, con el complemento nativo), el de DataDome o el botón de PerimeterX, y haga clic en la casilla de reCAPTCHA v2. `interstitial=on` espera a que pase la verificación de página completa de Cloudflare y nunca le hace clic.
- [Servicio de captchas](https://turno.wimo.dev/es/docs/browser/natural-language-and-captchas#captcha-solving): con la dirección y la clave del servicio que elijas, `browser_solve_captcha` responde widgets de reCAPTCHA v2, hCaptcha, Turnstile y Friendly Captcha. Sin uno, lo que el navegador no responde solo te llega a ti.
- [Un tipo de captcha apagado](https://turno.wimo.dev/es/docs/browser/policy#disabled-features): `set <id> --disable captcha:<tipo>` rechaza solo ese tipo. Nombra cada función que quieras apagada: el comando escribe la lista completa.
- [Complemento nativo en Linux](https://turno.wimo.dev/es/releases/browser/0-32-0#changes): en Linux x64 y arm64, npm instala el paquete nativo, con el complemento que planea esos arrastres y pulsaciones. El complemento carga con glibc 2.35 o más nueva; en los demás casos ese trabajo lo hacen los planificadores en TypeScript, salvo en el deslizador de GeeTest, que necesita el complemento. `turno-browser doctor` dice cuál está en uso.
- [Proxy y user agent](https://turno.wimo.dev/es/docs/browser/network#network-and-user-agent): un proxy HTTP o SOCKS por identidad, con la contraseña del proxy HTTP en el almacén de secretos; un Chrome headless recibe un user agent armado con el Chrome que tienes instalado.
- [Salidas con nombre y rotación](https://turno.wimo.dev/es/docs/browser/exits-and-shapes#named-exits): `exits add <nombre>` declara un proxy una vez; `set <id> --egress rotation=round-robin --egress row=<nombre>` rota una identidad entre los que listes: un inicio de sesión a mano o un servidor en segundo plano nuevo toma el siguiente, y el servidor propio de un agente conserva su salida. `rotation=sticky` conserva una salida durante `sticky-ttl` (30 minutos si no lo cambias) y luego pasa a otra; `rotation=on-demand` conserva la que tenía. Cuando ninguna salida sirve, el arranque falla y nunca sale directo.
- [Forma del navegador desde un archivo](https://turno.wimo.dev/es/docs/browser/exits-and-shapes#shape-profiles): `set <id> --shape <archivo>.json` lee el user agent, la ventana, la configuración regional y el nivel de entrada en cada arranque; `browser_probe` y `browser_shape` reportan qué respondió una página y qué está en uso.
- [Páginas más ligeras](https://turno.wimo.dev/es/docs/browser/network#blocking-and-the-resource-cache): bloquea rastreadores, imágenes, multimedia o fuentes, y guarda una caché de recursos por identidad.

</details>

### Menos tokens, pasos más rápidos

<details>
<summary>Snapshots compactos · Salida compacta · <code>browser_batch</code> · Espera adaptativa · Acciones rápidas · Lo más parecido en la página · Prefiltro por rol · Acciones en lenguaje natural</summary>

- [Snapshots compactos](https://turno.wimo.dev/es/docs/browser/actions#snapshots): cada elemento sobre el que actúa el agente y el texto que necesita un lector; una página larga llega como un índice.
- [Salida compacta](https://turno.wimo.dev/es/docs/browser/reference/cli#turno-browser-mcp): `--compact-output auto` les da a los agentes fuera de una terminal texto plano corto; las respuestas JSON y MCP siguen igual.
- [`browser_batch`](https://turno.wimo.dev/es/docs/browser/actions#actions): hasta 20 acciones en una llamada, que se detienen en la primera falla con un código estable.
- [Espera adaptativa](https://turno.wimo.dev/es/docs/browser/actions#actions): la espera después de un clic, una tecla o un texto escrito termina cuando la página respondió sus solicitudes y dibujó dos cuadros quietos ([medido](#medido)).
- [Acciones rápidas](https://turno.wimo.dev/es/docs/browser/reference/cli#turno-browser-mcp): `--fast-actions on` junta las lecturas del elemento antes de cada acción.
- [Lo más parecido en la página](https://turno.wimo.dev/es/docs/browser/actions#nearest-on-the-page): con `--nearest on`, el error por un elemento que ya no está en la página también lista hasta 3 que se le parecen, cada uno con su ref.
- [Prefiltro por rol](https://turno.wimo.dev/es/docs/browser/engines#driver-patches): `--role-prefilter on` hace que las búsquedas por rol salten los elementos cuyo nombre no puede coincidir.
- [Acciones en lenguaje natural](https://turno.wimo.dev/es/docs/browser/natural-language-and-captchas#natural-language-actions): `browser_act`, `browser_extract` y `browser_observe`, respondidas por el modelo de tu cliente, una API key o una CLI con tu sesión.

</details>

### Míralo y guíalo

<details>
<summary>Panel lateral · Vista en vivo y tomar el control · El cursor del agente · El notch · Pasos que solo tú puedes hacer · El último clic es tuyo · Notificaciones · Tu teléfono, con ntfy · Esperas por cambio · Interfaz en español</summary>

- [Panel lateral](https://turno.wimo.dev/es/docs/browser/live-view#the-side-panel-in-the-agents-window): los pasos del agente, Pause y Hand back junto a la página, desde una extensión que solo tiene el permiso `sidePanel`.
- [Vista en vivo y tomar el control](https://turno.wimo.dev/es/docs/browser/live-view): `turno-browser live <id>` para mirar desde otra ventana; cuando haces clic o escribes, el agente espera.
- [El cursor del agente](https://turno.wimo.dev/es/docs/browser/agent-cursor): mientras alguien pueda ver el navegador, Chrome resalta el elemento sobre el que actúa el agente y muestra una onda en cada uno de sus clics.
- [El notch](https://turno.wimo.dev/es/docs/browser/agent-cursor#what-you-see): `set <id> --presence visual` cuelga un notch oscuro del borde superior de la página que dice qué hace cada llamada y de quién es el turno, con un cursor con nombre; `balanced` lo deja en un orbe hasta que haces falta.
- [Pasos que solo tú puedes hacer](https://turno.wimo.dev/es/docs/browser/live-view#when-the-agent-asks-for-you): una contraseña, un captcha, un código o un consentimiento te llegan a ti, y el agente nunca recibe lo que escribiste.
- [El último clic es tuyo](https://turno.wimo.dev/es/docs/browser/live-view#the-last-click-is-yours): el agente te pregunta antes de un clic que hace un pedido, paga, envía, publica o confirma un borrado, salvo que le cedas ese clic con `--last-click false`, o con `--consent full` sin `--last-click true`. El modo de lectura no hace esta revisión.
- [Notificaciones](https://turno.wimo.dev/es/docs/browser/live-view#notifications): una notificación del sistema cuando el agente te espera y cuando termina una corrida larga.
- [Tu teléfono, con ntfy](https://turno.wimo.dev/es/docs/browser/live-view#use-your-own-ntfy-relay): `turno-browser relay ntfy <url>` y `--relay on` mandan el paso a tu propio servidor de ntfy, con botones para decir que estás en la máquina, saltarlo o detener.
- [Esperas por cambio](https://turno.wimo.dev/es/docs/browser/live-view#when-the-agent-asks-for-you): `--change-waits on` termina un paso tuyo con el cambio que reporta la página, en vez de leerla cada 150 ms; una página con shadow roots abiertos se sigue leyendo.
- [Interfaz en español](https://turno.wimo.dev/es/docs/browser/identities#defaults): con una configuración regional en español, lo que una persona ve en el navegador está en español.

</details>

### Flujos, pruebas y CI

<details>
<summary>Flujos y repetición · Modo enseñar · Expectativas y reportes de CI · Suites de flujos · Revisión al guardar un flujo · Exportar a Playwright · Grabaciones</summary>

- [Flujos y repetición](https://turno.wimo.dev/es/docs/browser/flows): cada sesión se guarda como un flujo; una repetición se detiene cuando el elemento de un paso ya no coincide con el grabado.
- [Modo enseñar](https://turno.wimo.dev/es/docs/browser/teach-mode): haz una tarea una vez y se vuelve un flujo, con lo que escribiste como parámetros y sin guardar ninguna contraseña.
- [Expectativas y reportes de CI](https://turno.wimo.dev/es/docs/browser/flows#expectations-and-ci-reports): un flujo puede decir el texto que una página debe mostrar; `flows <id> --report junit` o `json` corre los flujos y sale con 1 si uno falla.
- [Suites de flujos](https://turno.wimo.dev/es/docs/browser/flows#run-a-flow-suite): `flows run --identity <id> --only-changed` salta los flujos cuyas entradas no cambiaron, y `--detect-flaky` reintenta una vez el que falló.
- [Revisión al guardar un flujo](https://turno.wimo.dev/es/docs/browser/flows#check-a-flow-on-save): `--verify-flows on` revisa las lecturas y los elementos de un flujo al guardarlo y reporta los pasos que faltan o no se verificaron.
- [Exportar a Playwright](https://turno.wimo.dev/es/docs/browser/flows#export-a-playwright-test): `flows <id> <flujo> --flow-export on --playwright <archivo>` escribe una prueba que lee sus valores de la bóveda al correr, con un TODO donde un paso necesita tu mano.
- [Grabaciones](https://turno.wimo.dev/es/docs/browser/flows#recordings-and-traces): una captura después de cada acción, en pausa mientras una página tiene valores de la bóveda.

</details>

### Lo que se queda en privado

<details>
<summary>Capturas con campos tapados · Capturas estrictas · Redacción, también en base64 · Política de la identidad · Direcciones privadas · Permisos del perfil · Qué sale de tu máquina</summary>

- [Capturas con campos tapados](https://turno.wimo.dev/es/docs/browser/actions#screenshots-and-secret-fields): cada captura tapa los campos con una contraseña, un código de un solo uso, un número de tarjeta, un valor con nombre de secreto o un valor de la bóveda.
- [Capturas estrictas](https://turno.wimo.dev/es/docs/browser/actions#screenshots-and-secret-fields): `--strict-captures on` no toma capturas ni PDF de una pestaña en la que entró un valor de la bóveda o un secreto escrito mientras muestre ese origen.
- [Redacción, también en base64](https://turno.wimo.dev/es/docs/browser/vault#cookies-and-stored-tokens): un valor de la bóveda, una cookie enmascarada o el valor de un campo sensible también se oculta de los resultados cuando aparece en base64.
- [Política de la identidad](https://turno.wimo.dev/es/docs/browser/policy): los dominios y funciones que permite una identidad, y solo la línea de comandos la escribe.
- [Direcciones privadas](https://turno.wimo.dev/es/docs/browser/reference/cli#turno-browser-mcp): `--block-private on` rechaza solicitudes web a direcciones privadas, de loopback y de enlace local; `--allow-local <host:puerto>` deja pasar un destino de loopback.
- [Permisos del perfil](https://turno.wimo.dev/es/docs/browser/troubleshooting/profile-permissions): `--profile-permissions on` avisa de carpetas de identidad y archivos de la bóveda compartidos o de otro dueño.
- [Qué sale de tu máquina](https://turno.wimo.dev/es/docs/browser/what-leaves-your-machine): cada vía por la que pueden salir datos además de los sitios que abres, y lo que nunca sale.

</details>

### Navegadores, motores y memoria

<details>
<summary>Chrome, Brave o Edge · Conectarse a tu propio Chrome · Modo lectura · Camoufox · WebKit · Pestañas y ciclo de vida · Modo de pocos recursos · Limpieza de huérfanos</summary>

- [Chrome, Brave o Edge](https://turno.wimo.dev/es/docs/browser/identities#choosing-the-browser): Google Chrome, salvo que elijas otro para una identidad: Brave, Edge, Chrome for Testing o Chromium.
- [Conectarse a tu propio Chrome](https://turno.wimo.dev/es/docs/browser/engines#attach-to-your-chrome): `--attach auto` se conecta al Chrome que ya tienes abierto, cuando actives su depuración remota; Chrome te pide permitir cada conexión.
- [Modo lectura](https://turno.wimo.dev/es/docs/browser/engines#read-mode-lightpanda): Lightpanda, que instalas tú, lee páginas rápido y con poca memoria; las herramientas que necesitan un layout se rechazan.
- [Camoufox](https://turno.wimo.dev/es/docs/browser/engines#camoufox): una compilación de Firefox con su propio perfil, que instalas y mantienes al día tú.
- [WebKit](https://turno.wimo.dev/es/docs/browser/engines#webkit): `--engine webkit` abre un contexto nuevo por sesión para acciones básicas, sobre una compilación de WebKit que instalas tú.
- [Pestañas y ciclo de vida](https://turno.wimo.dev/es/docs/browser/tabs): como máximo 8 páginas, estacionadas a los 5 minutos y cerradas a los 15; Chrome se cierra tras 15 minutos sin una llamada.
- [Modo de pocos recursos](https://turno.wimo.dev/es/docs/browser/tabs#low-resource-mode): 2 páginas, estacionadas antes; se activa solo cuando el sistema reporta presión de memoria al arrancar Chrome.
- [Limpieza de huérfanos](https://turno.wimo.dev/es/docs/browser/reference/cli#turno-browser-mcp): `--orphan-guard on` cierra el Chrome que abrió si el servidor muere, en macOS y Linux.

</details>

### Desde la terminal, tu código o un script

<details>
<summary>Desde la terminal · Desde tu código · doctor, status y show · Configurado por un script, quitado por completo</summary>

- [Desde la terminal](https://turno.wimo.dev/es/docs/browser/actions#from-the-shell): `turno-browser do <id> open`, `snapshot`, `click`, con el mismo navegador y las mismas reglas.
- [Desde tu código](https://turno.wimo.dev/es/docs/browser/library): `turno-browser/page` le da a una página de Playwright o patchright el snapshot compacto y la espera adaptativa.
- [doctor, status y show](https://turno.wimo.dev/es/docs/browser/identities#doctor): revisiones de los navegadores y las identidades, cada identidad de un vistazo y cada ajuste con su origen.
- [Configurado por un script, quitado por completo](https://turno.wimo.dev/es/docs/browser/reference/cli#turno-browser-remove): `init --identity <id> --agent <agente> --yes --json` configura una sin preguntar nada, y `remove <id>` revisa que no quede nada.

</details>

## Dónde se ubica

Un driver mueve el navegador. turno browser es la capa de encima: decide qué navegador es, qué
sesión lleva, qué secretos llegan a la página y nunca a un resultado, qué clics te esperan,
cuánto tiempo sigue abierto y qué ve el modelo. Sirve las herramientas y flags de Playwright MCP
(`browser_navigate`, `browser_click`, `browser_snapshot` y las demás) sobre tu propio Chrome, con
ventana por defecto.
[Herramientas de navegador comparadas](https://turno.wimo.dev/es/docs/browser/alternatives) dice
cuándo otra herramienta es mejor opción.

## Solo, o con turno CLI

**Solo.** turno browser es un paquete propio: no necesita turno CLI.
`turno-browser setup <agente>` imprime la configuración para Claude Code, Codex, Cursor, Copilot,
Gemini o Antigravity (o una entrada JSON genérica), y no escribe nada. Después el agente corre
`turno-browser-mcp --identity <id>` cuando necesita el navegador. Desde una terminal,
`turno-browser do` llega al mismo navegador a través de un servidor en segundo plano que inicia
cuando hace falta:

```sh
turno-browser do work open https://example.com
turno-browser do work snapshot
turno-browser background stop work
```

**Con [turno CLI](packages/turno/README.es.md).** Su gateway corre un solo servidor de navegador
para todas las sesiones de todos los agentes y lo detiene cuando nadie lo usa.
`turno browser <comando>` y `turno identity ... browser:<id>` corren los mismos comandos y suman
lo que tiene turno CLI, como el bloque de `mcp.toml`. Mira la guía
[Que un agente use mi navegador con sesión iniciada](https://turno-cli.wimo.dev/es/docs/guides/signed-in-browser).

`turno-browser --help` lista cada comando por sección, y la
[referencia](https://turno.wimo.dev/es/docs/browser/reference/cli) tiene la ayuda de cada uno.

## Uso aceptable

Úsalo con tus propias cuentas, o con cuentas cuyos dueños te autorizaron a usarlas, en sitios
cuyos términos permitan ese acceso automatizado, y a ritmo humano. Una empresa o un programa que
lo use para sus propios clientes necesita la autorización de cada cliente para las cuentas y
credenciales que usa, y responde por esa autorización y por los términos de cada sitio. No lo
uses para sortear controles de acceso, muros de pago o límites, para extraer datos a gran
escala, ni para entrar a cuentas sin la autorización de su dueño. La resolución de captchas solo
corre con la clave de un servicio que configures tú, y entonces solo para cuentas que tienes
autorización de usar. Tú respondes por cómo lo usas. El software se entrega "tal cual", sin
garantía (Licencia Apache 2.0).

## Este repositorio

| Paquete | Qué es | npm | Más información |
|---|---|---|---|
| `turno-browser` | el navegador que tus agentes usan con tus cuentas | [turno-browser](https://www.npmjs.com/package/turno-browser) | esta página, [documentación](https://turno.wimo.dev/es/docs/browser) |
| `turno-cli` | una cuenta por carpeta de proyecto y un solo gateway MCP, comando `turno` | [turno-cli](https://www.npmjs.com/package/turno-cli) | [README](packages/turno/README.es.md), [documentación](https://turno-cli.wimo.dev/es/docs) |
| `turno-core` | rutas, almacén de secretos y utilidades de procesos que comparten los dos | [turno-core](https://www.npmjs.com/package/turno-core) | [README](packages/core#readme) |
| `turno-fonts` | la fuente de los íconos de la línea de estado de turno CLI | [turno-fonts](https://www.npmjs.com/package/turno-fonts) | [README](packages/fonts#readme) |

Cada herramienta tiene su sitio: [turno.wimo.dev](https://turno.wimo.dev/es) para turno browser y
[turno-cli.wimo.dev](https://turno-cli.wimo.dev/es) para turno CLI.

## Contribuir

Los issues con la etiqueta
[good first issue](https://github.com/wimo-dev/turno-browser/labels/good%20first%20issue) son un buen
inicio. Lee [CONTRIBUTING.md](CONTRIBUTING.md), el [Código de Conducta](CODE_OF_CONDUCT.md) y la
[política de IA](AI_POLICY.md). Las preguntas e ideas van a
[Discussions](https://github.com/wimo-dev/turno-browser/discussions), que tiene una categoría en español.

```sh
pnpm install && pnpm build
# typecheck, lint (Biome, knip), pruebas (HOME aislado), reglas de texto, licencias
pnpm check
```

## Seguridad

Reporta los problemas de seguridad como dice [SECURITY.md](SECURITY.md). Su
[sección de la bóveda de credenciales](SECURITY.md#the-credential-vault) tiene el modelo de
amenazas de la bóveda.

## Sin afiliación

turno es un proyecto independiente de código abierto. No está afiliado, respaldado ni
patrocinado por Anthropic, OpenAI, GitHub, Google, Anysphere ni ningún otro proveedor. Claude,
Claude Code, Codex, Copilot, Cursor, Gemini, Antigravity y Grok son marcas de sus dueños; turno
usa los nombres solo para decir con qué herramientas funciona. turno corre las herramientas de
línea de comandos propias de cada proveedor, sin modificarlas.

## Licencia

Licencia Apache 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)). Patchright y Playwright son
Apache-2.0 y se instalan como dependencias normales de npm. Las fuentes incluidas conservan sus
propias licencias ([packages/fonts/LICENSE.txt](packages/fonts/LICENSE.txt)); las dependencias
están en [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
