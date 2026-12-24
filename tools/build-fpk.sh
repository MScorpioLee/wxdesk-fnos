#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
base=$PWD
fnpack_bin=${FNPACK:-$(command -v fnpack || true)}
if [[ ! -x "$fnpack_bin" ]];then echo '请设置 FNPACK 为飞牛 fnpack 可执行文件的完整路径。' >&2; exit 1;fi
stage=$(mktemp -d "${TMPDIR:-/tmp}/wxdesk-build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
export COPYFILE_DISABLE=1
mkdir -p "$stage/wxdesk" "$base/dist"
cp -R fpk/. "$stage/wxdesk/"
cd "$stage/wxdesk"
cp "$base/LICENSE" app/LICENSE
cp "$base/THIRD_PARTY.md" app/THIRD_PARTY.md
cp "$base/tools/picker/THIRD-PARTY-NOTICES.txt" app/THIRD-PARTY-NOTICES.txt
find . -name .DS_Store -delete
find . -name __pycache__ -type d -prune -exec rm -rf -- {} +
for f in cmd/*; do
    case "$f" in
      *.py) python3 -B -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' "$f" ;;
      *.json) python3 -m json.tool "$f" >/dev/null ;;
      *) bash -n "$f"; test -x "$f" ;;
    esac
done
for f in app/gateway/*.mjs app/gateway/site/*.js; do node --check "$f"; done
version=$(awk -F= '/^version *=/{gsub(/[[:space:]]/,"",$2);print $2}' manifest)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
"$fnpack_bin" build --nosign
python3 - <<'PY'
import json,io,tarfile,hashlib
from pathlib import Path
for n in ['config/privilege','config/resource','app/ui/config','wizard/install']:
    json.loads(Path(n).read_text())
with tarfile.open('wxdesk.fpk','r:*') as outer:
    inner=tarfile.open(fileobj=io.BytesIO(outer.extractfile('app.tgz').read()),mode='r:*')
    for f in Path().rglob('*'):
        if not f.is_file() or f.suffix=='.fpk' or f.name=='app.tgz':continue
        app=f.parts[0]=='app'
        arc=inner if app else outer
        key=str(f.relative_to('app')) if app else str(f)
        if key=='manifest':
            def fields(text):
                return dict(tuple(map(str.strip,line.split('=',1))) for line in text.splitlines() if '=' in line)
            actual=fields(arc.extractfile(key).read().decode())
            assert actual.pop('checksum')==hashlib.md5(arc.extractfile('app.tgz').read()).hexdigest()
            assert actual==fields(f.read_text())
        else: assert arc.extractfile(key).read()==f.read_bytes(),key
        if key.startswith('cmd/') and not key.endswith(('.py','.json')):assert arc.getmember(key).mode & 0o111,key
    for arc in (outer,inner):
        assert all(m.isfile() or m.isdir() for m in arc.getmembers())
        assert not any(f.startswith('/') or '..' in f.split('/') for f in arc.getnames())
        print('Checked archive:',', '.join(f.name for f in arc if f.isfile()))
PY
name="wxdesk-$version.fpk"
cp wxdesk.fpk "$base/dist/$name"
cd "$base/dist"
shasum -a 256 "$name" > "$name.sha256"
shasum -a 256 -c "$name.sha256"
