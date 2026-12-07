# Releasing oq-cal

Releases are cut from the staging repository, `openquantum-oss/oq-cal-staging`.
The public repository, `openquantum-oss/oq-cal`, receives the same library version
as a git tag and a GitHub release after Promote to Public has been merged.
PyPI package `oq-cal` and npm package `@openquantum-oss/oq-cal` are published
from staging, under the openquantum-oss project.

The library version is one number shared by Python and TypeScript. The spec
header (`oq-cal` `0.1`) is a different number and does not move with a library
release. The git tag is `v` plus the library version, for example `v0.1.1`.

## Version files

Bump all of these together and add a `## x.y.z` section at the top of
`CHANGELOG.md`:

- `python/pyproject.toml` (`project.version`)
- `python/src/oq_cal/__init__.py` (`__version__`)
- `typescript/package.json` and the matching fields in `typescript/package-lock.json`
- the `**Version x.y.z.**` lines in `README.md`, `typescript/README.md`, and `docs/typescript.md`

`python scripts/release_metadata.py check` exits non-zero when those disagree,
or when the version contains `dev`. CI runs that check.

## Order

Do this from `main` on staging.

1. **Build.** Actions → Release → stage `build`. This runs the test suites and
   builds the wheel, the sdist, and the npm tarball. Do this before Promote to
   Public. Promote refuses a commit that has no successful build.
2. **Promote.** Actions → Promote to Public. Merge the pull request on
   `openquantum-oss/oq-cal`.
3. **Release.** Actions → Release → stage `release`. This checks that public
   `main` matches the package tree, publishes to PyPI and npm, tags `vX.Y.Z`
   on staging and on `openquantum-oss/oq-cal`, and opens the GitHub release
   on both repositories.

Pushing the tag also opens the GitHub release on staging and on
`openquantum-oss/oq-cal`, if the tagged commit contains
`.github/workflows/release.yml`. The release stage does the same create and
skips it when the release already exists. A tag that already points at a
commit with the same package tree is left where it is. A tag whose package
tree differs from this commit fails the run. Bump the version. Do not move the tag.

Build the same artifacts locally from a staging checkout:

```bash
bash scripts/build_packages.sh
```

That writes `python/dist/` and `typescript/dist-pack/`. It does not publish.

## Secrets

The Release workflow reads these repository secrets on `oq-cal-staging`:

| Secret | Used for |
|---|---|
| `PYPI_TOKEN` | Upload `oq-cal` to PyPI. An existing version is left as it is. |
| `NPM_TOKEN` | Publish `@openquantum-oss/oq-cal` with public access. An existing version is left as it is. |
| `PUBLIC_REPO_TOKEN` | Tag `openquantum-oss/oq-cal` and open its GitHub release. Contents read and write is enough. This is the same token Promote to Public uses. |

`PYPI_TOKEN` is the same kind of token the platform "Publish SDKs to PyPI"
workflow uses. `NPM_TOKEN` is an npm automation token that can publish into the
`@openquantum-oss` organization.
