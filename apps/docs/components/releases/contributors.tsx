import { Orb } from "@/components/brand/orb";
import { REPO } from "@/lib/layout.shared";
import { type Contributor, contributorPicture, type ReleaseContributors } from "@/lib/releases";
import { releaseText } from "./text";
import { openHyphens } from "@/components/docs/head-parts";

const GITHUB = "https://github.com";

/** A person's GitHub profile. */
function profileUrl(login: string): string {
  return `${GITHUB}/${login}`;
}

/** The three identity palettes (app/brand.css). */
const PALETTES = ["tb-pal-w", "tb-pal-c", "tb-pal-p"] as const;

/** The palette of a login, from a hash of its characters, so a person keeps the same color. */
function palette(login: string): string {
  let hash = 0;
  for (const char of login) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return PALETTES[hash % PALETTES.length];
}

/**
 * A person's mark: the orb in the palette of their login around their GitHub picture, or around
 * the login's first letter when the site has no copy of the picture. The login written beside it
 * is what names the person, so the orb is decoration and the picture has no text.
 */
export function PersonOrb({ login, size, className }: { login: string; size: number; className?: string }) {
  const picture = contributorPicture(login, size);
  return (
    <Orb size={size} cursor={false} className={className ? `${palette(login)} ${className}` : palette(login)}>
      {picture ? (
        <img className="d-person-p" src={picture} alt="" width={size} height={size} loading="lazy" decoding="async" />
      ) : (
        <b className="d-person-l">{login.charAt(0).toUpperCase()}</b>
      )}
    </Orb>
  );
}

/** The marks of a version's people, overlapping: decoration next to the logins written out beside them. */
export function PeopleOrbs({ people, size = 26 }: { people: Contributor[]; size?: number }) {
  return (
    <span aria-hidden className="d-avs">
      {people.map((person) => (
        <PersonOrb key={person.login} login={person.login} size={size} className="d-av" />
      ))}
    </span>
  );
}

/** The logins of a version's people as text: "@william-monroy, @mikemikimike". */
export function logins(people: Contributor[]): string {
  return people.map((person) => `@${person.login}`).join(", ");
}

/**
 * The end of a release page: the people who made the version, each with their orb, the login
 * linked to the profile, the count of commits and a mark on a first
 * contribution; then the pull requests of the range and the way in for the next person.
 */
export function ContributorsBlock({
  data,
  name,
  version,
  lang,
}: {
  data: ReleaseContributors;
  name: string;
  version: string;
  lang: string;
}) {
  const t = releaseText(lang);
  return (
    <section className="d-who-wrap" aria-labelledby="contributors">
      <h2 id="contributors" className="d-who-title">
        {t.whoMade}
        <em>{version}</em>
      </h2>
      <div className="d-who" role="group" aria-label={t.contributorsOf(`${name} ${version}`)}>
        <ul className="d-who-people" data-single={data.people.length === 1 ? "" : undefined}>
          {data.people.map((person) => (
            <li key={person.login} className="d-who-person">
              {/* The login beside it is the link a reader and a screen reader follow. */}
              <a className="d-ring" href={profileUrl(person.login)} tabIndex={-1} aria-hidden>
                <PersonOrb login={person.login} size={104} />
              </a>
              <div className="d-who-id">
                <a className="d-who-login" href={profileUrl(person.login)} aria-label={t.onGitHub(person.login)}>
                  @{openHyphens(person.login)}
                </a>
                <div className="d-who-pills">
                  <span className="tb-pill tb-pill-a tb-pill-m">{t.commits(person.commits)}</span>
                  {person.first ? (
                    <span className="tb-pill tb-pill-ok tb-pill-m">
                      <i aria-hidden />
                      {t.first}
                    </span>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
        <div className="d-who-foot">
          {data.pullRequests > 0 ? <span className="tb-pill tb-pill-m">{t.pulls(data.pullRequests)}</span> : null}
          <span className="d-gap" />
          <a className="tb-go" href={`${REPO}/blob/main/CONTRIBUTING.md`}>
            {t.yourPull} <span aria-hidden>→</span>
          </a>
        </div>
      </div>
    </section>
  );
}
