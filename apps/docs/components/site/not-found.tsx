import Link from "next/link";
import { Orb } from "@/components/brand/orb";
import { HomeLayoutView } from "@/components/routes/layouts";
import { localePath } from "@/lib/layout.shared";
import s from "./not-found.module.css";

/*
 * The page for an address that holds nothing, in each language: app/(en)/not-found.tsx and
 * app/es/not-found.tsx catch a page's notFound() and, through the catch-all routes beside them,
 * every unmatched address under their language. Inside the site header and footer, a serif title
 * with its phrase in the accent and four glass cards to the places that hold the whole site: the
 * two products, the docs and the blog.
 */

type Place = { path: string; name: string; text: string; pal?: "tb-pal-s" | "tb-pal-w" | "tb-pal-p" };

const COPY: Record<string, { label: string; before: string; em: string; lead: string; places: Place[] }> = {
  en: {
    label: "404 · page not found",
    before: "Nothing lives at ",
    em: "this address.",
    lead: "The page may have moved, or the link has a typo. Everything on the site starts from one of these four places.",
    places: [
      { path: "/", name: "turno", text: "Switch accounts. Keep everything else.", pal: "tb-pal-s" },
      { path: "/browser", name: "turno-browser", text: "A browser your agents use with your accounts.", pal: "tb-pal-w" },
      { path: "/docs", name: "Docs", text: "Install, set up and look up every command of both tools." },
      { path: "/blog", name: "Blog", text: "Research, benchmarks and design notes behind the tools." },
    ],
  },
  es: {
    label: "404 · página no encontrada",
    before: "No hay nada en ",
    em: "esta dirección.",
    lead: "Puede que la página se haya movido o que el enlace tenga un error. Todo el sitio parte de uno de estos cuatro lugares.",
    places: [
      { path: "/", name: "turno", text: "Cambia de cuenta. Conserva todo lo demás.", pal: "tb-pal-s" },
      { path: "/browser", name: "turno-browser", text: "Un navegador que tus agentes usan con tus cuentas.", pal: "tb-pal-w" },
      { path: "/docs", name: "Documentación", text: "Instala, configura y consulta cada comando de las dos herramientas." },
      { path: "/blog", name: "Blog", text: "Investigación, mediciones y notas de diseño detrás de las herramientas." },
    ],
  },
};

export function NotFoundView({ lang }: { lang: string }) {
  const t = COPY[lang] ?? COPY.en!;
  return (
    <HomeLayoutView lang={lang}>
      <main className={s.page}>
        <div aria-hidden className={`tb-veil ${s.veil}`} />
        <div className={s.wrap}>
          <p className={s.label}>{t.label}</p>
          <h1 className={s.title}>
            {t.before}
            <em>{t.em}</em>
          </h1>
          <p className={s.lead}>{t.lead}</p>
          <nav className={`${s.places} tb-stg`} aria-label={t.label}>
            {t.places.map((place) => (
              <Link key={place.path} href={localePath(lang, place.path)} className={`${s.place} ${place.pal ?? ""}`}>
                {place.pal ? <Orb size={32} className={s.orb} /> : null}
                <span className={s.name}>{place.name}</span>
                <span className={s.text}>{place.text}</span>
                <span aria-hidden className={s.go}>
                  →
                </span>
              </Link>
            ))}
          </nav>
        </div>
      </main>
    </HomeLayoutView>
  );
}
