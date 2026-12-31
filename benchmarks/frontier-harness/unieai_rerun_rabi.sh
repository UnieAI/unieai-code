#!/usr/bin/env bash
# Copyright (c) 2026 UnieAI. All rights reserved.
#
# Re-run both rabi arms once the codex arm finishes, so all three arms in the
# run share one set of model facts (context window and modalities from the
# signed-in account) and the current plugin pack.
#
# The earlier records are kept under records/<arm>/pre-model-metadata/, where
# the scorer's records/<arm>/*.json glob does not see them.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?usage: unieai_rerun_rabi.sh <run dir>}"
PACK_SRC="$HERE/../../agent-runtime/src/unieai-rabi"
VENV="$HOME/.cache/unieai-frontier-harness/venv/bin/python"

echo "[$(date +%H:%M)] waiting for the running arm to finish"
while pgrep -f "[u]nieai_run.py" >/dev/null; do sleep 60; done

echo "[$(date +%H:%M)] refreshing the harness snapshot and the rabi pack"
cp "$HERE"/unieai_agents.py "$HERE"/unieai_render_rabi.mjs "$HERE"/unieai_run.py \
   "$HERE"/unieai_score.py "$HERE"/unieai_retry_transport.py "$RUN/harness-snapshot/"
rm -rf "$RUN/rabi-pack/src/unieai-rabi"
mkdir -p "$RUN/rabi-pack/src"
cp -r "$PACK_SRC" "$RUN/rabi-pack/src/unieai-rabi"
find "$RUN/rabi-pack/src/unieai-rabi" -name '*.test.mjs' -delete
(cd "$PACK_SRC" && git -C . rev-parse HEAD 2>/dev/null) > "$RUN/rabi-pack/PACK_COMMIT" || true

for arm in rabi-standard rabi-unieai; do
  mkdir -p "$RUN/records/$arm/pre-model-metadata"
  mv "$RUN/records/$arm"/*.json "$RUN/records/$arm/pre-model-metadata/" 2>/dev/null
done

echo "[$(date +%H:%M)] re-running both rabi arms"
exec "$VENV" "$RUN/harness-snapshot/unieai_run.py" \
  --arm rabi-standard,rabi-unieai --tasks all --trials 1 --concurrency 2 \
  --codex-payload unieai-0.0.26 \
  --rabi-plugin-dir "$RUN/rabi-pack/src/unieai-rabi" \
  --out "$RUN"
