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
 */
export type ChallengeKind = "captcha" | "verify" | "block" | "locked" | "signed-out";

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
 * English sentence. Only the vendor's label goes to the reputation log, never the number. A page
 * with a phrase above takes that phrase's kind (Cloudflare's captcha page has a Ray ID too); a
 * page with only a vendor mark is a block.
 */
export const BLOCK_VENDORS: readonly { marker: string; pattern: RegExp }[] = [
  { marker: "cloudflare: ray id", pattern: /\bray id:? ?[0-9a-f]{16}\b/ },
  { marker: "akamai: reference number", pattern: /\breference ?# ?\d+\.[0-9a-f]+\.\d+\.[0-9a-f]+/ },
  { marker: "imperva: incident id", pattern: /\b(incapsula|imperva)\b.{0,200}\bincident id\b/ },
  { marker: "f5: requested url was rejected", pattern: /\bthe requested url was rejected\b/ },
  // The name alone is a "protected by" footer on normal pages; the block page also has an incident ID.
  { marker: "radware", pattern: /\bradware\b.{0,300}\bincident id\b|\bincident id\b.{0,300}\bradware\b/ },
];
