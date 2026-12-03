#!/usr/bin/env bash
# Builds widget/pod/pod.wasm from the Harness Pro firmware's screen code (MIT, Autonomous, Inc.).
# Needs git, python3 with Pillow, and clang with the wasm32 target plus wasm-ld. No Emscripten, no libc.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UPSTREAM_REPO="${UPSTREAM_REPO:-https://github.com/autonomous-ai/autonomous-harness}"
UPSTREAM_REV="${UPSTREAM_REV:-f1c7fd02d91511da3bd97549f6ea2f6b657a77d1}"
src="${UPSTREAM_DIR:-$here/.upstream}"
out="$here/../widget/pod"
work="$here/.build"

if [[ ! -d "$src/devices/harness-pro" ]]; then
    git clone --filter=blob:none --no-checkout "$UPSTREAM_REPO" "$src"
    git -C "$src" sparse-checkout set devices/harness-pro LICENSE
    git -C "$src" checkout "$UPSTREAM_REV"
fi
up="$src/devices/harness-pro/firmware"
mkdir -p "$work" "$out"

# Work on a copy. The characters keep the device's own pace: every pose lasts at least its 66 ms beat, as drawn
# by Autonomous. Only what is drawn in code from the clock (sound waves, bars) may move on every display frame.
fw="$work/firmware"
rm -rf "$fw" && mkdir -p "$fw"
cp -r "$up/main" "$up/scripts" "$up/fonts" "$fw/"
sed -i -E 's/^(#define POD_PET_STEP_MS) +33\b/\1 16/' "$fw/main/pod/pod_pet.h"
grep -q 'POD_PET_STEP_MS 16' "$fw/main/pod/pod_pet.h" || { echo "upstream timing constants moved" >&2; exit 1; }

# The listening scene has five loudness levels, and the device always plays the top one. Here the microphone's
# loudness picks the level, so the character answers the voice. Its place on the screen stays the top level's.
python3 - "$fw/main/pod/pod_pet.c" <<'PY'
import sys
path = sys.argv[1]
src = open(path).read()
old = "    extent_t u = cached_extent(e, level);\n"
new = old + "    if (scene == POD_SCENE_LISTEN && pod_listen_level < level) level = pod_listen_level;\n"
if src.count(old) != 1:
    sys.exit("upstream pet player moved")
src = src.replace(old, new).replace('#include "pod_pet.h"', '#include "pod_pet.h"\nextern unsigned pod_listen_level;', 1)
if "extern unsigned pod_listen_level;" not in src:
    sys.exit("upstream pet player includes moved")
open(path, "w").write(src)
PY

# The fonts are baked into C tables by upstream's generator (Liberation Sans stands in for Helvetica off macOS).
python3 "$fw/scripts/gen_fonts.py" --font "${PRO_FONT:-$fw/fonts/LiberationSans-Regular.ttf}" --out "$work/pro_fonts.c"

sources=("$here/web_main.c" "$here/shim/mini.c" "$fw/main/app/pod_glue.c" "$fw/main/display/pro_canvas.c"
         "$fw/main/display/terminal.c" "$fw/main/display/scroll.c" "$work/pro_fonts.c")
while IFS= read -r f; do sources+=("$f"); done < <(find "$fw/main/pod" -name '*.c' | sort)

clang --target=wasm32 -std=c11 -O2 -ffreestanding -nostdlib -fno-builtin -fvisibility=hidden \
    -DHT_FACE_PX=720 -isystem "$here/shim" -I"$fw/main/display" -I"$fw/main" \
    -Wl,--no-entry -Wl,--strip-all -Wl,--export-memory -Wl,-z,stack-size=1048576 \
    -o "$out/pod.wasm" "${sources[@]}"

# Ship the module as a script, so the page needs no fetch (which a widget loaded from disk may not be allowed).
python3 - "$out/pod.wasm" "$out/pod.wasm.js" <<'PY'
import base64, sys
data = open(sys.argv[1], 'rb').read()
open(sys.argv[2], 'w').write('// Built by pod/build.sh from the Harness Pro screen code (MIT, Autonomous, Inc.). Do not edit.\nwindow.POD_WASM_BASE64 = "' + base64.b64encode(data).decode() + '";\n')
PY
rm "$out/pod.wasm"
cp "$src/LICENSE" "$out/LICENSE-autonomous-harness.txt"
cp "$fw"/fonts/LICENSE-*.txt "$out/"
ls -la "$out/pod.wasm.js"
