// Tests de scripts/sync-versions.js : épinglage des commits de tags.
// Lancés en CI : node --test scripts/

const test = require("node:test");
const assert = require("node:assert/strict");

const { pinCommits, sortedCommits, fetchTagCommits, archiveOf, pinArchive } = require("./sync-versions.js");

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

const release = (tag) => ({ tag_name: tag, target_commitish: "main", prerelease: false });

test("épingle le commit du tag pour une version encore jamais épinglée", () => {
  const out = pinCommits([release("v1.0.0")], { "v1.0.0": SHA_A }, undefined);

  assert.deepEqual(out.commits, { "1.0.0": SHA_A });
  assert.deepEqual(out.conflicts, []);
  assert.deepEqual(out.unpinnable, []);
  assert.equal(out.releases.length, 1);
});

test("conserve une empreinte existante quand le tag n'a pas bougé", () => {
  const out = pinCommits([release("v1.0.0")], { "v1.0.0": SHA_A }, { "1.0.0": SHA_A });

  assert.deepEqual(out.commits, { "1.0.0": SHA_A });
  assert.deepEqual(out.conflicts, []);
});

test("TAG DÉPLACÉ : signale le conflit et ne modifie JAMAIS l'empreinte existante", () => {
  const out = pinCommits([release("v1.0.0")], { "v1.0.0": SHA_B }, { "1.0.0": SHA_A });

  assert.deepEqual(out.conflicts, [{ version: "1.0.0", pinned: SHA_A, actual: SHA_B }]);
  assert.equal(out.commits["1.0.0"], SHA_A, "l'empreinte épinglée doit rester la première");
});

test("un conflit sur une version n'empêche pas d'épingler les autres", () => {
  const out = pinCommits(
    [release("v1.0.0"), release("v1.1.0")],
    { "v1.0.0": SHA_B, "v1.1.0": SHA_C },
    { "1.0.0": SHA_A }
  );

  assert.equal(out.conflicts.length, 1);
  assert.equal(out.commits["1.1.0"], SHA_C);
});

test("une release dont le tag est introuvable n'est jamais listée sans empreinte", () => {
  const out = pinCommits([release("v1.0.0"), release("v1.1.0")], { "v1.0.0": SHA_A }, {});

  assert.deepEqual(out.unpinnable, ["1.1.0"]);
  assert.deepEqual(out.releases.map((r) => r.tag_name), ["v1.0.0"]);
  assert.deepEqual(Object.keys(out.commits), ["1.0.0"]);
});

test("une empreinte déjà épinglée reste listable même si le tag a disparu", () => {
  // On ne perd pas une version connue parce qu'un appel API a renvoyé moins de tags ; l'installateur
  // comparera de toute façon le ZIP à l'empreinte.
  const out = pinCommits([release("v1.0.0")], {}, { "1.0.0": SHA_A });

  assert.equal(out.commits["1.0.0"], SHA_A);
  assert.deepEqual(out.unpinnable, []);
});

test("les empreintes de versions qui ne sont plus des releases sont abandonnées", () => {
  const out = pinCommits([release("v1.1.0")], { "v1.1.0": SHA_C }, { "1.0.0": SHA_A, "1.1.0": SHA_C });

  assert.deepEqual(Object.keys(out.commits), ["1.1.0"]);
});

test("sortedCommits trie par version décroissante (diffs stables)", () => {
  const out = sortedCommits({ "1.0.9": SHA_A, "1.0.10": SHA_B, "1.2.0": SHA_C });

  assert.deepEqual(Object.keys(out), ["1.2.0", "1.0.10", "1.0.9"]);
});

// --- fetchTagCommits, avec un fetch simulé --------------------------------------------------------

function withFetch(routes, fn) {
  const original = global.fetch;
  global.fetch = async (url) => {
    for (const [pattern, response] of routes) {
      if (url.includes(pattern)) {
        const { status = 200, body } = typeof response === "function" ? response(url) : response;
        return { ok: status >= 200 && status < 300, status, statusText: String(status), json: async () => body };
      }
    }
    throw new Error(`fetch inattendu : ${url}`);
  };
  return Promise.resolve(fn()).finally(() => {
    global.fetch = original;
  });
}

const repo = { owner: "o", repo: "r" };

test("fetchTagCommits : tag léger -> commit directement", () =>
  withFetch(
    [["matching-refs", { body: [{ ref: "refs/tags/v1.0.0", object: { type: "commit", sha: SHA_A } }] }]],
    async () => assert.deepEqual(await fetchTagCommits(repo), { "v1.0.0": SHA_A })
  ));

test("fetchTagCommits : tag annoté -> déréférencé jusqu'au commit", () =>
  withFetch(
    [
      ["matching-refs", { body: [{ ref: "refs/tags/v1.0.0", object: { type: "tag", sha: SHA_B } }] }],
      [`git/tags/${SHA_B}`, { body: { object: { type: "commit", sha: SHA_A } } }],
    ],
    async () => assert.deepEqual(await fetchTagCommits(repo), { "v1.0.0": SHA_A })
  ));

test("fetchTagCommits : ignore les tags qui ne sont pas vX.Y.Z", () =>
  withFetch(
    [
      [
        "matching-refs",
        {
          body: [
            { ref: "refs/tags/v1.0.0", object: { type: "commit", sha: SHA_A } },
            { ref: "refs/tags/v1.0.0-beta", object: { type: "commit", sha: SHA_B } },
            { ref: "refs/tags/vfoo", object: { type: "commit", sha: SHA_C } },
          ],
        },
      ],
    ],
    async () => assert.deepEqual(await fetchTagCommits(repo), { "v1.0.0": SHA_A })
  ));

test("fetchTagCommits : dépôt sans tags (404) -> aucun commit", () =>
  withFetch([["matching-refs", { status: 404, body: {} }]], async () => assert.deepEqual(await fetchTagCommits(repo), {})));

test("fetchTagCommits : une erreur d'API remonte (le bundle est alors ignoré, pas épinglé de travers)", () =>
  withFetch([["matching-refs", { status: 500, body: {} }]], async () =>
    assert.rejects(() => fetchTagCommits(repo), /GitHub API error \(tags\)/)
  ));

test("fetchTagCommits : ignore un objet qui n'est pas un commit valide", () =>
  withFetch(
    [["matching-refs", { body: [{ ref: "refs/tags/v1.0.0", object: { type: "commit", sha: "not-a-sha" } }] }]],
    async () => assert.deepEqual(await fetchTagCommits(repo), {})
  ));

// --- Monorepo : un dossier bundles/<slug>/ d'un dépôt, tags <slug>-vX.Y.Z -------------------------

const { parseRepo, versionsByChannel } = require("./sync-versions.js");

test("parseRepo : un dossier du monorepo donne son préfixe de tag", () => {
  assert.deepEqual(parseRepo("https://github.com/o/r/tree/main/bundles/shift-swap"), {
    owner: "o",
    repo: "r",
    prefix: "shift-swap-",
  });
  assert.deepEqual(parseRepo("https://github.com/o/r"), { owner: "o", repo: "r", prefix: "" });
});

test("monorepo : seules les versions du préfixe du bundle sont épinglées", () => {
  const out = pinCommits([release("shift-swap-v3.0.1")], { "shift-swap-v3.0.1": SHA_A }, undefined, "shift-swap-");

  assert.deepEqual(out.commits, { "3.0.1": SHA_A });
  assert.deepEqual(versionsByChannel(out.releases, "shift-swap-").release, ["3.0.1"]);
});

test("fetchTagCommits : le monorepo ne retient que les tags de son bundle", () =>
  withFetch(
    [
      [
        "matching-refs/tags/timeoff-v",
        {
          body: [
            { ref: "refs/tags/timeoff-v3.0.0", object: { type: "commit", sha: SHA_A } },
            { ref: "refs/tags/timeoff-viewer-v1.0.0", object: { type: "commit", sha: SHA_B } },
          ],
        },
      ],
    ],
    async () => assert.deepEqual(await fetchTagCommits({ ...repo, prefix: "timeoff-" }), { "timeoff-v3.0.0": SHA_A })
  ));

// --- Archive installable (version, archive, sha256) ---

const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const withZip = (tag, slug, hash, extra = {}) => ({
  ...release(tag),
  assets: [
    {
      name: `${slug}-${tag.replace(/^v/, "")}.zip`,
      digest: `sha256:${hash}`,
      browser_download_url: `https://github.com/o/r/releases/download/${tag}/${slug}-${tag.replace(/^v/, "")}.zip`,
    },
  ],
  ...extra,
});

test("archiveOf : prend le zip de la version la plus récente du canal release", () => {
  const out = archiveOf("demo", [withZip("v1.0.0", "demo", H1), withZip("v1.1.0", "demo", H2)]);

  assert.equal(out.version, "1.1.0");
  assert.equal(out.sha256, H2);
  assert.match(out.archive, /^https:\/\/.*\/v1\.1\.0\/demo-1\.1\.0\.zip$/);
});

test("archiveOf : ignore une prerelease (hors canal release)", () => {
  const out = archiveOf("demo", [withZip("v1.0.0", "demo", H1), withZip("v1.1.0", "demo", H2, { prerelease: true })]);

  assert.equal(out.version, "1.0.0");
});

test("archiveOf : null sans zip nommé {slug}-{version}.zip ou sans empreinte exploitable", () => {
  assert.equal(archiveOf("demo", [{ ...release("v1.0.0"), assets: [] }]), null);
  assert.equal(archiveOf("demo", [{ ...release("v1.0.0"), assets: [{ name: "autre.zip", digest: `sha256:${H1}`, browser_download_url: "https://x/y" }] }]), null);
  const sansDigest = withZip("v1.0.0", "demo", H1);
  sansDigest.assets[0].digest = null;
  assert.equal(archiveOf("demo", [sansDigest]), null);
  assert.equal(archiveOf("demo", []), null);
});

test("pinArchive : nouvelle version -> nouvelle empreinte, sans conflit", () => {
  const wanted = { version: "1.1.0", archive: "https://x/1.1.0.zip", sha256: H2 };
  const out = pinArchive({ version: "1.0.0", archive: "https://x/1.0.0.zip", sha256: H1 }, wanted);

  assert.deepEqual(out.entry, wanted);
  assert.equal(out.conflict, null);
});

test("pinArchive : ZIP REMPLACÉ pour la même version -> conflit, empreinte existante intacte", () => {
  const bundle = { version: "1.0.0", archive: "https://x/1.0.0.zip", sha256: H1 };
  const out = pinArchive(bundle, { version: "1.0.0", archive: "https://x/1.0.0.zip", sha256: H2 });

  assert.deepEqual(out.conflict, { version: "1.0.0", pinned: H1, actual: H2 });
  assert.equal(out.entry.sha256, H1);
});

test("pinArchive : entrée sans archive (registre d'avant) -> archive posée ; rien à publier -> inchangé", () => {
  const wanted = { version: "1.0.0", archive: "https://x/1.0.0.zip", sha256: H1 };
  assert.deepEqual(pinArchive({}, wanted).entry, wanted);

  const bundle = { version: "1.0.0", archive: "https://x/1.0.0.zip", sha256: H1 };
  assert.deepEqual(pinArchive(bundle, null).entry, bundle);
});
