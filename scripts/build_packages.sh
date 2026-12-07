#!/usr/bin/env bash
# Build the oq-cal Python and TypeScript release packages from a staging checkout.
# The Release workflow runs this on staging before Promote to Public. It does not
# publish and it does not tag.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

version=$(python3 scripts/release_metadata.py check)
echo "Building oq-cal ${version}"

python3 -m pip install --upgrade pip build
python3 -m pip install -r python/requirements-dev.txt
python3 -m pip install -e python --no-deps
(
  cd python
  python3 -m pytest -q
  rm -rf dist
  python3 -m build
)
python3 - << 'PY'
import glob
import zipfile

wheels = glob.glob("python/dist/*.whl")
if len(wheels) != 1:
    raise SystemExit(f"expected one wheel, found {wheels}")
with zipfile.ZipFile(wheels[0]) as zipped:
    names = zipped.namelist()
if not any("/_schema/" in name and name.endswith(".json") for name in names):
    raise SystemExit("wheel is missing the bundled oq-cal schema")
print(f"wheel ok: {wheels[0]}")
PY

(
  cd typescript
  npm ci
  npm run generate
)
git diff --exit-code -- typescript/src/generated
(
  cd typescript
  npm run build
  npm test
  rm -rf dist-pack
  mkdir -p dist-pack
  npm pack --pack-destination dist-pack
)
tarball=$(echo typescript/dist-pack/*.tgz)
# grep -q closes the pipe at the first match. Under pipefail, tar then exits 2
# with "stdout: write error" even though the file is in the archive.
listing=$(tar -tzf "$tarball")
grep -q 'package/dist/index.js' <<< "$listing"
grep -q 'package/src/generated/schema.json' <<< "$listing"
echo "npm pack ok: ${tarball}"
