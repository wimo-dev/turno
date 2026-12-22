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
  <a href="https://github.com/wimo-dev/turno/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wimo-dev/turno/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="Licencia: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/wimo-dev/turno"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/wimo-dev/turno/badge"></a>
</p>

<p align="center">
  <a href="https://turno.wimo.dev/es"><b>turno.wimo.dev</b></a> · <a href="https://turno.wimo.dev/es/docs/browser">Documentación</a> · <a href="https://turno.wimo.dev/es/releases/browser">Versiones</a> · <a href="https://turno.wimo.dev/es/blog">Blog</a> · <a href="README.md">English</a> · Español
</p>

> **Este repositorio tiene dos herramientas.** Esta página es de **turno browser**.
> **turno CLI** (una cuenta por carpeta de proyecto y un solo gateway MCP para tus agentes de
> código) tiene su propia página: [packages/turno](packages/turno/README.es.md) ·
> [turno-cli.wimo.dev](https://turno-cli.wimo.dev/es)

turno browser es un servidor MCP que deja que un agente de código maneje el Chrome instalado en tu
máquina (o Brave o Edge), con un perfil persistente por identidad. Inicias sesión en un sitio una
vez, a mano, y desde ahí el agente trabaja en ese mismo navegador con la sesión iniciada. Inicia
sesión con tus contraseñas, códigos y passkeys sin mostrárselos al modelo, y los clics que pagan
o envían se quedan contigo.

```sh
npm install --global turno-browser
turno-browser init
```

Funciona en macOS, Linux y Windows 10 y 11 (x64), y `turno-browser setup` conoce Claude Code,
Codex, Cursor, Copilot, Gemini y Antigravity.

`init` te pide un nombre para la identidad, abre Chrome para que inicies sesión a mano una vez y
le da la identidad a tu agente. Cada paso también es un comando propio (`turno-browser add`,
`login` y `setup`), y con `--identity`, `--agent`, `--yes` y `--json` corre sin preguntar nada. En
una máquina sin ningún navegador basado en Chromium, `turno-browser install-browser` descarga
Chrome for Testing en la caché de tu usuario, sin permisos de administrador.

¿No hay Node en la máquina? Cada [versión en GitHub](https://github.com/wimo-dev/turno/releases)
de turno-browser trae un ejecutable independiente para macOS (Apple silicon e Intel) y Linux, con
`SHA256SUMS` y atestaciones de procedencia de la compilación; el de Windows es experimental.
[Instalar sin Node](https://turno.wimo.dev/es/docs/browser/get-started#install-without-node)
tiene los pasos. La documentación empieza en
[Primeros pasos](https://turno.wimo.dev/es/docs/browser/get-started).

## Míralo funcionar

<table>
<tr>
<td valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://turno.wimo.dev/browser-side-panel-dark.png">
  <img src="https://turno.wimo.dev/browser-side-panel.png" alt="El panel lateral en la ventana de Chrome del agente, con el paso que corre el agente o el paso que espera que hagas tú" width="300">
</picture>
<br>
El panel lateral en la ventana del agente: el paso que corre ahora, los anteriores y una tarjeta
ámbar cuando te espera.
</td>
<td valign="top">
<img src="https://turno.wimo.dev/browser-teach-review.png" alt="La revisión de un inicio de sesión enseñado en el panel lateral: el campo Username (13 caracteres escritos, que se piden en cada corrida con ese valor por defecto), el campo Password marcado como nunca guardado y un clic en Login, cada uno con un nombre para editar y un botón para quitarlo, y luego Save flow y Discard" width="300">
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

## Por qué

- **Tu agente abre un navegador sin sesión.** Aquí cada identidad es un perfil real de Chrome que
  conserva sus cookies: inicias sesión a mano una vez y el agente empieza donde lo dejaste.
- **Las contraseñas no deberían pasar por un modelo.** Una bóveda en el almacén de secretos del
  sistema guarda por sitio contraseñas, secretos de códigos de un solo uso y passkeys.
  `browser_login` inicia sesión con ellos, y los valores no aparecen en ningún resultado.
- **Los clics que pagan o envían deberían ser tuyos.** Un clic que haría un pedido, pagaría,
  enviaría, publicaría o confirmaría un borrado no se hace: el agente te pregunta. Una contraseña,
  un captcha o un segundo factor te llega igual, y el agente nunca recibe lo que escribiste.
- **Un navegador abierto se come la máquina.** Las pestañas tienen un tope, se estacionan y se
  cierran, y Chrome se cierra cuando nadie lo usa: con el agente que lo abrió, o tras un tiempo
  sin uso cuando varios agentes lo comparten. Con poca memoria se activa solo un modo de pocos
  recursos.
- **Tu agente descifra la misma página cada vez.** Cada sesión se guarda como un flujo, y puedes
  enseñarle uno haciendo la tarea una vez. Una repetición corre los pasos sin descifrar la página,
  y cada paso revisa que actúe sobre el mismo elemento con el que se grabó.

No tiene cuenta, ni servidor propio, ni telemetría.
[Qué sale de tu máquina](https://turno.wimo.dev/es/docs/browser/what-leaves-your-machine) lista
cada vía por la que pueden salir datos además de los sitios que abres, y lo que nunca sale.

## Medido

Cada número compara la misma tarea de dos maneras, en la fecha indicada. La documentación dice
cómo se midió cada uno, con el archivo de resultados cuando lo hay.

| Qué | Antes | Después | Medido | Método |
|---|---|---|---|---|
| Memoria de Chrome en una sesión de cinco pestañas, con los valores por defecto y luego en modo de pocos recursos mientras el agente trabaja | unos 875 MB | unos 385 MB | 2026-11-30 | [Cómo se midió la memoria](https://turno.wimo.dev/es/docs/browser/tabs#what-it-saves) |
| Un snapshot de la portada de Hacker News, completo y compacto; cada elemento sobre el que el agente puede actuar conservó su ref | 12,238 tokens | 3,786 tokens | 2026-11-25 | [Cómo se midieron los snapshots](https://turno.wimo.dev/es/docs/browser/actions#snapshots) |
| Un clic en la mediana del conjunto de evaluación local, antes y después de la espera que termina cuando la página acabó | 842 ms | 419 ms | 2026-11-30 | [Cómo se midió la espera](https://turno.wimo.dev/es/docs/browser/actions#actions) |
| Un flujo repetido sobre cinco versiones cambiadas de un formulario: clics en el elemento equivocado en 45 pasos, antes y después de que cada paso revisara su elemento; un paso cuyo elemento cambió se rechaza | 3 | ninguno | 2026-11-30 | [Cómo se midieron las repeticiones](https://turno.wimo.dev/es/docs/browser/flows#the-element-must-be-the-same-one) |

## Qué trae

Cada función enlaza a su página en la documentación, con sus comandos y flags.
`turno-browser show <id>` lista cada ajuste de una identidad y de dónde salió.

### Con sesión, seguro, ligero y repetible

- [Identidades](https://turno.wimo.dev/es/docs/browser/identities): un perfil real de Chrome por identidad, con su zona horaria, idiomas y configuración regional fijos; inicias sesión una vez con `login`.
- [Bóveda de credenciales](https://turno.wimo.dev/es/docs/browser/vault): un usuario, una contraseña y el secreto de un código de un solo uso por sitio en el almacén de secretos del sistema, que se llenan solo en las direcciones de ese sitio.
- [Passkeys](https://turno.wimo.dev/es/docs/browser/vault#passkeys): hasta 8 por sitio de la bóveda; `browser_login` inicia sesión con una, y ninguna herramienta MCP exporta una.
- [Pasos que solo tú puedes hacer](https://turno.wimo.dev/es/docs/browser/live-view#when-the-agent-asks-for-you): una contraseña, un captcha, un código o un consentimiento te llegan a ti, y el agente nunca recibe lo que escribiste.
- [El último clic es tuyo](https://turno.wimo.dev/es/docs/browser/live-view#the-last-click-is-yours): el agente te pregunta antes de un clic que hace un pedido, paga, envía, publica o confirma un borrado.
- [Pestañas y ciclo de vida](https://turno.wimo.dev/es/docs/browser/tabs): como máximo 8 páginas, estacionadas a los 5 minutos y cerradas a los 15; Chrome se cierra tras 15 minutos sin una llamada.
- [Flujos y repetición](https://turno.wimo.dev/es/docs/browser/flows): cada sesión se guarda como un flujo; una repetición se detiene cuando el elemento de un paso ya no coincide con el grabado.
- [Modo enseñar](https://turno.wimo.dev/es/docs/browser/teach-mode): haz una tarea una vez y se vuelve un flujo, con lo que escribiste como parámetros y sin guardar ninguna contraseña.

### Míralo y guíalo

- [Panel lateral](https://turno.wimo.dev/es/docs/browser/live-view#the-side-panel-in-the-agents-window): los pasos del agente, Pause y Hand back junto a la página, desde una extensión que solo tiene el permiso `sidePanel`.
- [Vista en vivo y tomar el control](https://turno.wimo.dev/es/docs/browser/live-view): `turno-browser live <id>` para mirar desde otra ventana; cuando haces clic o escribes, el agente espera.
- [El cursor del agente](https://turno.wimo.dev/es/docs/browser/agent-cursor): mientras alguien pueda ver el navegador, Chrome resalta el elemento sobre el que actúa el agente y muestra una onda en cada uno de sus clics.
- [Notificaciones](https://turno.wimo.dev/es/docs/browser/live-view#notifications): una notificación del sistema cuando el agente te espera y cuando termina una corrida larga.
- [Interfaz en español](https://turno.wimo.dev/es/docs/browser/identities#defaults): con una configuración regional en español, lo que una persona ve en el navegador está en español.

### Menos que leer, menos idas y vueltas

- [Snapshots compactos](https://turno.wimo.dev/es/docs/browser/actions#snapshots): cada elemento sobre el que actúa el agente y el texto que necesita un lector; una página larga llega como un índice.
- [`browser_batch`](https://turno.wimo.dev/es/docs/browser/actions#actions): hasta 20 acciones en una llamada, que se detienen en la primera falla con un código estable.
- [Pasos más rápidos](https://turno.wimo.dev/es/docs/browser/actions#actions): la espera después de un clic, una tecla o un texto escrito termina cuando la página respondió sus solicitudes y dibujó dos cuadros quietos ([medido](#medido)).
- [Acciones en lenguaje natural](https://turno.wimo.dev/es/docs/browser/natural-language-and-captchas#natural-language-actions): `browser_act`, `browser_extract` y `browser_observe`, respondidas por el modelo de tu cliente, una API key o una CLI con tu sesión.
- [Resolución de captchas](https://turno.wimo.dev/es/docs/browser/natural-language-and-captchas#captcha-solving): solo con la clave de un servicio que configures tú; sin ella, el captcha te llega a ti.

### Tus cuentas siguen siendo tuyas

- [Varios agentes, un navegador](https://turno.wimo.dev/es/docs/browser/sharing): las sesiones de agente que llegan al mismo servidor (el gateway de turno CLI, o `turno-browser do`) comparten el Chrome de una identidad, cada una en sus propias pestañas.
- [Cookies y almacenamiento](https://turno.wimo.dev/es/docs/browser/vault#cookies-and-stored-tokens): léelos y cámbialos, con los valores que mantienen tu sesión enmascarados.
- [Política de la identidad](https://turno.wimo.dev/es/docs/browser/policy): los dominios y funciones que permite una identidad, y solo la línea de comandos la escribe.
- [Salud de la sesión y reputación](https://turno.wimo.dev/es/docs/browser/identities#session-health): una revisión de que la identidad sigue con sesión iniciada, y un registro de los desafíos que mostró cada sitio.
- [Qué sale de tu máquina](https://turno.wimo.dev/es/docs/browser/what-leaves-your-machine): las credenciales de la bóveda solo van al sitio al que pertenecen.

### El navegador que quieras

- [Chrome, Brave o Edge](https://turno.wimo.dev/es/docs/browser/identities#choosing-the-browser): Google Chrome, salvo que elijas Brave o Edge para una identidad.
- [Conectarse a tu propio Chrome](https://turno.wimo.dev/es/docs/browser/engines#attach-to-your-chrome): `--attach auto` se conecta al Chrome que ya tienes abierto; Chrome te pide permitir cada conexión.
- [Modo lectura](https://turno.wimo.dev/es/docs/browser/engines#read-mode-lightpanda): Lightpanda, que instalas tú, lee páginas rápido y con poca memoria; las herramientas que necesitan un layout se rechazan.
- [Camoufox](https://turno.wimo.dev/es/docs/browser/engines#camoufox): una compilación de Firefox con su propio perfil, que instalas y mantienes al día tú.
- [Proxy y user agent](https://turno.wimo.dev/es/docs/browser/network#network-and-user-agent): un proxy HTTP o SOCKS por identidad, con su contraseña en el almacén de secretos.
- [Páginas más ligeras](https://turno.wimo.dev/es/docs/browser/network#blocking-and-the-resource-cache): bloquea rastreadores, imágenes, multimedia o fuentes, y guarda una caché de recursos por identidad.
- [Entrada como de persona](https://turno.wimo.dev/es/docs/browser/actions#human-like-input): un puntero que recorre una curva y texto escrito tecla por tecla, con un nivel que depende de la página.

### Muévelo, automatízalo, quítalo

- [Exportar e importar una sesión](https://turno.wimo.dev/es/docs/browser/moving-a-session): una sesión iniciada en un solo archivo, cifrado con tu frase de contraseña (scrypt y AES-256-GCM), que vence.
- [Desde la terminal](https://turno.wimo.dev/es/docs/browser/actions#from-the-shell): `turno-browser do <id> open`, `snapshot`, `click`, con el mismo navegador y las mismas reglas.
- [Desde tu código](https://turno.wimo.dev/es/docs/browser/library): `turno-browser/page` le da a una página de Playwright o patchright el snapshot compacto y la espera adaptativa.
- [Grabaciones](https://turno.wimo.dev/es/docs/browser/flows#recordings-and-traces): una captura después de cada acción, ninguna de una página en la que entró un secreto.
- [doctor, status y show](https://turno.wimo.dev/es/docs/browser/identities#doctor): revisiones de los navegadores y las identidades, cada identidad de un vistazo y cada ajuste con su origen.
- [Configurado por un script, quitado por completo](https://turno.wimo.dev/es/docs/browser/reference/cli#turno-browser-remove): `init --identity <id> --agent <agent> --yes --json` configura una sin preguntar nada, y `remove <id>` revisa que no quede nada.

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
turno-browser do school open https://example.com
turno-browser do school snapshot
turno-browser background stop school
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
[good first issue](https://github.com/wimo-dev/turno/labels/good%20first%20issue) son un buen
inicio. Lee [CONTRIBUTING.md](CONTRIBUTING.md), el [Código de Conducta](CODE_OF_CONDUCT.md) y la
[política de IA](AI_POLICY.md). Las preguntas e ideas van a
[Discussions](https://github.com/wimo-dev/turno/discussions), que tiene una categoría en español.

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
