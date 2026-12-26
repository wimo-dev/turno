import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatBenchTable } from "../src/bench.js";
import {
  CHALLENGE_MARKERS,
  classifyChallenge,
  decodeEntities,
  detectChallenge,
  parseRebrowser,
  parseSannysoft,
  textOf,
} from "../src/detectors.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("parseRebrowser", () => {
  const r = parseRebrowser(fixture("rebrowser.html"));

  it("reads every row with its status", () => {
    expect(r.tests.map((t) => [t.name, t.status])).toEqual([
      ["dummyFn", "untriggered"],
      ["runtimeEnableLeak", "pass"],
      ["viewport", "warn"],
      ["navigatorWebdriver", "pass"],
      ["headless", "fail"],
      ["storagePartitioning", "fail"],
    ]);
    expect([r.passed, r.failed, r.warned, r.untriggered]).toEqual([2, 2, 1, 1]);
  });

  it("keeps notes short, without the JSON blocks or leading marks", () => {
    expect(r.tests.find((t) => t.name === "viewport")!.note).toBe(
      "Viewport has default Playwright values. Use viewport: null in options.",
    );
    expect(r.tests.find((t) => t.name === "headless")!.note).toBe(
      "HeadlessChrome is in the user agent or navigator.userAgentData.brands.",
    );
    expect(r.tests.find((t) => t.name === "storagePartitioning")!.note).toContain("page's localStorage");
  });

  it("returns nothing when the table is missing", () => {
    expect(parseRebrowser("<html><body>loading</body></html>").tests).toEqual([]);
  });
});

describe("parseSannysoft", () => {
  it("counts failed rows across both tables and ignores scripts", () => {
    const r = parseSannysoft(fixture("sannysoft.html"));
    expect(r.failed).toBe(3);
    expect(r.passed).toBe(4);
    expect(r.failedNames).toEqual(["User Agent (Old)", "HEADCHR_UA", "CHR_MEMORY"]);
  });
});

describe("detectChallenge", () => {
  it("finds challenge phrases in the title and visible text", () => {
    const c = detectChallenge(fixture("challenge.html"));
    expect(c.title).toBe("Just a moment...");
    expect(c.markers).toEqual(["verify you are human", "unusual traffic", "just a moment"]);
  });

  it("ignores words that only appear in scripts and styles", () => {
    const c = detectChallenge(fixture("clean.html"));
    expect(c).toEqual({ title: "Student portal", markers: [] });
  });
});

describe("classifyChallenge", () => {
  const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body>${body}</body></html>`;

  it("sorts a challenge page into captcha, verify (it's you) or block", () => {
    expect(classifyChallenge(fixture("challenge.html"))).toEqual({
      kind: "captcha",
      markers: ["verify you are human", "unusual traffic", "just a moment"],
    });
    expect(
      classifyChallenge(page("Sign in", "<h1>Verify it&#39;s you</h1><p>To help keep your account safe</p>")),
    ).toEqual({ kind: "verify", markers: ["verify it's you"] });
    expect(classifyChallenge(page("Sign in", "<h1>Verify it’s you</h1>"))!.kind).toBe("verify");
    expect(classifyChallenge(page("Attention Required! | Example", "<h1>Sorry, you have been blocked</h1>"))).toEqual({
      kind: "block",
      markers: ["attention required", "you have been blocked"],
    });
    expect(classifyChallenge(page("Access Denied", "You don't have permission to access this server.")))!.toMatchObject(
      { kind: "block" },
    );
  });

  it("ignores a clean page, and a long article that only mentions a marker", () => {
    expect(classifyChallenge(fixture("clean.html"))).toBeUndefined();
    const article = page("How CAPTCHAs work", `<p>${"A captcha is a test. ".repeat(10)}</p>`);
    expect(classifyChallenge(article), "a marker in the title still counts").toMatchObject({ kind: "captcha" });
    const long = page("Security blog", `<p>${"Words about the web. ".repeat(300)} Some sites show a captcha.</p>`);
    expect(classifyChallenge(long), "a marker deep in a long page is not a challenge").toBeUndefined();
  });
});

describe("classifyChallenge in Spanish, Portuguese and by vendor", () => {
  // Each fixture is a page as a site serves it; the vendor pages keep the vendor's own wording.
  const cases: [file: string, kind: string, marker: string][] = [
    ["es-captcha.html", "captcha", "no soy un robot"],
    ["pt-captcha-cloudflare.html", "captcha", "verificando se voce e humano"],
    ["es-verify-phone.html", "verify", "verifica que eres tu"],
    ["pt-verify.html", "verify", "confirme que e voce"],
    ["es-block.html", "block", "acceso denegado"],
    ["pt-block.html", "block", "acesso negado"],
    ["en-rate-limit.html", "block", "too many requests"],
    ["es-rate-limit.html", "block", "demasiadas solicitudes"],
    ["pt-rate-limit.html", "block", "muitas requisicoes"],
    ["en-signed-out.html", "signed-out", "session has expired"],
    ["es-signed-out.html", "signed-out", "sesion ha expirado"],
    ["pt-signed-out.html", "signed-out", "sessao expirou"],
    ["en-locked.html", "locked", "account has been locked"],
    ["es-locked.html", "locked", "cuenta ha sido bloqueada"],
    ["pt-locked.html", "locked", "conta esta bloqueada"],
    ["vendor-f5.html", "block", "f5: requested url was rejected"],
    ["vendor-imperva.html", "block", "imperva: incident id"],
    ["vendor-akamai.html", "block", "akamai: reference number"],
    ["vendor-radware.html", "block", "radware"],
    ["vendor-cloudflare-1020.html", "block", "cloudflare: ray id"],
    ["vendor-datadome.html", "block", "datadome: captcha-delivery"],
    ["vendor-perimeterx.html", "block", "perimeterx: px-captcha"],
    ["vendor-cloudflare-521.html", "unavailable", "web server is down"],
    ["vendor-imperva-origin.html", "unavailable", "tcp rst from origin"],
    ["vendor-imperva-15.html", "block", "imperva: incident id"],
    ["vendor-imperva-powered.html", "block", "imperva: incident id"],
    ["es-unavailable.html", "unavailable", "en mantenimiento"],
    ["pt-unavailable.html", "unavailable", "servico indisponivel"],
    // A cookie consent beside the heading asks nothing typed.
    ["en-unavailable-consent.html", "unavailable", "down for maintenance"],
    ["en-unavailable-rate-limit.html", "block", "too many requests"],
  ];

  it.each(cases)("%s is %s (%s)", (file, kind, marker) => {
    const found = classifyChallenge(fixture(`challenges/${file}`));
    expect(found?.kind).toBe(kind);
    expect(found?.markers).toContain(marker);
  });

  it("reads a markup mark only where the vendor's challenge is, not its tag on normal pages", () => {
    const [px, frame] = ['<div id="px-captcha"></div>', '<iframe src="https://geo.captcha-delivery.com/captcha/?x=1">'];
    // A vendor's tag on a normal page; hidden, in a comment and in a script's code; a long page.
    for (const body of [
      '<script src="https://js.datadome.co/tags.js"></script><div class="px-captcha"></div>',
      `<div id="px-captcha" style="display:none"></div><!-- ${px} ${frame} --><script>el.innerHTML='${px}${frame}'</script>`,
      `<p>${"Our shop. ".repeat(300)}</p>${frame}${px}`,
    ])
      expect(classifyChallenge(`<body>${body}</body>`), body).toBeUndefined();
    expect(classifyChallenge(fixture("challenges/vendor-datadome-interstitial.html")), "device check").toBeUndefined();
  });

  it("lets a phrase decide the kind when a vendor's mark is also there", () => {
    // Cloudflare's interstitial carries a Ray ID too; it is still a captcha a solver can answer.
    expect(classifyChallenge(fixture("challenges/pt-captcha-cloudflare.html"))).toEqual({
      kind: "captcha",
      markers: ["verificando se voce e humano", "cloudflare: ray id"],
    });
    // Akamai's page says access denied: a block either way.
    expect(classifyChallenge(fixture("challenges/vendor-akamai.html"))!.markers).toEqual([
      "access denied",
      "akamai: reference number",
    ]);
  });

  it("says a site is unavailable when its origin error page carries a vendor's mark, and keeps the mark", () => {
    expect(classifyChallenge(fixture("challenges/vendor-cloudflare-521.html"))).toEqual({
      kind: "unavailable",
      markers: ["web server is down", "cloudflare: ray id"],
    });
    expect(classifyChallenge(fixture("challenges/vendor-imperva-origin.html"))).toEqual({
      kind: "unavailable",
      markers: ["tcp rst from origin", "imperva: incident id"],
    });
    // The vendor's own block (its error 15) has no unavailable phrase: the mark alone is a block.
    expect(classifyChallenge(fixture("challenges/vendor-imperva-15.html"))).toEqual({
      kind: "block",
      markers: ["imperva: incident id"],
    });
  });

  it("ranks every other kind above an unavailable site, except a session that ended", () => {
    const page = (body: string) => `<html><head><title>Portal</title></head><body>${body}</body></html>`;
    expect(classifyChallenge(fixture("challenges/en-unavailable-rate-limit.html"))).toEqual({
      kind: "block",
      markers: ["too many requests"],
    });
    expect(classifyChallenge(page("<p>Service unavailable. Verify you are human.</p>"))?.kind).toBe("captcha");
    expect(classifyChallenge(page("<p>Tu cuenta ha sido bloqueada. Servicio no disponible.</p>"))?.kind).toBe("locked");
    expect(classifyChallenge(page("<h1>Service unavailable</h1><p>Session expired.</p>"))?.kind).toBe("unavailable");
    // A captcha the page shows is its question, whatever its heading says about the site.
    const recaptcha = '<iframe src="https://www.google.com/recaptcha/api2/anchor?k=abc" title="reCAPTCHA"></iframe>';
    expect(classifyChallenge(page(`<h1>Service temporarily unavailable</h1>${recaptcha}`))?.kind).toBe("captcha");
    // A captcha picture that replaces both a code and an unavailable site is named once.
    const both = `<html><head><title>Service unavailable</title></head><body><input autocomplete="one-time-code"><img src="/captcha.png"></body></html>`;
    expect(classifyChallenge(both)).toEqual({ kind: "captcha", markers: ["captcha image"] });
    // Turnstile's markup does not say whether a person sees it: the page still says the site is down.
    const turnstile =
      '<div class="cf-turnstile" data-sitekey="0x4AAAAAAAAAAAAAAAAAAAAA"><input type="hidden" name="cf-turnstile-response"></div>';
    expect(classifyChallenge(page(`<h1>Down for maintenance</h1>${turnstile}`))?.kind).toBe("unavailable");
    // An unavailable site outranks a session that ended on purpose: signing in again meets the same down page.
    const ended = "<h1>Connection timed out</h1><p>Your session has expired.</p>";
    expect(classifyChallenge(page(ended))?.kind).toBe("unavailable");
    expect(classifyChallenge("<title>504 Gateway Time-out</title><h1>504 Gateway Time-out</h1>")?.kind).toBe(
      "unavailable",
    );
  });

  it("leaves an article that mentions an unavailable service, and a sign-in form's notice, alone", () => {
    expect(classifyChallenge(fixture("challenges/en-unavailable-article.html"))).toBeUndefined();
    const login = (extra: string) =>
      `<html><head><title>Sign in</title></head><body><form><input name="u"><input type="password" name="p"></form>${extra}</body></html>`;
    expect(classifyChallenge(login("<p>The portal is down for maintenance on Sunday night.</p>"))).toBeUndefined();
    // A banner or an alert on a page that works is a notice, whatever its markup.
    const banner = '<div class="alert alert-warning">Aviso: el portal estara en mantenimiento el domingo.</div>';
    expect(classifyChallenge(login(banner))).toBeUndefined();
    expect(classifyChallenge(login('<div role="alert">Service unavailable. Try again later.</div>'))).toBeUndefined();
  });

  it("keeps a help page that mentions an incident ID apart from Imperva's own page", () => {
    expect(classifyChallenge(fixture("challenges/en-incident-id-help.html"))).toBeUndefined();
  });

  it("reads no unavailable site on a page with a field, whatever vendor mark it carries", () => {
    // A sign-in that failed: its footer's phrase next to a reference number is not the site going down.
    const login =
      '<html><head><title>Sign in</title></head><body><form><input name="u"><input type="password" name="p"></form>' +
      "<footer>Connection timed out? Reference #18.abcd.1234567890.abcdef</footer></body></html>";
    expect(classifyChallenge(login)).toBeUndefined();
    // A vendor's page in the site's own template keeps its search box and stays the vendor's.
    const search = '<form><input type="search" name="q"></form>';
    expect(
      classifyChallenge(fixture("challenges/vendor-imperva-15.html").replace("</body>", `${search}</body>`))?.kind,
    ).toBe("block");
    expect(
      classifyChallenge(fixture("challenges/vendor-imperva-origin.html").replace("</body>", `${search}</body>`))?.kind,
    ).toBe("unavailable");
    // An element that is not editable is not a field: the outage page stays one.
    const down =
      '<html><head><title>Down</title></head><body><h1>Down for maintenance</h1><div contenteditable="false">x</div><p title="set contenteditable to edit">y</p></body></html>';
    expect(classifyChallenge(down)?.kind).toBe("unavailable");
    // A language picker and a consent box take nothing typed; a search box does.
    const outage = (fields: string) =>
      `<html><head><title>Sorry</title></head><body><h1>Down for maintenance</h1>${fields}<p>Back soon. We are updating our systems and will be back within the hour.</p>${"<p>More news.</p>".repeat(100)}</body></html>`;
    expect(
      classifyChallenge(outage('<select name="lang"><option>EN</option></select><input type="checkbox">'))?.kind,
    ).toBe("unavailable");
    expect(classifyChallenge(outage('<input type="search" name="q">'))).toBeUndefined();
  });

  it("reads an unavailable site only in a short page's title, the h1 of a page with no field, or a vendor's page", () => {
    const page = (title: string, body: string) =>
      `<html><head><title>${title}</title></head><body>${body}</body></html>`;
    // A status page's schedule, a sign-in step's footer, and a page whose alert says the session ended.
    const status =
      "<h1>All systems operational</h1><p>API: operational. Scheduled: down for maintenance Sunday 02:00.</p>";
    expect(classifyChallenge(page("Acme Status", status))).toBeUndefined();
    const step =
      '<h1>Welcome</h1><input name="user"><button>Next</button><footer>Live chat is temporarily unavailable.</footer>';
    expect(classifyChallenge(page("Acme Bank", step))).toBeUndefined();
    const notice =
      '<h1>Sign in</h1><input type="email"><div class="notice-message">Live chat is temporarily unavailable.</div>';
    expect(classifyChallenge(page("Acme", notice))).toBeUndefined();
    const dashboard =
      '<h1>Welcome back</h1><div class="alert alert-warning">Payments are temporarily unavailable.</div>';
    expect(classifyChallenge(page("Dashboard", dashboard))).toBeUndefined();
    const resolved = "<h1>All systems operational</h1><h2>Resolved: API gateway timeout</h2><p>Fixed.</p>";
    expect(classifyChallenge(page("Acme Status", resolved))).toBeUndefined();
    // A heading that says it, on a page that asks for something, is that page's notice too.
    expect(classifyChallenge(page("Portal", '<h1>Service unavailable</h1><input name="user">'))).toBeUndefined();
    const ended =
      '<div class="alert-danger">Your session has expired.</div><p>Some features are temporarily unavailable.</p>';
    expect(classifyChallenge(page("Sign in", ended))?.kind).toBe("signed-out");
    // A reference page titled for the status code is long: its title does not count.
    const reference = `<p>${"The 503 status code means the server is not ready to handle the request. ".repeat(40)}</p>`;
    expect(classifyChallenge(page("503 Service Unavailable - HTTP | MDN", reference))).toBeUndefined();
    expect(detectChallenge(page("Docs", "<p>Our guide to a 502 bad gateway error.</p>")).markers).toEqual([]);
    // Cloudflare's 520 in both wordings, and its 524 by the title's code.
    const ray = "<p>Cloudflare Ray ID: 8a1b2c3d4e5f6a7b</p>";
    const returning = "example.com | 520: Web server is returning an unknown error";
    expect(classifyChallenge(page(returning, `<h1>Web server is returning an unknown error</h1>${ray}`))?.kind).toBe(
      "unavailable",
    );
    expect(
      classifyChallenge(page("example.com | 524: A timeout occurred", `<h1>A timeout occurred</h1>${ray}`)),
    ).toEqual({
      kind: "unavailable",
      markers: ["524: a timeout occurred", "cloudflare: ray id"],
    });
  });

  it("ranks a locked account above the rate limit that caused it", () => {
    expect(classifyChallenge(fixture("challenges/es-locked.html"))).toEqual({
      kind: "locked",
      markers: ["demasiados intentos", "cuenta ha sido bloqueada"],
    });
  });

  it("matches with or without accents, and leaves a sign-in page that only warns alone", () => {
    const page = (body: string) => `<html><head><title>Portal</title></head><body>${body}</body></html>`;
    expect(classifyChallenge(page("<p>SESION EXPIRADA</p>"))?.kind).toBe("signed-out");
    expect(classifyChallenge(page("<p>Sesión expirada</p>"))?.kind).toBe("signed-out");
    expect(classifyChallenge(fixture("challenges/es-login-clean.html"))).toBeUndefined();
    const article = `<p>${"Un artículo sobre seguridad en la web. ".repeat(60)} A veces un sitio dice acceso denegado.</p>`;
    expect(classifyChallenge(page(article))).toBeUndefined();
  });

  describe("a normal sign-in page stays a normal page", () => {
    // A short sign-in form, then one more element: what a site adds next to its form.
    const login = (extra: string) =>
      `<html lang="es"><head><title>Iniciar sesión</title></head><body><form><label>Usuario <input name="u"></label>` +
      `<label>Contraseña <input type="password" name="p"></label><button>Entrar</button></form>${extra}</body></html>`;
    it.each([
      ['<a href="/unlock">¿Usuario bloqueado? Desbloquéalo aquí</a>'],
      ['<a href="/unlock">¿Tu cuenta está bloqueada? Recupérala</a>'],
      ['<a href="/unlock">Account locked? Unlock it here</a>'],
      ['<a href="/unlock">Conta bloqueada? Clique aqui</a>'],
      ["<p>¿Tu cuenta está bloqueada? Escribe a soporte.</p>"],
      ['<div style="display:none">Su cuenta ha sido bloqueada. Comuníquese con su administrador.</div>'],
      ['<div class="msg" style="visibility: hidden">Your account has been locked.</div>'],
      ['<div aria-hidden="true"><span>Sua conta foi bloqueada.</span></div>'],
      ["<div hidden><p>Su sesión ha expirado.</p></div>"],
      ["<p>Si realizas demasiados intentos fallidos tendrás que esperar unos minutos.</p>"],
      ["<footer>Sitio protegido por Radware</footer>"],
    ])("%s", (extra) => {
      expect(classifyChallenge(login(extra))).toBeUndefined();
    });

    it("is locked when the message is an alert next to the form, or the form is gone", () => {
      expect(classifyChallenge(login('<div role="alert">Su cuenta ha sido bloqueada.</div>'))?.kind).toBe("locked");
      expect(classifyChallenge(login('<p class="error-message">Your account has been locked.</p>'))?.kind).toBe(
        "locked",
      );
      expect(classifyChallenge(fixture("challenges/pt-locked.html"))?.kind).toBe("locked");
      expect(classifyChallenge(login('<div role="alert">Demasiados intentos. Espere 5 minutos.</div>'))?.kind).toBe(
        "block",
      );
    });

    it.each([
      ['<div class="text-danger">Su cuenta ha sido bloqueada.</div>', "locked"],
      ['<div class="validation-summary-errors"><ul><li>Su cuenta ha sido bloqueada.</li></ul></div>', "locked"],
      ['<span id="lblError" style="color:Red">Su cuenta ha sido bloqueada.</span>', "locked"],
      ['<div class="errorMessage">Your account has been locked.</div>', "locked"],
      ['<p class="text-danger">Demasiados intentos. Espere 5 minutos.</p>', "block"],
      ['<div aria-live="polite">Your account has been locked.</div>', "locked"],
      // What main found next to a sign-in form, in any element.
      ['<p class="text-danger">Access denied</p>', "block"],
      ['<span id="msg">Access denied for this address.</span>', "block"],
    ])("finds the message a sign-in page shows in an error container: %s", (extra, kind) => {
      expect(classifyChallenge(login(extra))?.kind).toBe(kind);
    });

    it("still finds a session that ended next to the sign-in form", () => {
      expect(classifyChallenge(fixture("challenges/es-signed-out.html"))?.kind).toBe("signed-out");
    });
  });

  it("reads a lock followed by a question in the same sentence as a lock", () => {
    const page = (body: string) => `<html><head><title>Portal</title></head><body>${body}</body></html>`;
    expect(classifyChallenge(page("<p>Tu cuenta ha sido bloqueada ¿Necesitas ayuda?</p>"))?.kind).toBe("locked");
    expect(classifyChallenge(page("<p>Your account has been locked, need help?</p>"))?.kind).toBe("locked");
    expect(classifyChallenge(page("<p>Tu cuenta ha sido bloqueada ¡Llámanos!</p>"))?.kind).toBe("locked");
    // Still a question: the hint every visitor sees.
    expect(classifyChallenge(page("<p>Is your account locked? Write to support.</p>"))).toBeUndefined();
    expect(classifyChallenge(page("<p>¿Tu cuenta está bloqueada? Escribe a soporte.</p>"))).toBeUndefined();
  });

  describe("a page that asks for a one-time code", () => {
    it.each([
      [
        "en-code-app.html",
        ["enter the 6-digit code", "authenticator app", "2-step verification", "channel: authenticator app"],
      ],
      ["es-code-email.html", ["codigo de verificacion", "hemos enviado un codigo", "channel: email"]],
      ["es-code-app.html", ["codigo de verificacion", "channel: authenticator app"]],
      ["pt-code-sms.html", ["codigo de verificacao", "autenticacao em duas etapas", "channel: sms"]],
      // A code was sent, and the page has the field for it: a code, before "is it you".
      ["es-verify.html", ["te enviamos un codigo"]],
    ])("%s asks for a code", (file, markers) => {
      const found = classifyChallenge(fixture(`challenges/${file}`));
      expect(found?.kind).toBe("code");
      for (const m of markers) expect(found?.markers).toContain(m);
    });

    it.each([
      ["<p>Escribe el código de seguridad que te mandamos para continuar.</p>", "codigo de seguridad"],
      ["<h2>Validación de código</h2><p>Para entrar, falta un paso.</p>", "validacion de codigo"],
    ])("reads a Spanish code page by its heading or its request: %s", (body, marker) => {
      const found = classifyChallenge(
        `<html><head><title>Mi cuenta</title></head><body>${body}<input name="code" inputmode="numeric"></body></html>`,
      );
      expect(found?.kind).toBe("code");
      expect(found?.markers).toContain(marker);
    });

    it("finds the field a browser fills a one-time code into, in any language", () => {
      const page = `<html><head><title>Login</title></head><body><p>Bitte eingeben.</p><input autocomplete="one-time-code"></body></html>`;
      expect(classifyChallenge(page)).toEqual({ kind: "code", markers: ["one-time code field"] });
    });

    const page = (body: string) => `<html><head><title>Portal</title></head><body>${body}</body></html>`;
    it.each([
      // A captcha's picture asks for "its" code: the solver's page, not a sign-in's.
      [
        '<p>Ingrese el código de verificación de la imagen</p><img src="captcha.jpg"><input id="verificationCode" maxlength="5">',
      ],
      ['<p>Captcha: escriba el código de seguridad que ve en la imagen</p><img src="/captcha"><input name="codigo">'],
      // A visible hCaptcha checkbox next to a code field: the captcha comes first.
      [
        '<p>Enter the verification code we sent to your phone</p><input autocomplete="one-time-code"><iframe src="https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox&id=0x1"></iframe>',
      ],
    ])("calls a captcha that asks for the code in its picture a captcha: %s", (body) => {
      expect(classifyChallenge(page(body))?.kind).toBe("captcha");
    });

    it.each([
      // An invisible reCAPTCHA: its notice, its hidden response field, its invisible frame.
      [
        '<p>Enter the verification code we sent to your phone</p><input autocomplete="one-time-code"><p>This site is protected by reCAPTCHA and the Google Privacy Policy applies.</p>',
      ],
      [
        '<p>Enter the verification code we sent to your phone</p><input autocomplete="one-time-code"><input type="hidden" name="g-recaptcha-response">',
      ],
      [
        '<p>Enter the verification code we sent to your phone</p><input autocomplete="one-time-code"><textarea id="g-recaptcha-response" style="display:none"></textarea><iframe src="https://www.google.com/recaptcha/api2/anchor?size=invisible"></iframe>',
      ],
      [
        '<p>Enter the verification code we sent to your phone</p><input autocomplete="one-time-code"><iframe src="https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox-invisible&id=0x1"></iframe><textarea name="h-captcha-response" style="display:none"></textarea>',
      ],
    ])("keeps a code page with an invisible captcha a code page: %s", (body) => {
      expect(classifyChallenge(page(body))?.kind).toBe("code");
    });

    it.each([
      // A sign-in form that says a code will follow: the password comes first.
      [
        '<form><input name="u"><input type="password" name="p"><p>Te enviaremos un código de verificación.</p><button>Entrar</button></form>',
      ],
      // A link to the code step, or to the help about it.
      ['<form><input name="u"><input type="password" name="p"></form><a href="/2fa">Usar código de seguridad</a>'],
      // A code that is not for signing in.
      ['<form><label>Código promocional <input name="promo_code"></label><button>Aplicar</button></form>'],
      // A card's security code at checkout.
      [
        '<form><h2>Pago</h2><label>Número de tarjeta <input name="cardnumber" autocomplete="cc-number"></label><label>Código de seguridad <input name="cvc" inputmode="numeric" maxlength="4"></label><button>Pagar</button></form>',
      ],
      [
        '<form><label>Security code <input id="card-csc" inputmode="numeric" maxlength="4" autocomplete="cc-csc"></label></form>',
      ],
      // A card's security code named so, next to the card's number.
      [
        '<form><input name="cardNumber"><label>Security code</label><input name="securityCode" maxlength="4"><button>Pay</button></form>',
      ],
      // A postal code, next to a phrase about codes.
      [
        '<form><p>Ingrese el código postal.</p><input name="codigo_postal" inputmode="numeric" maxlength="5"><p>Código de verificación de dirección</p></form>',
      ],
      // Help about two-step verification, with no field to type a code into.
      [
        "<h1>Two-factor authentication</h1><p>Turn on two-factor authentication to enter a verification code from your authenticator app at each sign-in.</p>",
      ],
    ])("leaves a page that only mentions codes alone: %s", (body) => {
      expect(classifyChallenge(page(body))).toBeUndefined();
    });
  });

  it("lists every phrase of every language in CHALLENGE_MARKERS, in plain form", () => {
    for (const m of ["captcha", "no soy un robot", "nao sou um robo", "acceso denegado", "too many requests"])
      expect(CHALLENGE_MARKERS).toContain(m);
    for (const m of CHALLENGE_MARKERS)
      expect(m).toBe(
        m
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase(),
      );
  });
});

describe("html helpers", () => {
  it("decodes entities and collapses whitespace", () => {
    expect(decodeEntities("a &amp; b &#39;c&#x27; &lt;d&gt;")).toBe("a & b 'c' <d>");
    expect(textOf("<p> one\n <b>two</b></p><!-- hidden -->")).toBe("one two");
  });

  it("keeps a name that is not in the entity table as written, an object's own names included", () => {
    expect(decodeEntities("a &constructor; b &__proto__; c &tostring; d &amp; e &AMP;")).toBe(
      "a &constructor; b &__proto__; c &tostring; d & e &",
    );
    expect(detectChallenge("<title>Shop &constructor;</title><p>Welcome</p>").title).toBe("Shop &constructor;");
  });

  it("keeps a numeric reference past the last code point as written", () => {
    expect(decodeEntities("a &#x10FFFF; b &#x110000; c &#1114111; d &#1114112; e &#99999999999999999999;")).toBe(
      "a \u{10FFFF} b &#x110000; c \u{10FFFF} d &#1114112; e &#99999999999999999999;",
    );
    expect(detectChallenge("<title>Shop &#x110000;</title><p>Welcome</p>").title).toBe("Shop &#x110000;");
  });
});

describe("formatBenchTable", () => {
  it("prints one row per result and per skipped engine", () => {
    const table = formatBenchTable({
      version: 1,
      startedAt: "",
      finishedAt: "",
      engines: [
        { engine: "chrome-headless", status: "ran" },
        { engine: "firefox", status: "skipped", reason: "camoufox-js is not installed" },
      ],
      results: [
        { engine: "chrome-headless", target: "rebrowser", url: "u", ok: false, summary: "17 pass, 1 fail (headless)" },
        {
          engine: "chrome-headless",
          target: "url",
          url: "https://example.com/",
          ok: true,
          summary: '200 "Example" no challenge markers',
        },
      ],
    });
    const lines = table.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^ENGINE\s+TARGET\s+RESULT\s+DETAILS$/);
    expect(lines[1]).toMatch(/chrome-headless\s+rebrowser\s+FAIL\s+17 pass, 1 fail \(headless\)/);
    expect(lines[2]).toMatch(/https:\/\/example\.com\/\s+PASS/);
    expect(lines[3]).toMatch(/firefox\s+-\s+SKIPPED\s+camoufox-js is not installed/);
  });
});

describe("attributes read by name", () => {
  const outage = (f: string) =>
    `<html><head><title>Shop</title></head><body><h1>Down for maintenance</h1><p>Back soon.</p>${f}</body></html>`;

  it("reads a word inside another attribute's value as that value", () => {
    expect(classifyChallenge(fixture("challenges/en-unavailable-search-title.html"))).toBeUndefined();
    expect(classifyChallenge(outage('<input data-type="file" name="q">'))).toBeUndefined();
    expect(classifyChallenge(fixture("challenges/en-unavailable-contenteditable-title.html"))?.kind).toBe(
      "unavailable",
    );
    const locked = "<p>Your account has been locked.</p>";
    expect(classifyChallenge(`<html><body>${locked}<input id="type=password" name="user"></body></html>`)?.kind).toBe(
      "locked",
    );
    expect(
      classifyChallenge(`<html><body><p title="kept hidden for now">Your account has been locked.</p></body></html>`)
        ?.kind,
    ).toBe("locked");
  });

  it("reads an element with a hiding class as hidden, by exact class name", () => {
    // A sign-in page ships its error hidden by a class and shows it only after a failed attempt.
    expect(classifyChallenge(fixture("challenges/en-signin-error-hidden.html"))).toBeUndefined();
    expect(classifyChallenge(fixture("challenges/en-signin-error-shown.html"))?.kind).toBe("locked");
    const signin = (cls: string) =>
      `<html><body><div class="${cls}" role="alert">Your account has been locked.</div><input type="password" name="p"></body></html>`;
    expect(classifyChallenge(signin("alert d-none"))).toBeUndefined();
    expect(classifyChallenge(signin("alert hidden-xs"))?.kind).toBe("locked");
    expect(classifyChallenge(signin("alert unhidden"))?.kind).toBe("locked");
    // Shown again from some screen width on: a desktop window shows it.
    for (const cls of ["alert hidden lg:block", "alert alert-danger d-none d-md-block", "alert invisible md:visible"])
      expect(classifyChallenge(signin(cls))?.kind).toBe("locked");
    const outage =
      '<html><body><h1>Down for maintenance</h1><div class="hidden md:flex"><input name="q"></div></body></html>';
    expect(classifyChallenge(outage)).toBeUndefined();
  });

  it("reads a class list as a 1200-pixel window does: important first, then the widest breakpoint that applies", () => {
    const signin = (cls: string) =>
      `<html><body><div class="${cls}" role="alert">Your account has been locked.</div><input type="password" name="p"></body></html>`;
    // Hidden at a desktop width: shown only on narrower screens or past 1200, hidden again at a wider
    // breakpoint, hidden by an important class, or display and visibility set apart.
    for (const cls of [
      "alert hidden visible-md",
      "alert visible-xs",
      "alert visible-print-block",
      "alert hidden md:block lg:hidden",
      "alert d-none d-md-block d-lg-none",
      "alert invisible md:block",
      "alert hidden md:visible",
      "alert block md:hidden",
      "alert d-md-none",
      "alert hidden-md hidden-lg",
      "alert hidden 2xl:block",
      "alert hidden xl:block",
      "alert hidden !md:block",
      "alert d-none d-xxl-block",
      "alert !hidden md:block",
      "alert hidden block",
      // A tie at one breakpoint goes to the hiding class.
      "alert md:block md:hidden",
      "alert d-md-block d-md-none",
      "alert visible-lg hidden-lg",
      "alert md:hidden md:block",
      "alert d-md-none d-md-block",
      "alert visible-lg visible-print",
      "alert is-hidden md:block",
      "alert hidden min-[80rem]:block",
    ])
      expect(classifyChallenge(signin(cls)), cls).toBeUndefined();
    // Shown at a desktop width, in every spelling of a breakpoint and of the important mark.
    for (const cls of [
      "alert hidden visible-lg",
      "alert hidden min-[900px]:flex",
      "alert hidden min-md:block",
      "alert hidden md:!block",
      "alert hidden md:block!",
      "alert hidden @md:block",
      "alert hidden min-[48rem]:block",
      "alert hidden md:!block lg:hidden",
      "alert hidden max-2xl:block",
      "alert d-block d-xxl-none",
      "alert hidden !block",
      "alert invisible !visible",
      "alert hidden min-[1200px]:block",
      "alert max-[1200px]:hidden",
      "alert max-md:hidden",
      "alert hidden lg:block",
      "alert dark:hidden",
    ])
      expect(classifyChallenge(signin(cls))?.kind, cls).toBe("locked");
    const outage =
      '<html><body><h1>Down for maintenance</h1><div class="hidden min-[900px]:flex"><input name="q"></div></body></html>';
    expect(classifyChallenge(outage)).toBeUndefined();
  });

  it("reads a class list at the width it is given", () => {
    const signin = (cls: string) =>
      `<html><body><div class="${cls}" role="alert">Your account has been locked.</div><input type="password" name="p"></body></html>`;
    // Past 1200, xl (1280) applies, and a max- variant below the width does not.
    expect(classifyChallenge(signin("alert hidden xl:block"), { width: 1280 })?.kind).toBe("locked");
    expect(classifyChallenge(signin("alert hidden xl:block"), { width: 1279 })).toBeUndefined();
    expect(classifyChallenge(signin("alert max-[1280px]:hidden"), { width: 1280 })?.kind).toBe("locked");
    expect(classifyChallenge(signin("alert d-none d-xxl-block"), { width: 1920 })?.kind).toBe("locked");
    // Narrower, a breakpoint that applies at 1200 does not, and visible-print still hides.
    expect(classifyChallenge(signin("alert hidden lg:block"), { width: 1023 })).toBeUndefined();
    // visible-print wins at the width it is read at, over an important class from a narrower one.
    expect(classifyChallenge(signin("alert visible-print d-xxl-block"), { width: 1600 })).toBeUndefined();
    // Bootstrap 3's sizes are ranges: xs below 768, sm to 991, md to 1199, lg from 1200.
    const b3 = (cls: string, width: number) => classifyChallenge(signin(`alert ${cls}`), { width })?.kind;
    for (const [cls, width] of [
      ["visible-lg", 1024],
      ["visible-md", 1200],
      ["visible-md-block", 991],
      ["visible-sm", 1000],
      ["visible-xs", 768],
      ["hidden-md", 1000],
      ["hidden-sm", 800],
      ["hidden-xs", 400],
      ["visible-md hidden-md", 1000],
    ] as const)
      expect(b3(cls, width), `${cls} at ${width}`).toBeUndefined();
    for (const [cls, width] of [
      ["visible-lg", 1200],
      ["visible-md", 1000],
      ["visible-md-block", 992],
      ["visible-sm", 800],
      ["visible-xs", 400],
      ["hidden-md", 1200],
      ["hidden-sm", 1000],
      ["hidden-xs", 768],
      ["hidden-print", 400],
      ["visible-sm visible-md", 1000],
      ["visible-xs visible-sm", 400],
      ["visible-xs-block visible-md", 767],
    ] as const)
      expect(b3(cls, width), `${cls} at ${width}`).toBe("locked");
    // No width is the desktop one.
    expect(classifyChallenge(signin("alert hidden xl:block"))).toBeUndefined();
    for (const width of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => classifyChallenge(signin("alert"), { width }), String(width)).toThrow(RangeError);
  });

  it("reads the class after a quoted attribute containing class-like text", () => {
    const page = `<nav data-note="x class=" class="hidden md:block">${"x".repeat(1600)}</nav><p>Complete the captcha</p>`;
    expect(classifyChallenge(page, { width: 375 })).toBeUndefined();
  });

  it("counts text shown only between two custom breakpoints", () => {
    const page = `<nav class="hidden min-[701px]:block min-[720px]:hidden">${"x".repeat(1600)}</nav><p>Complete the captcha</p>`;
    expect(classifyChallenge(page, { width: 375 })).toBeUndefined();
  });

  it("keeps the title block when the longer layout rules out a locked account in the body", () => {
    const page = `<title>The requested URL was rejected</title><body>Account locked<nav class="hidden md:block">${"x".repeat(1600)}</nav></body>`;
    expect(classifyChallenge(page, { width: 375 })?.kind).toBe("block");
  });

  it("reads the custom breakpoint edges up to the width budget, and only the common widths past it", () => {
    const range = `<nav class="hidden min-[701px]:block min-[720px]:hidden">${"x".repeat(1600)}</nav><p>Complete the captcha</p>`;
    const extra = (n: number) =>
      Array.from({ length: n }, (_, i) => `<div class="max-[${801 + 2 * i}px]:hidden"></div>`).join("");
    // 12 common widths, 4 from the range and 2 from each extra edge: 32 is still read, 34 is not.
    expect(classifyChallenge(range + extra(8), { width: 375 })).toBeUndefined();
    expect(classifyChallenge(range + extra(9), { width: 375 })?.kind).toBe("captcha");
    // Past the budget the common widths are still read, as before the edges were added.
    const common = `<p>Complete the captcha</p><nav class="hidden md:block">${"x".repeat(1600)}</nav>${extra(24)}`;
    expect(classifyChallenge(common, { width: 375 })).toBeUndefined();
  });

  it("counts text shown only below a custom max breakpoint", () => {
    const page = `<nav class="hidden min-[401px]:block max-[420px]:hidden">${"x".repeat(1600)}</nav><p>Complete the captcha</p>`;
    expect(classifyChallenge(page, { width: 375 })).toBeUndefined();
  });

  it("does not spend the class budget on variants that never depend on the width", () => {
    const extra = Array.from(
      { length: 600 },
      (_, i) => `<a class="item-${i} hover:underline focus:ring dark:text-white"></a>`,
    ).join("");
    const page = `<p>Complete the captcha</p><nav class="hidden md:block">${"x".repeat(1600)}</nav>${extra}`;
    expect(classifyChallenge(page, { width: 375 })).toBeUndefined();
  });

  it("reads the class of a tag a comment splits, as the text read joins it", () => {
    const page = `<p>Complete the captcha</p><div<!--x--> class="hidden md:block">${"x".repeat(1600)}</div>`;
    expect(classifyChallenge(page, { width: 375 })).toBeUndefined();
  });

  it("does not hide tags from the class read behind a comment opener inside a script", () => {
    const page = `<script>var s = "<!--";</script><p>Complete the captcha</p><nav class="hidden md:block">${"x".repeat(1600)}</nav><!-- end -->`;
    expect(classifyChallenge(page, { width: 375 })).toBeUndefined();
  });

  it("counts class lists that hide the same elements once toward the class budget", () => {
    const extra = Array.from({ length: 600 }, (_, i) => `<div class="px-${i} md:flex"></div>`).join("");
    const page = `<p>Complete the captcha</p><nav class="hidden md:block">${"x".repeat(1600)}</nav>${extra}`;
    expect(classifyChallenge(page, { width: 375 })).toBeUndefined();
  });

  it("reads every width at exactly the class budget", () => {
    const extra = Array.from({ length: 511 }, (_, i) => `<div class="min-[${2000 + i}px]:hidden"></div>`).join("");
    const page = `<p>Complete the captcha</p><nav class="hidden md:block">${"x".repeat(1600)}</nav>${extra}`;
    expect(classifyChallenge(page, { width: 375 })).toBeUndefined();
  });

  it("uses only the read width past the class budget", () => {
    const extra = Array.from({ length: 512 }, (_, i) => `<div class="min-[${2000 + i}px]:hidden"></div>`).join("");
    const page = `<p>Complete the captcha</p><nav class="hidden md:block">${"x".repeat(1600)}</nav>${extra}`;
    expect(classifyChallenge(page, { width: 375 })?.kind).toBe("captcha");
    expect(classifyChallenge(page, { width: 1024 })).toBeUndefined();
  });

  it("counts a page's length at the width that shows the most: contents hidden on a wide window keep an article long", () => {
    const toc = Array.from({ length: 60 }, (_, i) => `<li>Section ${i + 1}: configuring the client</li>`).join("");
    const docs = (cls: string) =>
      `<html><head><title>Guide</title></head><body><nav class="${cls}"><ul>${toc}</ul></nav>` +
      "<main><h1>Guide</h1><p>Some sites show a captcha after many requests. Slow down and retry.</p></main></body></html>";
    // The contents are shown below 1280 (xl) only: at 1280 the visible text is short, the page is not.
    for (const width of [1200, 1280, 1920])
      expect(classifyChallenge(docs("xl:hidden"), { width }), String(width)).toBeUndefined();
    expect(classifyChallenge(docs("hidden md:block"), { width: 375 })).toBeUndefined();
    // A real short challenge page still counts, with a menu its classes hide on a wide window.
    const challenge = (width: number) =>
      classifyChallenge(
        `<html><head><title>Checking</title></head><body><nav class="xl:hidden"><a href="/">Home</a> Menu</nav>` +
          "<main><h1>One more step</h1><p>Complete the captcha to continue.</p></main></body></html>",
        { width },
      )?.kind;
    expect(challenge(1280)).toBe("captcha");
    expect(challenge(1200)).toBe("captcha");
    // A block page that repeats its help list for phones and desktops is as long as one copy.
    const help = Array.from(
      { length: 16 },
      (_, k) =>
        `<li><button>Topic ${k + 1}</button><p>Answers about orders, returns and delivery for region ${k + 1}.</p></li>`,
    ).join("");
    const block =
      `<html><head><title>Store</title></head><body><header><div class="md:hidden"><button>Menu</button><ul>${help}</ul></div>` +
      `<div class="hidden md:block"><ul>${help}</ul></div></header>` +
      "<main><h1>Access denied</h1><p>Please verify you are human to continue.</p></main></body></html>";
    for (const width of [375, 1280]) expect(classifyChallenge(block, { width }), String(width)).toBeDefined();
    // Text nested so that it shows at no width does not make a page long.
    const nested = `<html><body><div class="hidden md:block"><p class="md:hidden">${"x".repeat(1600)}</p></div><h1>Please verify you are human</h1></body></html>`;
    expect(classifyChallenge(nested, { width: 1280 })).toBeDefined();
    // Text hidden at every width (a hidden block, a d-none with no breakpoint) still does not count.
    const hiddenBlock = (cls: string) =>
      classifyChallenge(
        `<html><body><div class="${cls}">${toc}</div><h1>Complete the captcha to continue.</h1></body></html>`,
        { width: 1280 },
      )?.kind;
    expect(hiddenBlock("hidden")).toBe("captcha");
    expect(hiddenBlock("d-none")).toBe("captcha");
  });

  it("reads a variant named after an object's member as no breakpoint", () => {
    const signin = (cls: string) =>
      `<html><body><div class="${cls}" role="alert">Your account has been locked.</div><input type="password" name="p"></body></html>`;
    // No rule exists for these classes, so the browser shows the element.
    for (const cls of [
      "constructor:hidden",
      "toString:hidden",
      "__proto__:hidden",
      "hasOwnProperty:hidden",
      "valueOf:hidden",
      "@constructor:hidden",
      "min-constructor:hidden",
    ])
      expect(classifyChallenge(signin(`alert ${cls}`))?.kind, cls).toBe("locked");
  });

  it("reads a tag name with an underscore", () => {
    const outage = (field: string) => `<html><body><h1>Down for maintenance</h1>${field}</body></html>`;
    expect(classifyChallenge(outage("<my_el contenteditable></my_el>"))).toBeUndefined();
    expect(classifyChallenge(outage("<p>no field here</p>"))?.kind).toBe("unavailable");
    // An element with an underscore in its name hides what is inside it.
    const signin = (inner: string) =>
      `<html><body><div role="alert">${inner}</div><input type="password" name="p"></body></html>`;
    expect(classifyChallenge(signin('<my_el class="d-none">Your account has been locked.</my_el>'))).toBeUndefined();
    expect(classifyChallenge(signin("<my_el>Your account has been locked.</my_el>"))?.kind).toBe("locked");
    expect(classifyChallenge(outage('<my_el class="d-none"><input name="q"></my_el>'))?.kind).toBe("unavailable");
  });

  it("finds a one-time code field only by its autocomplete token", () => {
    expect(classifyChallenge(fixture("challenges/en-code-autocomplete-split.html"))).toBeUndefined();
    const code = (input: string) => `<html><body><p>Enter the code we sent you.</p>${input}</body></html>`;
    expect(classifyChallenge(code('<input autocomplete="section-a one-time-code" name="x">'))?.kind).toBe("code");
  });

  it("reads a type, an editable flag and a style as the browser does", () => {
    // A trailing space makes an unknown type, a text field; the first of a name wins.
    expect(classifyChallenge(outage('<input type="checkbox " name="q">'))).toBeUndefined();
    expect(classifyChallenge(outage("<input type=checkbox <input type=text>"))?.kind).toBe("unavailable");
    expect(classifyChallenge(outage('<div contenteditable="false" contenteditable>x</div>'))?.kind).toBe("unavailable");
    // A search box hidden by an unquoted style is no field a person sees.
    expect(classifyChallenge(fixture("challenges/en-unavailable-hidden-search.html"))?.kind).toBe("unavailable");
    const alert = "<input type=password name=p><div class=alert-danger>Your account has been locked.</div>";
    expect(classifyChallenge(`<html><body>${alert}</body></html>`)?.kind).toBe("locked");
  });
});

describe("pages of many unclosed tags", () => {
  // Each pattern used to read every opening to the end of the page: 400 KB of "<a" took minutes.
  // The bound leaves room for a slow runner; the pass itself takes milliseconds.
  it.each(["<a", "<script ", "<input ", '<div x="', "<div id=", "<!--", "<title>"])(
    "reads 400 KB of %j in one pass",
    (unit) => {
      const html = unit.repeat(Math.ceil(400_000 / unit.length));
      const start = performance.now();
      classifyChallenge(html);
      detectChallenge(html);
      textOf(html);
      expect(performance.now() - start).toBeLessThan(2_000);
    },
  );

  // Openings that one end tag closes, and text after the last tag behind many elements.
  const table = '<table id="detections-table">';
  const text = "x".repeat(200_000);
  it.each([
    ["<script  runs closed by one </script>", "", "<script ", "</script>"],
    ["<title  runs closed by one </title>", "", "<title ", "</title>"],
    ["<body  runs closed by one </body>", "", "<body ", "</body>"],
    ["table rows closed by one </tr>", table, "<tr ", "</tr></table>"],
    ["table cells closed by one </td>", `${table}<tr>`, "<td ", "</td></tr></table>"],
    ["links, then 200 KB of text", "", "<a></a>", text],
    ["headings, then 200 KB of text", "", "<h1>x</h1>", text],
    // Many attributes in one tag, each searched to the end of its value.
    ["<table  runs with no detections table", "", "<table ", ""],
    ["src= attributes in one image tag", "<input autocomplete=one-time-code><img ", "src=", ">"],
    ["autocomplete= attributes in one input tag", "<input ", "autocomplete=x ", ">"],
  ])("reads 400 KB of %s in one pass", (_name, head, unit, end) => {
    const html = head + unit.repeat(Math.ceil((400_000 - end.length) / unit.length)) + end;
    const start = performance.now();
    classifyChallenge(html);
    detectChallenge(html);
    parseRebrowser(html);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("leaves an unclosed tag at the end of a page as it was read before", () => {
    expect(textOf("<p>Shop</p> <b class=x")).toBe("Shop <b class=x");
    expect(textOf("a <!-- b")).toBe("a <!-- b");
    expect(textOf("a <script>b")).toBe("a b");
    expect(classifyChallenge("<html><body><h1>Down for maintenance</h1><a href=x")?.kind).toBe("unavailable");
    // An input's opening runs to the end of the page when nothing closes it, as before: this one
    // asks for a password, so the reference number's shape does not count.
    const ref = "<p>Reference #18.abcd.1234567890.abcdef</p>";
    expect(classifyChallenge(`${ref}<input type=password`)).toBeUndefined();
    expect(classifyChallenge(`${ref}<input type=search`)?.kind).toBe("block");
  });
});
