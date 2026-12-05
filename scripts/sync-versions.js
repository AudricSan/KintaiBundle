#!/usr/bin/env node
// Resynchronise `versions` de registry.json (schema 2 : un objet {release, beta,
// alpha}) avec les GitHub Releases taguées du repository_url de chaque bundle.
// La source de vérité de ce qui est installable reste les releases du dépôt du
// bundle, jamais ce fichier — ce script ne fait que la refléter.
//
// Canal déterminé via target_commitish (la branche source de la release) et le
// flag prerelease, PAS en inspectant le tag — même règle que Kintai lui-même
// (GithubUpdateService/AppSettingsService::updateChannel(), voir docs/releasing.md
// dans le dépôt principal Kintai) :
//   - release : uniquement les releases publiées depuis `main`, non prerelease.
//   - beta    : les releases publiées depuis `main` ou `beta` (exclut `alpha`).
//   - alpha   : toutes les releases, canal le plus permissif.
//
// Épinglage des commits (champ `commits` de chaque bundle : { "1.1.4": "<sha du commit du tag>" }) :
// Kintai compare le ZIP qu'il télécharge à ce commit avant de l'installer. Le registry devient ainsi le
// point de confiance (ses changements passent par une PR relue), et non plus « ce vers quoi pointe un tag
// au moment de l'installation » — un tag déplacé vers un commit piégé serait refusé.
//
// Archive installable (champs `version`, `archive`, `sha256` de chaque bundle, lus par le gestionnaire
// kintai/bundle-manager) : `version` est la plus récente du canal release, `archive` l'URL du zip
// `{slug}-{version}.zip` joint à cette Release, `sha256` son empreinte (champ `digest` de l'API GitHub).
// Même règle que pour les commits : l'empreinte d'une version est posée une fois ; si l'asset change
// ensuite pour la même version, le script échoue au lieu de la remplacer.
// Règle essentielle : une empreinte est posée UNE fois puis n'est JAMAIS modifiée automatiquement. Si un
// tag déjà épinglé pointe désormais vers un autre commit, le script échoue bruyamment (job en erreur,
// aucune PR) au lieu de « corriger » l'empreinte, ce qui annulerait toute la protection.

const fs = require("fs");
const path = require("path");

const REGISTRY_PATH = path.join(__dirname, "..", "registry.json");
const VERSION_TAIL_RE = /(\d+)\.(\d+)\.(\d+)$/;
const CHANNELS = ["release", "beta", "alpha"];

// Deux formes d'URL : un dépôt dédié au bundle (tags vX.Y.Z) ou un dossier du monorepo Kintai
// (https://github.com/{owner}/{repo}/tree/{branche}/bundles/{slug}, tags {slug}-vX.Y.Z).
function parseRepo(repositoryUrl) {
  const mono = repositoryUrl.match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/[^/]+\/bundles\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/
  );
  if (mono) {
    return { owner: mono[1], repo: mono[2], prefix: `${mono[3]}-` };
  }
  const match = repositoryUrl.match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+?)\/?$/
  );
  if (!match) {
    throw new Error(`repository_url is not a GitHub repo URL: ${repositoryUrl}`);
  }
  return { owner: match[1], repo: match[2], prefix: "" };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Expression d'un tag de version de ce bundle : vX.Y.Z, ou {slug}-vX.Y.Z dans le monorepo. */
function tagPattern(prefix = "") {
  return new RegExp(`^${escapeRegExp(prefix)}v(\\d+)\\.(\\d+)\\.(\\d+)$`);
}

/** Version « X.Y.Z » d'un tag (préfixe de bundle et « v » retirés). */
function versionOf(tag, prefix = "") {
  return tag.slice(prefix.length + 1);
}

function compareSemverDesc(a, b) {
  const pa = a.match(VERSION_TAIL_RE);
  const pb = b.match(VERSION_TAIL_RE);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(pb[i]) - Number(pa[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

function matchesChannel(release, channel) {
  const branch = release.target_commitish || "";
  const isPrerelease = Boolean(release.prerelease);
  switch (channel) {
    case "alpha":
      return true;
    case "beta":
      return branch !== "alpha";
    default:
      return branch === "main" && !isPrerelease;
  }
}

function githubHeaders() {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "KintaiBundle-sync-versions",
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

const COMMIT_RE = /^[0-9a-f]{40}$/;

/**
 * Commit vers lequel pointe chaque tag vX.Y.Z du dépôt, sous forme { "vX.Y.Z": "<sha 40 hex>" }.
 * Un tag « léger » pointe directement sur un commit ; un tag « annoté » pointe sur un objet tag qu'il
 * faut déréférencer pour atteindre le commit.
 */
async function fetchTagCommits({ owner, repo, prefix = "" }) {
  const headers = githubHeaders();
  const refs = [];
  for (let page = 1; ; page++) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/matching-refs/tags/${prefix}v?per_page=100&page=${page}`,
      { headers }
    );
    if (res.status === 404) break;
    if (!res.ok) {
      throw new Error(`GitHub API error (tags) for ${owner}/${repo}: ${res.status} ${res.statusText}`);
    }
    const batch = await res.json();
    refs.push(...batch);
    if (batch.length < 100) break;
  }

  const commits = {};
  for (const ref of refs) {
    const tag = ref.ref.replace(/^refs\/tags\//, "");
    if (!tagPattern(prefix).test(tag)) continue;

    let object = ref.object;
    // Tag annoté : on suit la chaîne jusqu'au commit (quelques niveaux au plus en pratique).
    for (let depth = 0; object.type === "tag" && depth < 3; depth++) {
      const res = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/git/tags/${object.sha}`,
        { headers }
      );
      if (!res.ok) {
        throw new Error(`GitHub API error (annotated tag ${tag}) for ${owner}/${repo}: ${res.status} ${res.statusText}`);
      }
      object = (await res.json()).object;
    }
    if (object.type === "commit" && COMMIT_RE.test(object.sha)) {
      commits[tag] = object.sha;
    }
  }
  return commits;
}

/**
 * Croise les releases avec le commit de leur tag et les empreintes déjà épinglées.
 * @returns {{commits: Object<string,string>, conflicts: Array, unpinnable: string[], releases: Array}}
 *   - commits : version -> sha à écrire (une empreinte existante est toujours conservée) ;
 *   - conflicts : versions déjà épinglées dont le tag pointe maintenant ailleurs ;
 *   - unpinnable : versions dont le tag est introuvable (jamais listées sans empreinte) ;
 *   - releases : les releases qui restent listables.
 */
function pinCommits(releases, tagCommits, existing, prefix = "") {
  const pinned = existing && typeof existing === "object" ? existing : {};
  const commits = {};
  const conflicts = [];
  const unpinnable = [];
  const listable = [];

  for (const release of releases) {
    const version = versionOf(release.tag_name, prefix);
    const actual = tagCommits[release.tag_name];
    const previous = pinned[version];

    if (previous && actual && previous !== actual) {
      conflicts.push({ version, pinned: previous, actual });
      commits[version] = previous; // on ne touche jamais à une empreinte existante
      listable.push(release);
    } else if (previous || actual) {
      commits[version] = previous || actual;
      listable.push(release);
    } else {
      unpinnable.push(version);
    }
  }
  return { commits, conflicts, unpinnable, releases: listable };
}

const SHA256_DIGEST_RE = /^sha256:([0-9a-f]{64})$/;

/**
 * Archive à publier pour un bundle : la version la plus récente du canal release et son zip joint.
 * @returns {{version: string, archive: string, sha256: string}|null} null si rien n'est publiable
 *   (aucune release du canal, zip absent, empreinte indisponible) : l'entrée existante est alors gardée.
 */
function archiveOf(slug, releases, prefix = "") {
  const [latest] = versionsByChannel(releases, prefix).release;
  if (!latest) return null;
  const release = releases.find((r) => versionOf(r.tag_name, prefix) === latest);
  const asset = (release.assets || []).find((a) => a.name === `${slug}-${latest}.zip`);
  const digest = asset && SHA256_DIGEST_RE.exec(String(asset.digest || "").toLowerCase());
  if (!asset || !digest || !String(asset.browser_download_url || "").startsWith("https://")) return null;
  return { version: latest, archive: asset.browser_download_url, sha256: digest[1] };
}

/**
 * Applique `archiveOf` à une entrée du registre sans jamais remplacer l'empreinte d'une version déjà publiée.
 * @returns {{entry: {version?: string, archive?: string, sha256?: string}, conflict: object|null}}
 */
function pinArchive(bundle, wanted) {
  const current = { version: bundle.version, archive: bundle.archive, sha256: bundle.sha256 };
  if (!wanted) return { entry: current, conflict: null };
  if (bundle.version === wanted.version && bundle.sha256 && bundle.sha256 !== wanted.sha256) {
    return {
      entry: current,
      conflict: { version: wanted.version, pinned: bundle.sha256, actual: wanted.sha256 },
    };
  }
  return { entry: wanted, conflict: null };
}

async function fetchReleases({ owner, repo, prefix = "" }) {
  const headers = githubHeaders();

  const releases = [];
  let page = 1;
  for (;;) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/releases?per_page=100&page=${page}`,
      { headers }
    );
    if (res.status === 404) {
      // Le dépôt n'a pas encore de releases, ou n'existe pas (ex : bundle proposé mais pas encore publié).
      break;
    }
    if (!res.ok) {
      throw new Error(
        `GitHub API error for ${owner}/${repo}: ${res.status} ${res.statusText}`
      );
    }
    const page_releases = await res.json();
    if (page_releases.length === 0) break;

    for (const release of page_releases) {
      if (release.draft) continue;
      if (tagPattern(prefix).test(release.tag_name)) {
        releases.push(release);
      }
    }

    if (page_releases.length < 100) break;
    page++;
  }

  return releases;
}

/** @returns {{release: string[], beta: string[], alpha: string[]}} */
function versionsByChannel(releases, prefix = "") {
  const result = {};
  for (const channel of CHANNELS) {
    const tags = releases
      .filter((r) => matchesChannel(r, channel))
      .map((r) => r.tag_name);
    tags.sort(compareSemverDesc);
    result[channel] = tags.map((t) => versionOf(t, prefix));
  }
  return result;
}

/** Empreintes triées par version décroissante, pour des diffs stables. */
function sortedCommits(commits) {
  const out = {};
  for (const version of Object.keys(commits).sort((a, b) => compareSemverDesc(a, b))) {
    out[version] = commits[version];
  }
  return out;
}

async function main() {
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
  let changed = false;
  const conflicts = [];
  const archiveConflicts = [];

  for (const bundle of registry.bundles) {
    const repoInfo = parseRepo(bundle.repository_url);
    let releases;
    try {
      releases = await fetchReleases(repoInfo);
    } catch (err) {
      console.error(`Skipping ${bundle.slug}: ${err.message}`);
      continue;
    }

    if (releases.length === 0) {
      console.warn(
        `Warning: ${bundle.slug} (${bundle.repository_url}) has no tagged ${repoInfo.prefix}vX.Y.Z releases; keeping existing versions.`
      );
      continue;
    }

    let tagCommits;
    try {
      tagCommits = await fetchTagCommits(repoInfo);
    } catch (err) {
      console.error(`Skipping ${bundle.slug}: ${err.message}`);
      continue;
    }

    const pinned = pinCommits(releases, tagCommits, bundle.commits, repoInfo.prefix);
    for (const version of pinned.unpinnable) {
      console.warn(
        `Warning: ${bundle.slug} ${version} has a release but its tag cannot be resolved to a commit; not listed.`
      );
    }
    for (const c of pinned.conflicts) {
      conflicts.push({ slug: bundle.slug, ...c });
    }

    const versions = versionsByChannel(pinned.releases, repoInfo.prefix);
    const commits = sortedCommits(pinned.commits);

    const wanted = archiveOf(bundle.slug, pinned.releases, repoInfo.prefix);
    if (!wanted) {
      console.warn(
        `Warning: ${bundle.slug} n'a pas de zip ${bundle.slug}-X.Y.Z.zip avec empreinte sur sa dernière release ; archive existante conservée.`
      );
    }
    const archive = pinArchive(bundle, wanted);
    if (archive.conflict) {
      archiveConflicts.push({ slug: bundle.slug, ...archive.conflict });
    }

    const before = JSON.stringify([bundle.versions, bundle.commits, bundle.version, bundle.archive, bundle.sha256]);
    const after = JSON.stringify([versions, commits, archive.entry.version, archive.entry.archive, archive.entry.sha256]);
    if (before !== after) {
      console.log(`${bundle.slug}: ${JSON.stringify(bundle.versions)} -> ${JSON.stringify(versions)}`);
      bundle.versions = versions;
      bundle.commits = commits;
      if (archive.entry.archive) {
        bundle.version = archive.entry.version;
        bundle.archive = archive.entry.archive;
        bundle.sha256 = archive.entry.sha256;
      }
      changed = true;
    }
  }

  if (conflicts.length > 0) {
    // Un tag épinglé a bougé : possible compromission d'un dépôt de bundle (ou re-tag légitime, à
    // trancher à la main). On échoue AVANT d'écrire quoi que ce soit : pas de PR automatique.
    for (const c of conflicts) {
      console.error(
        `::error::${c.slug} ${c.version}: le tag pointe maintenant vers ${c.actual} alors que le registry épingle ${c.pinned}. ` +
          "Le tag a été déplacé : vérifier le dépôt du bundle avant toute modification de registry.json."
      );
    }
    console.error(`${conflicts.length} tag(s) épinglé(s) ont changé de commit ; registry.json n'a pas été modifié.`);
    process.exit(1);
  }

  if (archiveConflicts.length > 0) {
    // Le zip d'une version déjà publiée a changé : même gravité qu'un tag déplacé, rien n'est écrit.
    for (const c of archiveConflicts) {
      console.error(
        `::error::${c.slug} ${c.version}: le zip de la release a maintenant l'empreinte ${c.actual} alors que le registry épingle ${c.pinned}. ` +
          "L'asset a été remplacé : vérifier le dépôt du bundle avant toute modification de registry.json."
      );
    }
    console.error(`${archiveConflicts.length} archive(s) épinglée(s) ont changé ; registry.json n'a pas été modifié.`);
    process.exit(1);
  }

  if (changed) {
    registry.schema_version = 2;
    registry.updated_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    fs.writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 4) + "\n");
    console.log("registry.json updated.");
  } else {
    console.log("No version changes detected.");
  }

  // Indique au workflow si une PR est nécessaire.
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
  }
}

module.exports = { parseRepo, archiveOf, pinArchive, pinCommits, sortedCommits, versionsByChannel, matchesChannel, fetchTagCommits };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
