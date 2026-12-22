<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/wimo-dev/turno/main/docs/assets/turno-cli-logo-dark.svg">
    <img src="https://raw.githubusercontent.com/wimo-dev/turno/main/docs/assets/turno-cli-logo-light.svg" alt="turno" width="168" height="56">
  </picture>
</p>

<p align="center">
  <b>Cambia de cuenta. Conserva todo lo demás.</b>
</p>

<p align="center">
  <a href="https://turno-cli.wimo.dev/es"><b>turno-cli.wimo.dev</b></a> · <a href="https://turno-cli.wimo.dev/es/docs">Documentación</a> · <a href="https://turno-cli.wimo.dev/es/releases/cli">Versiones</a> · <a href="https://github.com/wimo-dev/turno/blob/main/packages/turno/README.md">English</a> · Español
</p>

> **Esta página es de turno CLI.** turno browser, un navegador que tus agentes usan con tus
> cuentas, está en la [portada del repositorio](https://github.com/wimo-dev/turno/blob/main/README.es.md)
> y en [turno.wimo.dev/es](https://turno.wimo.dev/es).

**¿Cambias de cuenta? La conversación sigue.** La misma sesión continúa en tu otra cuenta, con
todo su contexto, sus servidores MCP con la sesión ya iniciada y un perfil de navegador que
conserva sus inicios de sesión. turno es para quien usa una cuenta de trabajo y una personal con
sus agentes de código.

- **Tu conversación.** Una sesión de Claude Code que empezó con una cuenta sigue con otra, o se
  bifurca en una segunda: `turno session handoff trabajo` imprime el comando.
- **Tus sesiones de MCP.** Un gateway local inicia sesión en cada servidor remoto con OAuth una
  vez por cuenta (`turno mcp login <servidor>`), y todas las sesiones de agente de esa cuenta
  llegan a él a través del gateway.
- **Tu sesión del navegador.** Un perfil real de Chrome por identidad que conserva sus inicios
  de sesión (el paquete aparte `turno-browser`), y enlaces de claude.ai que abren con la cuenta
  de la sesión (`turno open`).
- **Tu control.** Tres skills del plugin de Claude Code mueven trabajo entre cuentas desde dentro
  de una sesión: `/switch-account`, `/fork-session` y `/copy-artifact`.
- **La cuenta correcta, sola.** Cada carpeta de proyecto tiene su cuenta, en Claude Code, Codex,
  Copilot CLI y Cursor CLI.
- **Fácil de probar, fácil de deshacer.** `npx turno-cli demo` corre en un HOME desechable, y
  `turno undo` regresa cada archivo que un comando cambió.

El mismo gateway arranca cada servidor MCP una sola vez y lo comparte entre sesiones; el ahorro
de memoria medido está en [BENCHMARKS.md](https://github.com/wimo-dev/turno/blob/main/BENCHMARKS.md). En
[turno-cli.wimo.dev](https://turno-cli.wimo.dev/es) está la historia completa, con una imagen de cada
parte que puedes probar.

![turno demo: dos perfiles, un gateway, la status line, el selector y turno doctor, en un HOME desechable](https://raw.githubusercontent.com/wimo-dev/turno/main/docs/assets/demo.gif)

## Instalación

```sh
# pruébalo primero, en un HOME desechable; no toca tu configuración
npx turno-cli demo
```

Luego instálalo con el gestor de paquetes que ya usas (macOS o Linux, Node 22.11 o más nuevo):

```sh
npm install --global turno-cli
pnpm add --global turno-cli
bun add --global turno-cli
# yarn 1 (classic); yarn 2 y posteriores no instalan global
yarn global add turno-cli
brew tap wimo-dev/turno && brew trust wimo-dev/turno && brew install turno
```

El paquete de npm se llama `turno-cli`; el comando que instala es `turno`, y `turno upgrade` lo
actualiza después con la misma herramienta. `npx turno-cli`, `pnpm dlx turno-cli` y
`bunx turno-cli` lo ejecutan una vez sin instalarlo. No ejecuta scripts de instalación, y npm y
Homebrew instalan exactamente las versiones de dependencias que se probaron, desde su
`npm-shrinkwrap.json` (pnpm, bun y yarn resuelven por su cuenta las dependencias de sus
dependencias). CI lo instala de todas estas formas en macOS y Linux. Nada sale de tu máquina: no
hay cuenta, ni telemetría, ni proxy del tráfico con el modelo.

## Inicio rápido

```sh
# encuentra tus agentes, perfiles, carpetas y servidores MCP, muestra el diff,
# arranca el gateway y apunta cada perfil a él
turno init
# inicia sesión una vez por perfil (/login)
claude-trabajo
# Claude Code, con la cuenta de esta carpeta
cd ~/code/acme && turno auto
# dónde estás: esta carpeta, cuentas, gateway y qué sigue
turno
```

`turno init` pregunta antes de adoptar cualquier cosa y escribe todo como un solo cambio, así
que un solo `turno undo <stamp>` lo revierte. El gateway corre como servicio de sesión (launchd
en macOS, systemd --user en Linux); `turno init --no-start` lo deja para después
(`turno mcp daemon start` y luego `turno mcp sync`). Paso a paso:

```sh
# ~/.claude-trabajo y el comando claude-trabajo
turno profile add trabajo --color violet
turno profile add personal
# inicia sesión una vez por perfil (/login)
claude-trabajo
# esta carpeta y todo lo que tiene adentro
turno profile assign ~/code/acme trabajo
# carpetas sin regla
turno config set default personal
# mcp.toml a partir de los servidores que ya tienes
turno mcp import --move-secrets --write
# el gateway, y cada perfil apuntando a él
turno mcp daemon start && turno mcp sync
# Claude Code con la cuenta del trabajo
cd ~/code/acme && turno auto
```

Los perfiles de Codex, Copilot y Cursor son iguales, con `--agent codex|copilot|cursor`. Los
lanzadores van en `~/.local/bin`; si no está en tu `PATH`, `turno profile add` te da la línea
que hay que agregar y mientras tanto funciona `turno trabajo`. `turno auto` nunca cambia de
cuenta en silencio: si falta el perfil o `config.toml` tiene un error, se detiene y te dice el
comando que lo arregla.

Una regla de carpeta también puede elegir qué servidores MCP ven las sesiones de esa carpeta:

```toml
[[projects]]
path = "~/code/oss"
mcp_deny = ["mail"]     # aquí las sesiones ven todos los servidores MCP menos mail
```

Los detalles de cada agente están en [docs/agents.md](https://github.com/wimo-dev/turno/blob/main/docs/agents.md), los del gateway en
[docs/mcp.md](https://github.com/wimo-dev/turno/blob/main/docs/mcp.md), y la referencia completa de comandos y configuración, en el
[README en inglés](https://github.com/wimo-dev/turno/blob/main/packages/turno/README.md#reference).

## Un navegador por identidad

```sh
# paquete aparte, no se instala con turno
npm install --global turno-browser
# una identidad; imprime su bloque de mcp.toml
turno identity add browser:escuela
# sírvela a tus agentes: escribe el bloque en mcp.toml y sincroniza
turno browser serve escuela
# inicia sesión a mano una vez; las cookies se conservan
turno identity login browser:escuela
```

`turno-browser` es su propio servidor MCP. Maneja Google Chrome, o Brave o Edge, con ventana y
con un perfil persistente por identidad, así que un agente trabaja dentro de las sesiones que tú
iniciaste a mano. Cada identidad mantiene fijos su zona horaria, sus idiomas y su configuración
regional (`turno browser show|set <id>`).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://turno.wimo.dev/browser-side-panel-dark.png">
  <img src="https://turno.wimo.dev/browser-side-panel.png" alt="El panel lateral en la ventana de Chrome del propio agente, con el paso que el agente hace o el que espera que hagas tú" width="300">
</picture>

El panel lateral en la ventana del propio agente: el paso que hace ahora, los anteriores y una
tarjeta ámbar cuando te espera.

- **Credenciales que el agente nunca ve.** `turno browser vault add` guarda usuario, contraseña
  y un secreto TOTP opcional por sitio en el almacén de secretos del sistema, y
  `turno browser vault passkey add` agrega las passkeys del sitio. La herramienta
  `browser_login` inicia sesión con ellas solo en las direcciones de ese sitio, y los valores
  quedan ocultos en todos los resultados. Una contraseña o un código de un solo uso nunca
  regresa al agente, lo escriba quien lo escriba.
- **El último clic es tuyo.** El agente no hace clic en un botón que hace un pedido, paga, envía,
  publica o confirma un borrado: te lo pide a ti. Una contraseña, un captcha, un segundo factor o
  una passkey que la bóveda no puede responder te llegan con un aviso en la página, el agente
  nunca recibe lo que escribiste, y tu sistema muestra una notificación cada vez que el agente te
  espera.
- **Ves lo que hace, y puedes enseñarle una tarea.** En un Chrome con ventana, el panel lateral
  de la propia ventana del agente lista sus pasos, con Pausar y Devolver el control, y
  `turno browser live <id>` abre la vista completa. `turno browser teach <id> --name <flujo>`
  guarda como flujo una tarea que haces una vez en esa ventana, y el agente la repite.
- **Limpia lo que deja.** Mantiene 8 pestañas como máximo por navegador de sesión, pone en espera
  una pestaña sin uso a los 5 minutos y la cierra a los 15, y cierra las ventanas emergentes que
  nadie pidió. Chrome se cierra tras 15 minutos sin llamadas y vuelve a abrir en la siguiente, y
  mcpd detiene el servidor a los 30 (ver [Browsers](https://github.com/wimo-dev/turno/blob/main/docs/mcp.md#browsers)). Cuando el agente
  termina, Chrome se cierra con él, y un Chrome que dejó abierto una ejecución interrumpida se
  cierra en el siguiente arranque. Cuando el sistema reporta poca memoria, un modo de bajos
  recursos se activa solo: una sesión de cinco pestañas pasó de unos 875 MB a unos 385 MB
  mientras el agente trabajaba (medido el 2026-11-30).
- **Menos tokens y menos idas y vueltas.** El snapshot conserva cada elemento con el que el
  agente actúa y deja fuera el resto (la portada de Hacker News pasó de 12,238 a 3,786 tokens,
  medido el 2026-11-25), una página muy larga llega como un índice que se lee por partes, y
  `browser_batch` corre hasta 20 acciones en una sola llamada. La espera después de un clic
  termina cuando la página acaba: de 842 a 419 ms en la mediana (medido el 2026-11-30).
- **Repeticiones que revisan el elemento.** Cada sesión se guarda como un flujo que el agente
  vuelve a correr con `browser_replay`, y cada paso revisa que actúa sobre el mismo elemento con
  el que se grabó: en cinco versiones cambiadas de un formulario, las repeticiones pasaron de 3
  clics en el elemento equivocado en 45 pasos a ninguno, y un paso cuyo elemento cambió se
  rechaza (medido el 2026-11-30).
- **Sesiones que se pueden mover.** `turno browser export <id> --out <archivo>` escribe las
  cookies, el almacenamiento de los sitios y la configuración de una identidad en un archivo
  cifrado con una frase, con vencimiento, y `turno browser import <archivo>` lo lee en otra
  máquina. La bóveda de credenciales nunca sale.
- **Varios agentes, un navegador.** Varias sesiones de agente usan a la vez el Chrome de una
  identidad, cada una en sus propias pestañas.
- **Páginas más ligeras.**
  `turno browser set <id> --block-trackers true --block-types image,media --cache` bloquea
  rastreadores, imágenes, audio, video o fuentes, y guarda recursos estáticos en una caché en
  disco.
- **Salud que puedes revisar.** `turno browser doctor [--fix]` revisa Chrome y cada identidad, y
  `turno browser reputation` muestra cuántas veces cada sitio le puso un desafío.

Más detalle en [Identidades del navegador](https://turno.wimo.dev/es/docs/browser/identities) y
[`turno browser`](https://turno-cli.wimo.dev/es/docs/reference/cli/browser), y el recorrido completo
en [turno.wimo.dev/es](https://turno.wimo.dev/es).

**Uso aceptable.** Úsalo con tus propias cuentas, o con cuentas cuyos dueños te autorizaron a
usarlas, en sitios cuyos términos permitan ese acceso automatizado, y a ritmo humano. Una
empresa o un programa que lo use para sus propios clientes necesita la autorización de cada
cliente para las cuentas y credenciales que usa, y responde por esa autorización y por los
términos de cada sitio. No lo uses para sortear controles de acceso, muros de pago o límites,
para extraer datos a gran escala, ni para entrar a cuentas sin la autorización de su dueño. Las
acciones en lenguaje natural se activan cuando un modelo puede responderlas (el de tu cliente,
una API key en el entorno o una CLI con tu sesión), y la resolución de captchas cuando
configuras la clave de un servicio; las dos envían contenido de la página a un tercero, y
resolver captchas puede incumplir los términos de un sitio.

## Preguntas frecuentes

**¿Está permitido usar varias cuentas?** Depende de tu plan, no de turno. turno ejecuta la CLI
oficial de cada proveedor sin modificarla, y cada cuenta inicia sesión con el login del propio
proveedor en su propia carpeta. El uso pensado es separar cuentas de trabajo y personales. No lo
uses para sortear límites de uso ni salvaguardas; lee [Vendor terms](https://github.com/wimo-dev/turno/blob/main/packages/turno/README.md#vendor-terms).

**¿Dónde quedan mis credenciales?** Donde cada agente las guarda, dentro de la carpeta del perfil
(o en el Llavero, si el agente lo usa). turno nunca lee, copia ni reenvía tokens de sesión. Los
secretos MCP que mueves con `--move-secrets` y los tokens OAuth de servidores MCP remotos van al
Llavero de macOS o al Secret Service de Linux. Qué guarda turno y dónde: [SECURITY.md](https://github.com/wimo-dev/turno/blob/main/SECURITY.md).

**¿turno ve mis prompts?** No. Lanza el agente y se hace a un lado. Solo las llamadas a
herramientas MCP pasan por `mcpd`, en `127.0.0.1` y con un token por perfil.

**¿Pueden usar turno los scripts y los agentes?** Sí. turno solo pregunta cuando hay una
persona en una terminal: con `--no-input` (o `TURNO_NO_INPUT=1`), cuando stdin no es una
terminal y dentro de una sesión de agente de Claude Code, Codex, Copilot CLI, Cursor o
Gemini CLI nunca pregunta. Un comando que necesitaría preguntar termina con código 2 y nombra la
opción que lo responde, por ejemplo `turno: init needs an answer; pass --yes (or run it in a terminal)`.
`TURNO_NO_INPUT=0` te deja responder en la terminal de un editor que define la variable de un
agente. Un comando que necesita un perfil y no lo recibe (`turno profile assign`, `turno run`,
`turno session handoff`, `turno limit set`) muestra una lista para elegir en una terminal
(flechas o j/k, escribir para filtrar, Enter, Esc para cancelar); `turno run` muestra primero
`auto`, con el perfil que le toca a esta carpeta (`auto (work)`). Fuera de una terminal termina
con código 2 y lista los perfiles: `pass a profile: personal, work`.

**¿Cómo lo deshago?** Cada comando que escribe guarda una copia de lo que cambia:
`turno undo --list` las muestra y `turno undo <stamp>` las restaura (las copias de más de 30
días se borran, conservando las 10 más recientes). Para quitar turno, `turno uninstall
--dry-run` muestra lo que turno configuró (servicio, lanzadores, entradas MCP, status line,
configuración) y `turno uninstall` lo quita; después, `npm uninstall --global turno-cli`. Las
carpetas de los perfiles, que guardan tus credenciales y tu historial, se quedan hasta que tú
las borres. `turno uninstall --purge` también borra el estado y las cachés de turno (copias,
registros, uso, servidores MCP instalados), y después `turno undo` ya no tiene qué restaurar.

## Contribuir

Las preguntas en español son bienvenidas en
[Discussions](https://github.com/wimo-dev/turno/discussions), en la categoría Español.
Lee [CONTRIBUTING.md](https://github.com/wimo-dev/turno/blob/main/CONTRIBUTING.md) antes de abrir un pull request.
Licencia Apache 2.0.

## Documentación

[turno-cli.wimo.dev](https://turno-cli.wimo.dev/es) es el sitio: una portada que cuenta la historia en
ocho partes y la [documentación](https://turno-cli.wimo.dev/es/docs), con guías por problema,
conceptos, la referencia generada desde el código y una página de solución por cada hallazgo de
`turno doctor`. Los primeros pasos y las preguntas frecuentes están en español; las demás
páginas avisan cuando siguen en inglés.
