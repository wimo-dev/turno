/**
 * What a page says when it stops the browser, by kind and language, and the marks the bot
 * protection vendors leave on their block pages whatever the site's language. `detectors.ts`
 * matches them; this file is only the data, so a phrase or a vendor is one line here and one
 * fixture page in `test/fixtures/challenges/`.
 *
 * Phrases are written in plain form: lower case, without accents, with a straight apostrophe.
 * The page's text is brought to the same form before it is searched, so "Sesión expirada",
 * "SESION EXPIRADA" and "sesion expirada" all match `sesion expirada`. A phrase matches
 * anywhere in the title, or in the visible text of a short page.
 */

/**
 * What a page asks for. `captcha`: a puzzle a solver or a person answers. `verify`: proof that
 * the account's owner is there (a code, a prompt on a phone). `block`: nothing to answer; the
 * site refuses this browser or this address, for now (a rate limit) or for good. `locked`: the
 * site refuses this account; signing in again makes it worse. `signed-out`: the session ended
 * and a sign-in brings it back; it is not the site stopping the browser, so it is not logged.
 * `code`: the sign-in asks for a one-time code, sent by email or SMS or shown by an authenticator
 * app; a phrase counts only on a page with a field to type the code into. It is a step of the
 * account's sign-in, not the site stopping the browser, so it is not logged either.
 * `unavailable`: the site cannot serve the page right now (its server is down, a gateway timed
 * out, maintenance); nothing to answer, the browser is not refused, and another browser or address
 * does not help: try again later. It is not the site stopping the browser, so it is not logged.
 */
export type ChallengeKind = "captcha" | "verify" | "code" | "block" | "locked" | "signed-out" | "unavailable";

type Lang = "en" | "es" | "pt";

/** Phrases per kind and language, in report order. */
export const CHALLENGE_PHRASES: readonly { kind: ChallengeKind; lang: Lang; phrases: readonly string[] }[] = [
  {
    kind: "captcha",
    lang: "en",
    phrases: [
      "captcha",
      "verify you are human",
      "are you a robot",
      "not a robot",
      "unusual traffic",
      "checking your browser",
      "just a moment",
    ],
  },
  {
    kind: "captcha",
    lang: "es",
    phrases: [
      "no soy un robot",
      "no eres un robot",
      "verifica que eres humano",
      "verifique que es humano",
      "verificando que usted es un ser humano",
      "demuestra que eres humano",
      "trafico inusual",
      "comprobando su navegador",
      "comprobando tu navegador",
    ],
  },
  {
    kind: "captcha",
    lang: "pt",
    phrases: [
      "nao sou um robo",
      "voce e um robo",
      "verificando se voce e humano",
      "confirme que voce e humano",
      "trafego incomum",
      "verificando seu navegador",
    ],
  },
  { kind: "verify", lang: "en", phrases: ["verify it's you", "confirm it's you", "verify your identity"] },
  {
    kind: "verify",
    lang: "es",
    phrases: [
      "verifica que eres tu",
      "confirma que eres tu",
      "verifique que es usted",
      "confirme que es usted",
      "verifica tu identidad",
      "verifique su identidad",
      "confirma tu identidad",
    ],
  },
  {
    kind: "verify",
    lang: "pt",
    phrases: ["confirme que e voce", "verifique que e voce", "verifique sua identidade", "confirme sua identidade"],
  },
  {
    kind: "code",
    lang: "en",
    phrases: [
      "verification code",
      "security code",
      "one-time code",
      "one-time password",
      "authentication code",
      "enter the code",
      "enter the 6-digit code",
      "authenticator app",
      "two-factor authentication",
      "two-step verification",
      "2-step verification",
      "we sent a code",
      "we've sent a code",
    ],
  },
  {
    kind: "code",
    lang: "es",
    phrases: [
      "codigo de verificacion",
      "codigo de seguridad",
      "validacion de codigo",
      "codigo de un solo uso",
      "ingrese el codigo",
      "ingresa el codigo",
      "introduce el codigo",
      "introduzca el codigo",
      "aplicacion authenticator",
      "aplicacion de autenticacion",
      "verificacion en dos pasos",
      "autenticacion de dos factores",
      "te enviamos un codigo",
      "le enviamos un codigo",
      "hemos enviado un codigo",
    ],
  },
  {
    kind: "code",
    lang: "pt",
    phrases: [
      "codigo de verificacao",
      "codigo de seguranca",
      "digite o codigo",
      "insira o codigo",
      "informe o codigo",
      "aplicativo autenticador",
      "verificacao em duas etapas",
      "autenticacao em duas etapas",
      "autenticacao de dois fatores",
      "enviamos um codigo",
    ],
  },
  {
    kind: "signed-out",
    lang: "en",
    phrases: [
      "session expired",
      "session has expired",
      "session timed out",
      "session has timed out",
      "you have been signed out",
      "you have been logged out",
      "you've been signed out",
      "you've been logged out",
    ],
  },
  {
    kind: "signed-out",
    lang: "es",
    phrases: [
      "sesion expirada",
      "sesion ha expirado",
      "sesion caducada",
      "sesion ha caducado",
      "sesion ha finalizado",
      "se ha cerrado la sesion",
      "has cerrado sesion",
    ],
  },
  {
    kind: "signed-out",
    lang: "pt",
    phrases: ["sessao expirada", "sessao expirou", "sessao encerrada", "sessao foi encerrada"],
  },
  {
    kind: "block",
    lang: "en",
    phrases: [
      "access denied",
      "request blocked",
      "attention required",
      "you have been blocked",
      "you've been blocked",
      "too many requests",
      "too many attempts",
      "you are being rate limited",
      "rate limit exceeded",
    ],
  },
  {
    kind: "block",
    lang: "es",
    phrases: [
      "acceso denegado",
      "acceso bloqueado",
      "solicitud bloqueada",
      "has sido bloqueado",
      "ha sido bloqueado",
      "demasiadas solicitudes",
      "demasiadas peticiones",
      "demasiados intentos",
    ],
  },
  {
    kind: "block",
    lang: "pt",
    phrases: [
      "acesso negado",
      "acesso bloqueado",
      "solicitacao bloqueada",
      "voce foi bloqueado",
      "muitas solicitacoes",
      "muitas requisicoes",
      "muitas tentativas",
    ],
  },
  {
    kind: "unavailable",
    lang: "en",
    phrases: [
      // Cloudflare's origin-side 5xx titles (520 to 526):
      // https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/
      "web server returns an unknown error",
      // 520 in both wordings, and 524 by its title's code: "a timeout occurred" alone is also how
      // a site says a session ended.
      "web server is returning an unknown error",
      "524: a timeout occurred",
      "web server is down",
      "connection timed out",
      "origin is unreachable",
      "ssl handshake failed",
      "invalid ssl certificate",
      // Imperva's origin-server errors 8, 20 and 26 (its 14 to 18 are blocks):
      // https://docs.imperva.com/en-US/bundle/cloud-application-security/page/error-codes.htm
      "tcp rst from origin",
      "tcp timeout to origin",
      "ssl failure to origin",
      "bad gateway",
      "gateway timeout",
      "gateway time-out",
      "service unavailable",
      "temporarily unavailable",
      "under maintenance",
      "down for maintenance",
    ],
  },
  {
    kind: "unavailable",
    lang: "es",
    phrases: ["en mantenimiento", "servicio no disponible", "temporalmente fuera de servicio"],
  },
  { kind: "unavailable", lang: "pt", phrases: ["em manutencao", "servico indisponivel"] },
  {
    kind: "locked",
    lang: "en",
    phrases: [
      "account locked",
      "account is locked",
      "account has been locked",
      "account is suspended",
      "account has been suspended",
      "account has been disabled",
    ],
  },
  {
    kind: "locked",
    lang: "es",
    phrases: [
      "cuenta bloqueada",
      "cuenta esta bloqueada",
      "cuenta ha sido bloqueada",
      "usuario bloqueado",
      "usuario ha sido bloqueado",
      "cuenta suspendida",
      "cuenta ha sido suspendida",
      "cuenta deshabilitada",
    ],
  },
  {
    kind: "locked",
    lang: "pt",
    phrases: [
      "conta bloqueada",
      "conta esta bloqueada",
      "conta foi bloqueada",
      "usuario foi bloqueado",
      "conta suspensa",
      "conta desativada",
    ],
  },
];

/**
 * Marks a vendor's block page carries in any language: its reference number or its fixed
 * English sentence, or (`markup`) its challenge's frame, script or button element in the shown
 * markup of a short page. Only the vendor's label goes to the reputation log, never the number. A page
 * with a phrase above takes that phrase's kind (Cloudflare's captcha page has a Ray ID too, its
 * origin error page says the site is unavailable); a page with only a vendor mark is a block.
 */
export const BLOCK_VENDORS: readonly { marker: string; pattern: RegExp; markup?: string }[] = [
  { marker: "cloudflare: ray id", pattern: /\bray id:? ?[0-9a-f]{16}\b/ },
  { marker: "akamai: reference number", pattern: /\breference ?# ?\d+\.[0-9a-f]+\.\d+\.[0-9a-f]+/ },
  // The name before "incident ID", or after the ID's own number ("Incident ID: 1234...  Powered by Imperva").
  {
    marker: "imperva: incident id",
    pattern:
      /\b(?:incapsula|imperva)\b.{0,200}\bincident id\b|\bincident id:? ?\d[\d-]{8,}(?![\d-]).{0,300}\b(?:incapsula|imperva)\b/,
  },
  { marker: "f5: requested url was rejected", pattern: /\bthe requested url was rejected\b/ },
  // The name alone is a "protected by" footer on normal pages; the block page also has an incident ID.
  { marker: "radware", pattern: /\bradware\b.{0,300}\bincident id\b|\bincident id\b.{0,300}\bradware\b/ },
  // `markup`: the tag names whose opening the pattern reads, its attributes and the `>` that ends it.
  {
    marker: "datadome: captcha-delivery",
    pattern: /\bsrc=["']?https:\/\/[a-z0-9.-]*\bcaptcha-delivery\.com\/(?:captcha\/|c\.js\b)/i,
    markup: "iframe|script",
  },
  { marker: "perimeterx: px-captcha", pattern: /\bid=["']?px-captcha["'\s>]/i, markup: "[a-z]+" },
];

/**
 * Response headers by which a vendor's edge says it refused a fetch or XHR itself (the
 * reputation log's `api-block`, confidence high). A header that only says a vendor serves the
 * site (`cf-ray`) is not one: the site's own refusals carry it too.
 */
export const API_BLOCK_VENDORS: readonly { vendor: string; header: string; value?: string }[] = [
  { vendor: "cloudflare", header: "cf-mitigated" },
  // An answer the edge made itself; the site's own answers carry the site's server name.
  { vendor: "akamai", header: "server", value: "akamaighost" },
];

/**
 * Where a one-time code comes from, when the page says: one marker each (`channel: email`), so
 * the agent knows whom to ask. Matched in the visible text of a page already found to ask for a
 * code, in plain form.
 */
export const CODE_CHANNELS: readonly { marker: string; pattern: RegExp }[] = [
  { marker: "channel: email", pattern: /\b(e-?mail|correo|correio)\b/ },
  { marker: "channel: sms", pattern: /\b(sms|text message|mensaje de texto|mensagem de texto)\b/ },
  {
    marker: "channel: authenticator app",
    pattern: /\b(authenticator|autenticador|aplicacion de autenticacion|app de autenticacion)\b/,
  },
];

/**
 * The widget each captcha page carries, by kind. This is the table the native scan
 * (`turno-captcha-core`) and its TypeScript twin (`captcha-core/detect.ts`) are built from, so a
 * vendor that changes its markup is one line here; the scan folds the page to lower case first,
 * so the markers are lower case.
 */
export const CAPTCHA_WIDGET_MARKERS: readonly { kind: string; marker: string }[] = [
  { kind: "turnstile", marker: "cf-turnstile" },
  { kind: "turnstile", marker: "challenges.cloudflare.com" },
  { kind: "turnstile", marker: "turnstile/v0/api.js" },
  { kind: "recaptcha", marker: "g-recaptcha" },
  { kind: "recaptcha", marker: "google.com/recaptcha" },
  { kind: "recaptcha", marker: "recaptcha/api.js" },
  { kind: "recaptcha", marker: "recaptcha.net/recaptcha" },
  { kind: "hcaptcha", marker: "h-captcha" },
  { kind: "hcaptcha", marker: "hcaptcha.com" },
  { kind: "hcaptcha", marker: "_incapsula_resource" },
  { kind: "friendlycaptcha", marker: "frc-captcha" },
  { kind: "friendlycaptcha", marker: "data--frc-frame-id" },
  { kind: "friendlycaptcha", marker: "friendlycaptcha.com" },
  { kind: "geetest", marker: "gt4.js" },
  { kind: "geetest", marker: "geetest_" },
  { kind: "datadome", marker: "captcha-delivery.com" },
  { kind: "perimeterx", marker: 'id="px-captcha"' },
  { kind: "perimeterx", marker: "id='px-captcha'" },
];
