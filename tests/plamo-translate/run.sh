#!/usr/bin/env bash
# shellcheck disable=SC2016
unset BASH_ENV
set -euo pipefail

TEST_DIR="$(cd -- "${BASH_SOURCE[0]%/*}" && pwd)"
REPO_ROOT="$(cd -- "$TEST_DIR/../.." && pwd)"
PRODUCT_SCRIPT="$REPO_ROOT/home/dot_local/bin/executable_plamo-translate"
STUB_SERVER="$TEST_DIR/stub_server.py"
FAKE_SERVER="$TEST_DIR/fake-llama-server.exe"
ORIGINAL_PATH=$PATH
OUT=""
ERR=""
LAST_RC=0
FAILED=0

run_limited() {
    python3 - "$@" <<'PY'
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

limit = float(sys.argv[1])
command = sys.argv[2:]
stdin_path = os.environ.get("TEST_STDIN_FILE")
stdin_stream = open(stdin_path, "rb") if stdin_path else subprocess.DEVNULL
started = time.monotonic()
try:
    process = subprocess.Popen(
        command,
        stdin=stdin_stream,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
except OSError as error:
    print(f"could not start {command[0]}: {error}", file=sys.stderr)
    raise SystemExit(127)
try:
    stdout, stderr = process.communicate(timeout=limit)
except subprocess.TimeoutExpired:
    os.killpg(process.pid, signal.SIGKILL)
    stdout, stderr = process.communicate()
    sys.stdout.buffer.write(stdout)
    sys.stderr.buffer.write(stderr)
    print(f"timed out after {limit:g}s: {' '.join(command)}", file=sys.stderr)
    raise SystemExit(124)
finally:
    if stdin_path:
        stdin_stream.close()
sys.stdout.buffer.write(stdout)
sys.stderr.buffer.write(stderr)
label = os.environ.get("TEST_MEASURE_LABEL")
if label:
    elapsed_ms = round((time.monotonic() - started) * 1000)
    with Path(os.environ["TEST_TIMING_FILE"]).open("a", encoding="utf-8") as output:
        output.write(f"{label} {elapsed_ms}\n")
raise SystemExit(process.returncode)
PY
}

python_limited() {
    local source=$1
    shift
    run_limited 5 python3 -c "$source" "$@"
}

pass() { printf 'PASS %s\n' "$1"; }
fail() {
    printf 'FAIL %s\n' "$1" >&2
    FAILED=$((FAILED + 1))
}

run_capture() {
    local limit=$1
    shift
    if run_limited "$limit" "$@" >"$OUT" 2>"$ERR"; then
        LAST_RC=0
    else
        LAST_RC=$?
    fi
}

assert_rc() {
    if [[ "$LAST_RC" -eq "$1" ]]; then
        pass "$2"
    else
        fail "$2 (終了コード $LAST_RC、stderr: $(<"$ERR"))"
    fi
}

assert_stdout_empty() {
    if [[ ! -s "$OUT" ]]; then pass "$1"; else fail "$1 (stdout が空ではありません)"; fi
}

assert_stdout() {
    local expected=$1 label=$2
    if run_limited 3 python3 -c 'import sys; from pathlib import Path; raise SystemExit(0 if Path(sys.argv[1]).read_bytes()==sys.argv[2].encode()+b"\n" else 1)' "$OUT" "$expected"; then
        pass "$label"
    else
        fail "$label (stdout: $(<"$OUT"))"
    fi
}

assert_stderr_contains() {
    if [[ "$(<"$ERR")" == *"$1"* ]]; then pass "$2"; else fail "$2 (stderr: $(<"$ERR"))"; fi
}

assert_json() {
    local file=$1 filter=$2 label=$3
    shift 3
    if run_limited 3 jq -e "$@" "$filter" "$file" >/dev/null 2>&1; then
        pass "$label"
    else
        fail "$label"
    fi
}

assert_file() {
    if [[ -f "$1" ]]; then pass "$2"; else fail "$2"; fi
}

assert_no_file() {
    if [[ ! -e "$1" ]]; then pass "$2"; else fail "$2"; fi
}

count_json() {
    run_limited 3 jq -r 'length' "$1"
}

new_case() {
    CASE_ROOT="$TMP_DIR/$1"
    CASE_STATE_HOME="$CASE_ROOT/state"
    CASE_CONTROL="$CASE_ROOT/control.json"
    CASE_REQUESTS="$CASE_ROOT/requests.json"
    CASE_DOWNLOADS="$CASE_ROOT/downloads.json"
    export XDG_STATE_HOME="$CASE_STATE_HOME"
    python_limited 'import json,sys; from pathlib import Path; root=Path(sys.argv[1]); root.mkdir(parents=True,exist_ok=True); (root/"control.json").write_text("{}",encoding="utf-8"); (root/"requests.json").write_text("[]",encoding="utf-8"); (root/"downloads.json").write_text("[]",encoding="utf-8")' "$CASE_ROOT"
}

new_setup_case() {
    new_case "$1"
    CASE_CONTROL="$TMP_DIR/setup-control.json"
    CASE_REQUESTS="$TMP_DIR/setup-requests.json"
    CASE_DOWNLOADS="$TMP_DIR/setup-downloads.json"
    set_control "$CASE_CONTROL" '{}'
    clear_json_log "$CASE_REQUESTS"
    clear_json_log "$CASE_DOWNLOADS"
}

set_control() {
    python_limited 'import json,sys; from pathlib import Path; Path(sys.argv[1]).write_text(json.dumps(json.loads(sys.argv[2])),encoding="utf-8")' "$1" "$2"
}

clear_json_log() {
    python_limited 'import sys; from pathlib import Path; Path(sys.argv[1]).write_text("[]",encoding="utf-8")' "$1"
}

free_port() {
    run_limited 3 python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

start_stub() {
    local port=$1 control=$2 requests=$3 downloads=$4 fixture_dir=$5
    run_limited 3 python3 -c '
import os,subprocess,sys
stub,port,control,requests,downloads,fixtures,pid_file=sys.argv[1:]
args=[sys.executable,stub,"--port",port,"--control",control,"--requests-log",requests,"--downloads-log",downloads,"--fixture-dir",fixtures]
process=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
with open(pid_file,"a",encoding="utf-8") as output: output.write(f"{process.pid}\n")
' "$STUB_SERVER" "$port" "$control" "$requests" "$downloads" "$fixture_dir" "$PID_LOG" >/dev/null
    python_limited 'import socket,sys,time; port=int(sys.argv[1]); deadline=time.monotonic()+3
while time.monotonic()<deadline:
 try:
  s=socket.create_connection(("127.0.0.1",port),timeout=.1); s.close(); break
 except OSError: time.sleep(.03)
else: raise SystemExit("stub did not listen")' "$port"
}

last_pid() {
    run_limited 3 python3 -c 'import sys; from pathlib import Path; values=Path(sys.argv[1]).read_text().splitlines(); print(values[-1])' "$1"
}

last_fake_pid() {
    last_pid "$FAKE_PID_LOG"
}

start_fake_detached() {
    local port=$1
    run_limited 3 python3 -c '
import os,subprocess,sys
fake,port=sys.argv[1:]
process=subprocess.Popen([fake,"--port",port],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
print(process.pid)
' "$FAKE_SERVER" "$port"
}

wait_listening() {
    python_limited 'import socket,sys,time; port=int(sys.argv[1]); deadline=time.monotonic()+3
while time.monotonic()<deadline:
 try:
  s=socket.create_connection(("127.0.0.1",port),timeout=.1); s.close(); break
 except OSError: time.sleep(.03)
else: raise SystemExit("server did not listen")' "$1"
}

state_file_for() {
    printf '%s/plamo-translate/server-%s' "$XDG_STATE_HOME" "$1"
}

reset_model() {
    python_limited 'import shutil,sys; from pathlib import Path; path=Path(sys.argv[1]); shutil.rmtree(path,ignore_errors=True); path.mkdir(parents=True)' "$MODEL_ROOT"
}

install_test_model() {
    python_limited 'import hashlib,json,sys; from pathlib import Path
root=Path(sys.argv[1]); rev=sys.argv[2]; names=sys.argv[3:5]; data=[b"fake gguf fixture",b"{% fake template %}"]
files={}
(root/rev).mkdir(parents=True,exist_ok=True)
for name,body in zip(names,data):
 (root/rev/name).write_bytes(body); files[name]={"size":len(body),"sha256":hashlib.sha256(body).hexdigest()}
(root/rev/".verified.json").write_text(json.dumps({"revision":rev,"files":files}),encoding="utf-8")' "$MODEL_ROOT" "$TEST_REVISION" "$GGUF_NAME" "$TEMPLATE_NAME"
}

reset_fake_logs() {
    python_limited 'import json,sys; from pathlib import Path; Path(sys.argv[1]).write_text("[]",encoding="utf-8"); Path(sys.argv[2]).write_text("[]",encoding="utf-8")' "$FAKE_ARGS_LOG" "$CASE_REQUESTS"
}

register_fake_control() {
    export FAKE_STUB_CONTROL="$CASE_CONTROL" FAKE_REQUESTS_LOG="$CASE_REQUESTS" FAKE_DOWNLOADS_LOG="$CASE_DOWNLOADS" FAKE_FIXTURE_DIR="$FIXTURE_DIR"
}

cleanup() {
    if [[ -n "${TMP_DIR:-}" ]]; then
        run_limited 10 python3 -c '
import os,signal,sys,time,shutil
from pathlib import Path
root=Path(sys.argv[1]); files=[root/"pids",root/"fake-pids"]
pids=set()
for path in files:
 try: pids.update(int(line) for line in path.read_text().splitlines() if line.isdigit())
 except OSError: pass
for pid in pids:
 try: os.kill(pid,signal.SIGTERM)
 except ProcessLookupError: pass
deadline=time.monotonic()+1
while time.monotonic()<deadline:
 alive=[]
 for pid in pids:
  try:
   stat=Path(f"/proc/{pid}/stat").read_text(); state=stat[stat.rfind(")")+2]
   if state!="Z": alive.append(pid)
  except OSError: pass
 if not alive: break
 time.sleep(.02)
for pid in pids:
 try: os.kill(pid,signal.SIGKILL)
 except ProcessLookupError: pass
shutil.rmtree(root,ignore_errors=True)' "$TMP_DIR" >/dev/null 2>&1 || true
    fi
}

TMP_DIR=$(run_limited 3 python3 -c 'import tempfile; print(tempfile.mkdtemp(prefix="plamo-translate-test-"))')
trap cleanup EXIT
export HOME="$TMP_DIR/home" XDG_STATE_HOME="$TMP_DIR/state"
OUT="$TMP_DIR/stdout"
ERR="$TMP_DIR/stderr"
PID_LOG="$TMP_DIR/pids"
FAKE_PID_LOG="$TMP_DIR/fake-pids"
FAKE_ARGS_LOG="$TMP_DIR/fake-args.json"
FAKE_SERVER_BIN_DIR="$TMP_DIR/fake-bin"
MODEL_ROOT="$TMP_DIR/models"
FIXTURE_DIR="$TMP_DIR/fixtures"
TIMING_FILE="$TMP_DIR/timings.txt"
TEST_REVISION="test-revision"
GGUF_NAME="plamo-3-translate-8b-Q4_K_M.gguf"
TEMPLATE_NAME="chat_template.jinja"
TEST_STDIN_FILE=""
export PID_LOG FAKE_PID_LOG FAKE_LLAMA_ARGS_LOG="$FAKE_ARGS_LOG" FAKE_LLAMA_PID_LOG="$FAKE_PID_LOG"
export FAKE_LLAMA_STUB="$STUB_SERVER" FAKE_FIXTURE_DIR="$FIXTURE_DIR" TEST_TIMING_FILE="$TIMING_FILE"
unset PLAMO_TRANSLATE_URL PLAMO_TRANSLATE_PORT TEST_MEASURE_LABEL

python_limited 'from pathlib import Path; import sys; root=Path(sys.argv[1]); (root/"home").mkdir(parents=True); (root/"models").mkdir(); (root/"fixtures").mkdir(); (root/"fake-bin").mkdir(); (root/"stdout").write_text(""); (root/"stderr").write_text(""); (root/"timings.txt").write_text(""); (root/"pids").write_text(""); (root/"fake-pids").write_text(""); (root/"fake-args.json").write_text("[]")' "$TMP_DIR"
python_limited 'import sys; from pathlib import Path; root=Path(sys.argv[1]); (root/"plamo-3-translate-8b-Q4_K_M.gguf").write_bytes(b"fake gguf fixture"); (root/"chat_template.jinja").write_bytes(b"{% fake template %}")' "$FIXTURE_DIR"
GGUF_SIZE=$(run_limited 3 python3 -c 'from pathlib import Path; import sys; print((Path(sys.argv[1])/sys.argv[2]).stat().st_size)' "$FIXTURE_DIR" "$GGUF_NAME")
TEMPLATE_SIZE=$(run_limited 3 python3 -c 'from pathlib import Path; import sys; print((Path(sys.argv[1])/sys.argv[2]).stat().st_size)' "$FIXTURE_DIR" "$TEMPLATE_NAME")
GGUF_SHA=$(run_limited 3 python3 -c 'import hashlib,sys; from pathlib import Path; print(hashlib.sha256((Path(sys.argv[1])/sys.argv[2]).read_bytes()).hexdigest())' "$FIXTURE_DIR" "$GGUF_NAME")
TEMPLATE_SHA=$(run_limited 3 python3 -c 'import hashlib,sys; from pathlib import Path; print(hashlib.sha256((Path(sys.argv[1])/sys.argv[2]).read_bytes()).hexdigest())' "$FIXTURE_DIR" "$TEMPLATE_NAME")
SETUP_PORT=$(free_port)
REMOTE_PORT=$(free_port)
SETUP_CONTROL="$TMP_DIR/setup-control.json"
SETUP_REQUESTS="$TMP_DIR/setup-requests.json"
SETUP_DOWNLOADS="$TMP_DIR/setup-downloads.json"
REMOTE_CONTROL="$TMP_DIR/remote-control.json"
REMOTE_REQUESTS="$TMP_DIR/remote-requests.json"
REMOTE_DOWNLOADS="$TMP_DIR/remote-downloads.json"
python_limited 'import json,sys; from pathlib import Path; root=Path(sys.argv[1]); (root/"setup-control.json").write_text("{}",encoding="utf-8"); (root/"setup-requests.json").write_text("[]",encoding="utf-8"); (root/"setup-downloads.json").write_text("[]",encoding="utf-8"); (root/"remote-control.json").write_text("{}",encoding="utf-8"); (root/"remote-requests.json").write_text("[]",encoding="utf-8"); (root/"remote-downloads.json").write_text("[]",encoding="utf-8")' "$TMP_DIR"
start_stub "$SETUP_PORT" "$SETUP_CONTROL" "$SETUP_REQUESTS" "$SETUP_DOWNLOADS" "$FIXTURE_DIR"
start_stub "$REMOTE_PORT" "$REMOTE_CONTROL" "$REMOTE_REQUESTS" "$REMOTE_DOWNLOADS" "$FIXTURE_DIR"

TEST_SCRIPT="$TMP_DIR/plamo-translate"
SHORT_SCRIPT="$TMP_DIR/plamo-translate-short"
INVERTED_SCRIPT="$TMP_DIR/plamo-translate-inverted"
    python_limited 'import re,sys; from pathlib import Path
source=Path(sys.argv[1]).read_text(encoding="utf-8"); output=Path(sys.argv[2]); short=Path(sys.argv[3]); inverted=Path(sys.argv[4]); root=sys.argv[5]; revision=sys.argv[6]; gguf=sys.argv[7]; gguf_size=sys.argv[8]; gguf_sha=sys.argv[9]; template=sys.argv[10]; template_size=sys.argv[11]; template_sha=sys.argv[12]; setup_port=sys.argv[13]
start="# BEGIN PLAMO_TRANSLATE_CONSTANTS"; end="# END PLAMO_TRANSLATE_CONSTANTS"; left=source.index(start); right=source.index(end,left)+len(end)
block=f"""# BEGIN PLAMO_TRANSLATE_CONSTANTS
MODEL_REVISION=\"{revision}\"
GGUF_NAME=\"{gguf}\"
GGUF_SIZE={gguf_size}
GGUF_SHA256=\"{gguf_sha}\"
TEMPLATE_NAME=\"{template}\"
TEMPLATE_SIZE={template_size}
TEMPLATE_SHA256=\"{template_sha}\"
MODEL_HF_BASE=\"http://127.0.0.1:{setup_port}/resolve/{revision}\"
MODEL_ROOT=\"{root}\"
MODEL_ALIAS=\"plamo-3-translate\"
DEFAULT_PORT=18089
CONTEXT_SIZE=16384
READY_TIMEOUT_SECONDS=120
HTTP_TIMEOUT_SECONDS=5
CHAT_TIMEOUT_SECONDS=600
# END PLAMO_TRANSLATE_CONSTANTS"""
content=source[:left]+block+source[right:]
output.write_text(content,encoding="utf-8"); short.write_text(content.replace("READY_TIMEOUT_SECONDS=120","READY_TIMEOUT_SECONDS=2",1),encoding="utf-8")
mutated=content.replace("elif contains_japanese \"$INPUT_TEXT\"; then","elif ! contains_japanese \"$INPUT_TEXT\"; then",1)
if mutated==content: raise SystemExit("could not create inversion control")
inverted.write_text(mutated,encoding="utf-8")' "$PRODUCT_SCRIPT" "$TEST_SCRIPT" "$SHORT_SCRIPT" "$INVERTED_SCRIPT" "$MODEL_ROOT" "$TEST_REVISION" "$GGUF_NAME" "$GGUF_SIZE" "$GGUF_SHA" "$TEMPLATE_NAME" "$TEMPLATE_SIZE" "$TEMPLATE_SHA" "$SETUP_PORT"
python_limited 'import os,sys; from pathlib import Path; link=Path(sys.argv[1])/"llama-server.exe"; link.symlink_to(Path(sys.argv[2])); os.chmod(sys.argv[2],0o755)' "$FAKE_SERVER_BIN_DIR" "$FAKE_SERVER"
export FAKE_LLAMA_STUB="$STUB_SERVER" FAKE_LLAMA_ARGS_LOG="$FAKE_ARGS_LOG" FAKE_LLAMA_PID_LOG="$FAKE_PID_LOG"

test_product_constants_and_copy_boundary() {
    if run_limited 3 python3 -c '
import re,sys
from pathlib import Path
product=Path(sys.argv[1]).read_text(); copy=Path(sys.argv[2]).read_text()
pattern=r"(?ms)^# BEGIN PLAMO_TRANSLATE_CONSTANTS\n.*?^# END PLAMO_TRANSLATE_CONSTANTS"
def strip(text): return re.sub(pattern,"CONSTANTS",text,count=1)
if strip(product)!=strip(copy): raise SystemExit("copy differs outside constants")
block=product[product.index("# BEGIN PLAMO_TRANSLATE_CONSTANTS"):product.index("# END PLAMO_TRANSLATE_CONSTANTS")]
expected={"MODEL_REVISION":"c420296e9694ccb2455f038b3f29eee5a2200217","GGUF_NAME":"plamo-3-translate-8b-Q4_K_M.gguf","GGUF_SIZE":"5280435168","GGUF_SHA256":"6b429549113ce0a61281ac72be195697241f89266f4247efec4893e4f580cf10","TEMPLATE_NAME":"chat_template.jinja","TEMPLATE_SIZE":"6339","TEMPLATE_SHA256":"c9139ab4d8be258257f56c6ce6a0b4848f812fe495a86657c1e139d6b0d5819a"}
for name,value in expected.items():
 match=re.search(rf"^{name}=\"?([^\"\n]+)\"?$",block,re.M)
 if not match or match.group(1)!=value: raise SystemExit(f"wrong constant: {name}")
if "cmd.exe /C "+chr(39)+"echo %LOCALAPPDATA%"+chr(39) not in block or "wslpath -u" not in block: raise SystemExit("model root resolution is not in constants")
fixed={"MODEL_ALIAS":"plamo-3-translate","DEFAULT_PORT":"18089","CONTEXT_SIZE":"16384","READY_TIMEOUT_SECONDS":"120","HTTP_TIMEOUT_SECONDS":"5","CHAT_TIMEOUT_SECONDS":"600"}
for name,value in fixed.items():
 match=re.search(rf"^{name}=(?:\"([^\"]+)\"|([0-9]+))$",block,re.M)
 if not match or next(group for group in match.groups() if group is not None)!=value: raise SystemExit(f"wrong constant: {name}")
if "MODEL_HF_BASE=\"https://huggingface.co/pfnet/plamo-3-translate-8b-GGUF/resolve/${MODEL_REVISION}\"" not in block: raise SystemExit("wrong model source")
' "$PRODUCT_SCRIPT" "$TEST_SCRIPT"; then pass "test copy differs only in constants and product pins measured model values"; else fail "test copy boundary or pinned model values"; fi
}

# T1: request payload, input sources, HTTP errors, and URL policy.
test_t1_request_and_io() {
    export PLAMO_TRANSLATE_URL="http://127.0.0.1:$REMOTE_PORT"
    export XDG_STATE_HOME="$TMP_DIR/t1-state"
    clear_json_log "$TMP_DIR/remote-requests.json"
    clear_json_log "$SETUP_DOWNLOADS"
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 2 "URL override rejects local model setup"
    if [[ "$(count_json "$SETUP_DOWNLOADS")" == 0 ]]; then pass "URL override does not download a model"; else fail "URL override downloaded a model"; fi
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 2 "URL override rejects local server stop"

    run_capture 10 bash "$TEST_SCRIPT" --text '会議は月曜です'
    assert_rc 0 "Japanese text translates successfully"
    assert_stdout "The meeting is on Monday." "translation is stdout with one trailing newline"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].chat_template_kwargs.target_lang == "en"' "Japanese defaults to English"

    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --text 'Hello'
    assert_rc 0 "English text translates successfully"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].chat_template_kwargs.target_lang == "ja"' "English defaults to Japanese"

    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --text '北京'
    assert_rc 0 "Han-only text translates successfully"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].chat_template_kwargs.target_lang == "en"' "Han-only text defaults to English"

    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --text 'I met 田中 yesterday'
    assert_rc 0 "mixed-language text translates successfully"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].chat_template_kwargs.target_lang == "en"' "mixed Japanese and English defaults to English"

    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --to zh-hans --from en --text 'Hello'
    assert_rc 0 "explicit source and target languages are accepted"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].chat_template_kwargs.target_lang == "zh-hans" and .[-1].chat_template_kwargs.source_lang == "en"' "language options are sent in chat_template_kwargs"

    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --form polite --context '社内向け' --text 'Hi'
    assert_rc 0 "form and context options are accepted"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].chat_template_kwargs.form == "polite" and .[-1].chat_template_kwargs.context == "社内向け"' "form and context are sent in chat_template_kwargs"

    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --text 'Hi'
    assert_rc 0 "short input request succeeds"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].model == "plamo-3-translate" and .[-1].temperature == 0 and .[-1].max_tokens == 512' "short input uses model, temperature zero, and 512 tokens"
    LARGE_TEXT=$(run_limited 3 python3 -c 'print("x"*3000,end="")')
    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --text "$LARGE_TEXT"
    assert_rc 0 "long input request succeeds"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].max_tokens == 8192' "long input caps max_tokens at 8192"

    INPUT_FILE="$TMP_DIR/stdin.txt"
    python_limited 'import sys; from pathlib import Path; Path(sys.argv[1]).write_bytes(bytes.fromhex("6122625c630a2020640a0a"))' "$INPUT_FILE"
    export TEST_STDIN_FILE="$INPUT_FILE"
    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT"
    unset TEST_STDIN_FILE
    assert_rc 0 "stdin input succeeds"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].messages[0].content == "a\"b\\c\n  d"' "stdin preserves quotes, backslashes, internal newline, and leading spaces"

    python_limited 'import sys; from pathlib import Path; Path(sys.argv[1]).write_bytes(bytes.fromhex("48656c6c6f0a"))' "$TMP_DIR/input.txt"
    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" "$TMP_DIR/input.txt"
    assert_rc 0 "file input succeeds"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].messages[0].content == "Hello"' "file input drops trailing newline"

    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --text x "$TMP_DIR/input.txt"
    assert_rc 2 "--text with a file is rejected"
    assert_stdout_empty "conflicting input sends no translation"
    if [[ "$(count_json "$TMP_DIR/remote-requests.json")" == 0 ]]; then pass "conflicting input sends no request"; else fail "conflicting input sent a request"; fi

    run_capture 10 bash "$TEST_SCRIPT" "$TMP_DIR/input.txt" "$TMP_DIR/input.txt"
    assert_rc 2 "two input files are rejected"
    assert_stdout_empty "two files send no translation"
    if [[ "$(count_json "$TMP_DIR/remote-requests.json")" == 0 ]]; then pass "two files send no request"; else fail "two files sent a request"; fi

    run_capture 10 bash "$TEST_SCRIPT" --help
    assert_rc 0 "help exits successfully"
    if [[ "$(<"$OUT")" == *--to* && "$(<"$OUT")" == *--setup* && "$(<"$OUT")" == *--stop* && "$(<"$OUT")" == *--stream* ]]; then pass "help lists translation and management options"; else fail "help omits required options"; fi
    if [[ "$(count_json "$TMP_DIR/remote-requests.json")" == 0 ]]; then pass "help sends no request"; else fail "help sent a request"; fi

    python_limited 'import sys; from pathlib import Path; Path(sys.argv[1]).write_bytes(b"")' "$TMP_DIR/empty.txt"
    export TEST_STDIN_FILE="$TMP_DIR/empty.txt"
    run_capture 10 bash "$TEST_SCRIPT"
    unset TEST_STDIN_FILE
    assert_rc 2 "empty stdin is rejected"
    assert_stdout_empty "empty input sends no translation"
    if [[ "$(count_json "$TMP_DIR/remote-requests.json")" == 0 ]]; then pass "empty input sends no request"; else fail "empty input sent a request"; fi

    set_control "$TMP_DIR/remote-control.json" '{"chat_status":400,"chat_body":{"error":{"message":"bad lang"}}}'
    run_capture 10 bash "$TEST_SCRIPT" --text x
    assert_rc 1 "HTTP 400 maps to exit code 1"
    assert_stderr_contains 'bad lang' "HTTP error message is reported"
    assert_stdout_empty "HTTP error leaves stdout empty"

    set_control "$TMP_DIR/remote-control.json" '{"chat_raw":"not json"}'
    run_capture 10 bash "$TEST_SCRIPT" --text x
    assert_rc 1 "malformed JSON maps to exit code 1"
    assert_stdout_empty "malformed JSON leaves stdout empty"

    set_control "$TMP_DIR/remote-control.json" '{"chat_body":{"choices":[]}}'
    run_capture 10 bash "$TEST_SCRIPT" --text x
    assert_rc 1 "missing choices content maps to exit code 1"
    assert_stdout_empty "missing content leaves stdout empty"

    set_control "$TMP_DIR/remote-control.json" '{"finish_reason":"length","translation":"Verify the"}'
    run_capture 10 bash "$TEST_SCRIPT" --text x
    assert_rc 4 "length finish reason maps to exit code 4"
    assert_stdout "Verify the" "truncated translation is returned"
    assert_stderr_contains '途中まで' "truncation warning is reported"

    CLOSED_PORT=$(free_port)
    export PLAMO_TRANSLATE_URL="http://127.0.0.1:$CLOSED_PORT"
    run_capture 10 bash "$TEST_SCRIPT" --text x
    assert_rc 1 "closed loopback port maps to exit code 1"

    export PLAMO_TRANSLATE_URL="http://192.168.1.10:8080"
    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --text x
    assert_rc 2 "non-loopback HTTP URL is rejected"
    if [[ "$(count_json "$TMP_DIR/remote-requests.json")" == 0 ]]; then pass "rejected URL sends no request"; else fail "rejected URL sent a request"; fi

    export PLAMO_TRANSLATE_URL="https://example.invalid"
    run_capture 10 bash "$TEST_SCRIPT" --text x
    assert_rc 1 "HTTPS URL is accepted and connection failure maps to exit code 1"

    export PLAMO_TRANSLATE_URL="http://127.0.0.1:$REMOTE_PORT"
    set_control "$TMP_DIR/remote-control.json" '{}'
    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$INVERTED_SCRIPT" --text '会議は月曜です'
    assert_rc 0 "inverted auto-language control reaches the stub"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].chat_template_kwargs.target_lang == "ja"' "inverting auto-detection changes the expected en result"

    clear_json_log "$TMP_DIR/remote-requests.json"
    export TEST_MEASURE_LABEL=t1
    run_capture 10 bash "$TEST_SCRIPT" --text 'timing sample'
    assert_rc 0 "T1 timing sample 1 succeeds"
    run_capture 10 bash "$TEST_SCRIPT" --text 'timing sample'
    assert_rc 0 "T1 timing sample 2 succeeds"
    run_capture 10 bash "$TEST_SCRIPT" --text 'timing sample'
    assert_rc 0 "T1 timing sample 3 succeeds"
    unset TEST_MEASURE_LABEL
    python_limited 'import statistics,sys; from pathlib import Path; values=[int(line.split()[1]) for line in Path(sys.argv[1]).read_text().splitlines() if line.startswith("t1 ")]; ordered=sorted(values); print(f"T1 runtime: median={statistics.median(ordered):.0f} ms, max={max(ordered)} ms")' "$TIMING_FILE"
}

test_t1_stream() {
    local original_lc_all=${LC_ALL-}
    export PLAMO_TRANSLATE_URL="http://127.0.0.1:$REMOTE_PORT" LC_ALL=C.UTF-8
    clear_json_log "$TMP_DIR/remote-requests.json"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"The\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{\"content\":\" meeting\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}","[DONE]"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text '会議は月曜です'
    assert_rc 0 "streaming translation succeeds under C.UTF-8"
    assert_stdout "The meeting" "streamed fragments are joined with one trailing newline"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1].stream == true and .[-1].chat_template_kwargs.target_lang == "en"' "streaming request adds stream true and preserves locale-based options"

    set_control "$TMP_DIR/remote-control.json" '{}'
    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --text x
    assert_rc 0 "translation without stream still succeeds"
    assert_json "$TMP_DIR/remote-requests.json" '.[-1] | has("stream") | not' "non-streaming request omits the stream field"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":null},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{\"content\":\"\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{\"content\":\"The\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}","[DONE]"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 0 "null-content role chunk is accepted"
    assert_stdout "The" "null content does not appear in stdout"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"The\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{\"content\":\" meeting\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}","[DONE]"],"chat_stream_delay":1}'
    if run_limited 10 python3 -c '
import os,select,signal,subprocess,sys,time
script=sys.argv[1]
process=subprocess.Popen(["bash",script,"--stream","--text","x"],stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
try:
 ready,_,_=select.select([process.stdout],[],[],7)
 if not ready:
  os.killpg(process.pid,signal.SIGKILL); process.communicate()
  raise SystemExit("first fragment did not arrive within 7 seconds")
 first=process.stdout.read(3)
 first_at=time.monotonic()
 rest,stderr=process.communicate(timeout=7)
except (OSError,subprocess.TimeoutExpired) as error:
 os.killpg(process.pid,signal.SIGKILL); process.communicate()
 raise SystemExit(f"stream timing test timed out: {error}")
if first != b"The": raise SystemExit(f"first fragment was {first!r}")
if time.monotonic()-first_at < 1: raise SystemExit("CLI exited less than 1 second after the first fragment")
if process.returncode != 0: raise SystemExit("CLI exited {}: {}".format(process.returncode,stderr.decode(errors="replace")))
if first+rest != b"The meeting\n": raise SystemExit(f"unexpected stdout: {first+rest!r}")
' "$TEST_SCRIPT"; then pass "first fragment arrives at least 1 second before CLI exit"; else fail "stream output is incremental"; fi

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"Verify the\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}","[DONE]"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 4 "length finish reason maps to exit code 4 after DONE"
    assert_stdout "Verify the" "length stream retains its partial translation"
    assert_stderr_contains '途中まで' "stream truncation warning is reported"

    set_control "$TMP_DIR/remote-control.json" '{"chat_status":400,"chat_body":{"error":{"message":"bad lang"}}}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "stream HTTP 400 maps to exit code 1"
    assert_stderr_contains 'bad lang' "stream HTTP error reports error.message"
    assert_stdout_empty "stream HTTP error leaves stdout empty"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"The\"},\"finish_reason\":null}]}"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "disconnect before finish_reason maps to exit code 1"
    assert_stdout "The" "disconnect retains partial output and adds a newline"
    assert_stderr_contains '完了の前に接続が切れました' "disconnect reason is reported"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["not json"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "invalid SSE JSON maps to exit code 1"
    assert_stdout_empty "invalid SSE JSON before output leaves stdout empty"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"error\":{\"message\":\"boom\"}}"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "SSE error event maps to exit code 1"
    assert_stderr_contains 'boom' "SSE error event reports error.message"
    assert_stdout_empty "SSE error before output leaves stdout empty"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"The\"},\"finish_reason\":null}]}","{\"error\":{\"message\":\"boom\"}}"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "SSE error after output maps to exit code 1"
    assert_stdout "The" "SSE error after output retains partial translation and newline"
    assert_stderr_contains 'boom' "SSE error after output reports error.message"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"The\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "disconnect after stop but before DONE maps to exit code 1"
    assert_stdout "The" "disconnect after stop retains partial translation and newline"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"The\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "disconnect after length but before DONE maps to exit code 1"
    assert_stdout "The" "disconnect after length retains partial translation and newline"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"The\"}}]}","[DONE]"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "DONE without finish_reason maps to exit code 1"
    assert_stdout "The" "DONE without finish_reason retains partial translation and newline"

    set_control "$TMP_DIR/remote-control.json" '{}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 1 "HTTP 200 non-SSE response maps to exit code 1"
    assert_stdout_empty "HTTP 200 non-SSE response leaves stdout empty"
    assert_stderr_contains 'ストリーミングに対応していません' "HTTP 200 non-SSE response is identified"

    set_control "$TMP_DIR/remote-control.json" '{"chat_stream_prefix":[": keep-alive","event: message"],"chat_stream":["{\"choices\":[{\"delta\":{\"content\":\"The\"},\"finish_reason\":null}]}","{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}","[DONE]"]}'
    run_capture 10 bash "$TEST_SCRIPT" --stream --text x
    assert_rc 0 "stream comment and event fields are skipped"
    assert_stdout "The" "stream comment and event fields do not change the translation"

    clear_json_log "$TMP_DIR/remote-requests.json"
    run_capture 10 bash "$TEST_SCRIPT" --stream --setup
    assert_rc 2 "stream cannot be combined with setup"
    if [[ "$(count_json "$TMP_DIR/remote-requests.json")" == 0 ]]; then pass "stream setup conflict sends no request"; else fail "stream setup conflict sent a request"; fi
    run_capture 10 bash "$TEST_SCRIPT" --stream --stop
    assert_rc 2 "stream cannot be combined with stop"
    if [[ "$(count_json "$TMP_DIR/remote-requests.json")" == 0 ]]; then pass "stream stop conflict sends no request"; else fail "stream stop conflict sent a request"; fi

    unset PLAMO_TRANSLATE_URL
    new_case t1-stream-stop-owned
    register_fake_control
    PORT=$(free_port)
    FAKE_PID=$(start_fake_detached "$PORT")
    wait_listening "$PORT"
    python_limited 'import json,sys; from pathlib import Path; pid=int(sys.argv[1]); port=int(sys.argv[2]); stat=Path(f"/proc/{pid}/stat").read_text(); starttime=stat[stat.rfind(")")+2:].split()[19]; target=Path(sys.argv[3]); target.parent.mkdir(parents=True,exist_ok=True); target.write_text(json.dumps({"pid":pid,"starttime":starttime,"port":port,"revision":sys.argv[4]}),encoding="utf-8")' "$FAKE_PID" "$PORT" "$(state_file_for "$PORT")" "$TEST_REVISION"
    run_capture 10 bash "$TEST_SCRIPT" --stream --stop
    assert_rc 2 "stream stop conflict is rejected before server management"
    if run_limited 3 python3 -c 'import os,sys; os.kill(int(sys.argv[1]),0)' "$FAKE_PID"; then pass "stream stop conflict leaves the owned server running"; else fail "stream stop conflict stopped the owned server"; fi

    if [[ -n "$original_lc_all" ]]; then export LC_ALL=$original_lc_all; else unset LC_ALL; fi
}

test_t2_model_setup() {
    unset PLAMO_TRANSLATE_URL
    export PATH="$FAKE_SERVER_BIN_DIR:$ORIGINAL_PATH"
    new_setup_case t2-empty
    reset_model
    clear_json_log "$CASE_DOWNLOADS"
    export MODEL_ROOT
    run_capture 15 bash "$TEST_SCRIPT" --setup
    assert_rc 0 "setup downloads and verifies both files"
    assert_file "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME" "setup creates the GGUF"
    assert_file "$MODEL_ROOT/$TEST_REVISION/$TEMPLATE_NAME" "setup creates the template"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME.part" "setup removes GGUF part file"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/$TEMPLATE_NAME.part" "setup removes template part file"
    assert_file "$MODEL_ROOT/$TEST_REVISION/.verified.json" "setup writes verified marker"
    if [[ "$(count_json "$CASE_DOWNLOADS")" == 2 ]]; then pass "first setup requests two files"; else fail "first setup request count"; fi

    clear_json_log "$CASE_DOWNLOADS"
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 0 "repeat setup succeeds"
    if [[ "$(count_json "$CASE_DOWNLOADS")" == 0 ]]; then pass "verified files are not downloaded again"; else fail "repeat setup downloaded files"; fi

    python_limited 'import sys; from pathlib import Path; p=Path(sys.argv[1]); data=bytearray(p.read_bytes()); data[0]^=1; p.write_bytes(data)' "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME"
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 0 "same-size corrupted GGUF is replaced"
    assert_json "$CASE_DOWNLOADS" 'length == 1 and (.[0] | endswith("plamo-3-translate-8b-Q4_K_M.gguf"))' "only the corrupted GGUF is requested again"
    if run_limited 3 python3 -c 'import hashlib,sys; from pathlib import Path; p=Path(sys.argv[1]); raise SystemExit(0 if hashlib.sha256(p.read_bytes()).hexdigest()==sys.argv[2] else 1)' "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME" "$GGUF_SHA"; then pass "re-downloaded GGUF has the pinned hash"; else fail "re-downloaded GGUF hash"; fi

    reset_model
    set_control "$CASE_CONTROL" "{\"download_override\":{\"$GGUF_NAME\":\"wrong bytes\"}}"
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 1 "mismatched download maps to exit code 1"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME" "mismatched GGUF is not finalized"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME.part" "mismatched GGUF part is removed"

    reset_model
    set_control "$CASE_CONTROL" "{\"download_status\":{\"$TEMPLATE_NAME\":500}}"
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 1 "template HTTP 500 fails setup"
    assert_file "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME" "GGUF remains finalized after template failure"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/$TEMPLATE_NAME" "failed template is not finalized"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/.verified.json" "failed setup leaves no marker"
    register_fake_control
    clear_json_log "$FAKE_ARGS_LOG"
    run_capture 10 bash "$TEST_SCRIPT" --text Hello
    assert_rc 3 "translation refuses a partial model"
    assert_stderr_contains --setup "partial model error recommends setup"
    if [[ "$(count_json "$FAKE_ARGS_LOG")" == 0 ]]; then pass "partial model does not start fake server"; else fail "partial model started server"; fi
    set_control "$CASE_CONTROL" '{}'
    clear_json_log "$CASE_DOWNLOADS"
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 0 "setup retries after template failure"
    assert_json "$CASE_DOWNLOADS" 'length == 1 and (.[0] | endswith("chat_template.jinja"))' "retry downloads only the missing template"

    reset_model
    python_limited 'import sys; from pathlib import Path; root=Path(sys.argv[1])/sys.argv[2]; root.mkdir(parents=True); (root/"plamo-3-translate-8b-Q4_K_M.gguf.part").write_bytes(b"stale"); (root/"chat_template.jinja.part").write_bytes(b"stale")' "$MODEL_ROOT" "$TEST_REVISION"
    set_control "$CASE_CONTROL" '{}'
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 0 "setup recovers from stale part files"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME.part" "stale GGUF part is replaced"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/$TEMPLATE_NAME.part" "stale template part is replaced"

    reset_model
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 0 "verified model setup for failed refresh"
    python_limited 'import sys; from pathlib import Path; p=Path(sys.argv[1]); data=bytearray(p.read_bytes()); data[0]^=1; p.write_bytes(data)' "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME"
    set_control "$CASE_CONTROL" "{\"download_status\":{\"$GGUF_NAME\":500}}"
    run_capture 10 bash "$TEST_SCRIPT" --setup
    assert_rc 1 "failed model refresh exits 1"
    assert_no_file "$MODEL_ROOT/$TEST_REVISION/.verified.json" "failed refresh removes previous marker"
    set_control "$CASE_CONTROL" '{}'
    clear_json_log "$FAKE_ARGS_LOG"
    clear_json_log "$CASE_REQUESTS"
    run_capture 10 bash "$TEST_SCRIPT" --text Hello
    assert_rc 3 "translation refuses a refreshed but unverified model"
    assert_stderr_contains --setup "failed refresh directs user to setup"
    if [[ "$(count_json "$FAKE_ARGS_LOG")" == 0 && "$(count_json "$CASE_REQUESTS")" == 0 ]]; then pass "unverified model neither starts server nor sends text"; else fail "unverified model used"; fi

    reset_model
    python_limited 'import json,sys,hashlib; from pathlib import Path; root=Path(sys.argv[1]); old=root/"old-revision"; old.mkdir(parents=True); names=sys.argv[2:4]; files={}
for name,body in zip(names,(b"fake gguf fixture",b"{% fake template %}")):
 (old/name).write_bytes(body); files[name]={"size":len(body),"sha256":hashlib.sha256(body).hexdigest()}
(old/".verified.json").write_text(json.dumps({"revision":"old-revision","files":files}),encoding="utf-8")' "$MODEL_ROOT" "$GGUF_NAME" "$TEMPLATE_NAME"
    clear_json_log "$FAKE_ARGS_LOG"
    run_capture 10 bash "$TEST_SCRIPT" --text Hello
    assert_rc 3 "old revision does not satisfy current model requirement"
    assert_stderr_contains --setup "old revision requires current setup"

    reset_model
    set_control "$CASE_CONTROL" '{}'
    clear_json_log "$CASE_DOWNLOADS"
    if run_limited 30 python3 -c '
import os,signal,subprocess,sys,time
script,port=sys.argv[1:]
procs=[]
for text in ("first concurrent setup","second concurrent setup"):
 procs.append(subprocess.Popen(["bash",script,"--setup"],stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True))
results=[]
for process in procs:
 try: results.append((process,*process.communicate(timeout=20)))
 except subprocess.TimeoutExpired:
  os.killpg(process.pid,signal.SIGKILL); process.communicate(); raise SystemExit("concurrent setup timed out")
for process,out,err in results:
 if process.returncode!=0: sys.stderr.buffer.write(err); raise SystemExit(process.returncode)
' "$TEST_SCRIPT" "$SETUP_PORT"; then pass "two concurrent setup commands both finish"; else fail "concurrent setup commands"; fi
    assert_json "$CASE_DOWNLOADS" 'length == 2 and ([.[] | split("/")[-1]] | sort == ["chat_template.jinja","plamo-3-translate-8b-Q4_K_M.gguf"])' "concurrent setup downloads each file once"
    if run_limited 3 python3 -c 'import hashlib,sys; from pathlib import Path; p=Path(sys.argv[1]); raise SystemExit(0 if hashlib.sha256(p.read_bytes()).hexdigest()==sys.argv[2] else 1)' "$MODEL_ROOT/$TEST_REVISION/$GGUF_NAME" "$GGUF_SHA"; then pass "concurrent setup leaves verified GGUF"; else fail "concurrent setup GGUF hash"; fi
}

# T3: ownership, readiness, concurrency, stop behavior, and bounded waits.
test_t3_server_management() {
    unset PLAMO_TRANSLATE_URL
    export PATH="$FAKE_SERVER_BIN_DIR:$ORIGINAL_PATH"
    new_case t3-first
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    run_capture 15 bash "$TEST_SCRIPT" --text Hello
    assert_rc 0 "first translation starts the fake server"
    assert_stdout "The meeting is on Monday." "first server translation returns stub output"
    assert_json "$FAKE_ARGS_LOG" '.[-1] | index("--host") as $i | .[$i+1] == "127.0.0.1"' "server binds to loopback"
    assert_json "$FAKE_ARGS_LOG" '.[-1] | index("--alias") as $i | .[$i+1] == "plamo-3-translate"' "server uses the model alias"
    assert_json "$FAKE_ARGS_LOG" '.[-1] | index("-c") as $i | .[$i+1] == "16384"' "server uses 16384 context"
    assert_json "$FAKE_ARGS_LOG" '.[-1] | index("--no-prefill-assistant") != null' "server disables assistant prefill"
    STATE_FILE=$(state_file_for "$PORT")
    assert_json "$STATE_FILE" '.pid > 0 and (.starttime | type == "string") and .port == ($p|tonumber) and .revision == $r' "state includes pid, starttime, port, and revision" --arg p "$PORT" --arg r "$TEST_REVISION"
    if [[ "$(count_json "$FAKE_ARGS_LOG")" == 1 ]]; then pass "one fake server was started"; else fail "fake server launch count"; fi

    run_capture 10 bash "$TEST_SCRIPT" --text 'Hello again'
    assert_rc 0 "second translation reuses the server"
    if [[ "$(count_json "$FAKE_ARGS_LOG")" == 1 ]]; then pass "reuse does not start another server"; else fail "reuse started another server"; fi
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop succeeds for owned server"
    assert_no_file "$STATE_FILE" "stop removes owned state file"

    new_case t3-concurrent
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    if run_limited 30 python3 -c '
import os,signal,subprocess,sys
script=sys.argv[1]; procs=[]
for text in ("first","second"):
 procs.append(subprocess.Popen(["bash",script,"--text",text],stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True))
for process in procs:
 try: out,err=process.communicate(timeout=20)
 except subprocess.TimeoutExpired: os.killpg(process.pid,signal.SIGKILL); process.communicate(); raise SystemExit("parallel translation timed out")
 if process.returncode!=0: sys.stderr.buffer.write(err); raise SystemExit(process.returncode)
' "$TEST_SCRIPT"; then pass "two simultaneous first translations both succeed"; else fail "simultaneous first translations"; fi
    if [[ "$(count_json "$FAKE_ARGS_LOG")" == 1 ]]; then pass "simultaneous translations start one server"; else fail "simultaneous translations started multiple servers"; fi
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop cleans up concurrent server"

    new_case t3-health-503
    reset_model
    install_test_model
    register_fake_control
    set_control "$CASE_CONTROL" '{"health_503":2}'
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    run_capture 15 bash "$TEST_SCRIPT" --text Hello
    assert_rc 0 "readiness waits through initial HTTP 503 responses"
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop after readiness test succeeds"

    new_case t3-foreign
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    start_stub "$PORT" "$CASE_CONTROL" "$CASE_REQUESTS" "$CASE_DOWNLOADS" "$FIXTURE_DIR"
    FOREIGN_PID=$(last_pid "$PID_LOG")
    run_capture 10 bash "$TEST_SCRIPT" --text secret
    assert_rc 3 "unowned server on the port is rejected"
    if [[ "$(count_json "$CASE_REQUESTS")" == 0 ]]; then pass "unowned server receives no translation"; else fail "translation reached unowned server"; fi
    if run_limited 3 python3 -c 'import os,sys; os.kill(int(sys.argv[1]),0)' "$FOREIGN_PID"; then pass "unowned server remains running"; else fail "unowned server was stopped"; fi
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop with no owned state succeeds"
    if run_limited 3 python3 -c 'import os,sys; os.kill(int(sys.argv[1]),0)' "$FOREIGN_PID"; then pass "stop leaves state-less foreign server running"; else fail "stop killed state-less foreign server"; fi

    new_case t3-bind-race
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    start_stub "$PORT" "$CASE_CONTROL" "$CASE_REQUESTS" "$CASE_DOWNLOADS" "$FIXTURE_DIR"
    run_capture 10 bash "$TEST_SCRIPT" --text secret
    assert_rc 3 "preoccupied port is rejected before server launch"
    if [[ "$(count_json "$FAKE_ARGS_LOG")" == 0 && "$(count_json "$CASE_REQUESTS")" == 0 ]]; then pass "preoccupied port starts no fake and receives no text"; else fail "preoccupied port used"; fi

    new_case t3-ready-timeout
    reset_model
    install_test_model
    register_fake_control
    set_control "$CASE_CONTROL" '{"health_status":503}'
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    run_capture 8 bash "$SHORT_SCRIPT" --text Hello
    assert_rc 3 "new server readiness timeout maps to exit code 3"
    STATE_FILE=$(state_file_for "$PORT")
    assert_no_file "$STATE_FILE" "failed new server readiness removes state"
    PID=$(last_pid "$FAKE_PID_LOG")
    if run_limited 3 python3 -c 'import os,sys; from pathlib import Path; pid=int(sys.argv[1]);
try: state=Path(f"/proc/{pid}/stat").read_text(); alive=state[state.rfind(")")+2]!="Z"
except OSError: alive=False
raise SystemExit(1 if alive else 0)' "$PID"; then pass "failed new server is stopped"; else fail "failed new server remains running"; fi

    new_case t3-existing-unready
    reset_model
    install_test_model
    register_fake_control
    set_control "$CASE_CONTROL" '{"health_status":503}'
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    OWNED_PID=$(start_fake_detached "$PORT")
    wait_listening "$PORT"
    python_limited 'import json,sys; from pathlib import Path; root=Path(sys.argv[1]); pid=int(sys.argv[2]); port=int(sys.argv[3]); stat=Path(f"/proc/{pid}/stat").read_text(); rest=stat[stat.rfind(")")+2:].split(); start=rest[19]; state=root/"state/plamo-translate"; state.mkdir(parents=True); (state/f"server-{port}").write_text(json.dumps({"pid":pid,"starttime":start,"port":port,"revision":sys.argv[4]}),encoding="utf-8")' "$CASE_ROOT" "$OWNED_PID" "$PORT" "$TEST_REVISION"
    run_capture 8 bash "$SHORT_SCRIPT" --text Hello
    assert_rc 3 "existing owned server readiness timeout maps to exit code 3"
    if run_limited 3 python3 -c 'import os,sys; os.kill(int(sys.argv[1]),0)' "$OWNED_PID"; then pass "readiness timeout leaves preexisting owned server running"; else fail "preexisting server was stopped on readiness timeout"; fi
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "explicit stop terminates preexisting unready server"

    new_case t3-revision
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    run_capture 15 bash "$TEST_SCRIPT" --text Hello
    assert_rc 0 "owned server starts for revision mismatch test"
    STATE_FILE=$(state_file_for "$PORT")
    python_limited 'import json,sys; from pathlib import Path; path=Path(sys.argv[1]); state=json.loads(path.read_text()); state["revision"]="old-revision"; path.write_text(json.dumps(state))' "$STATE_FILE"
    clear_json_log "$CASE_REQUESTS"
    run_capture 10 bash "$TEST_SCRIPT" --text secret
    assert_rc 3 "revision mismatch is rejected"
    assert_stderr_contains --stop "revision mismatch recommends stop"
    if [[ "$(count_json "$CASE_REQUESTS")" == 0 ]]; then pass "revision mismatch sends no text"; else fail "revision mismatch sent text"; fi
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop removes server with old revision marker"

    new_case t3-port-stop
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=18090
    export PLAMO_TRANSLATE_PORT="$PORT"
    run_capture 15 bash "$TEST_SCRIPT" --text Hello
    assert_rc 0 "server starts on PLAMO_TRANSLATE_PORT=18090"
    STATE_FILE=$(state_file_for "$PORT")
    unset PLAMO_TRANSLATE_PORT
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop scans ports after port override is unset"
    assert_no_file "$STATE_FILE" "stop removes non-default-port state"

    new_case t3-stop-race
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT" FAKE_LLAMA_START_DELAY=1
    if run_limited 25 python3 -c '
import os,signal,subprocess,sys,time
script,port,root=sys.argv[1:]; out=open(root+"/translate.out","wb"); err=open(root+"/translate.err","wb")
translation=subprocess.Popen(["bash",script,"--text","Hello"],stdout=out,stderr=err,start_new_session=True)
deadline=time.monotonic()+5
while time.monotonic()<deadline:
 try:
  if os.path.getsize(os.environ["FAKE_LLAMA_ARGS_LOG"])>2: break
 except OSError: pass
 time.sleep(.02)
time.sleep(.2)
stop=subprocess.Popen(["bash",script,"--stop"],stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
try: stop_out,stop_err=stop.communicate(timeout=10)
except subprocess.TimeoutExpired: os.killpg(stop.pid,signal.SIGKILL); stop.communicate(); raise SystemExit("stop timed out")
try: translation.wait(timeout=10)
except subprocess.TimeoutExpired: os.killpg(translation.pid,signal.SIGKILL); translation.wait(); raise SystemExit("translation timed out")
if translation.returncode!=3: raise SystemExit(f"translation exit {translation.returncode}, expected 3")
if stop.returncode!=0: sys.stderr.buffer.write(stop_err); raise SystemExit(f"stop exit {stop.returncode}")
' "$TEST_SCRIPT" "$PORT" "$CASE_ROOT"; then pass "stop racing with server launch waits for state and stops it"; else fail "stop and startup race"; fi
    unset FAKE_LLAMA_START_DELAY
    STATE_FILE=$(state_file_for "$PORT")
    assert_no_file "$STATE_FILE" "stop race leaves no state file"

    new_case t3-lock-fd
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    run_capture 15 bash "$TEST_SCRIPT" --text Hello
    assert_rc 0 "server starts for lock descriptor check"
    run_capture 10 bash "$TEST_SCRIPT" --text second
    assert_rc 0 "translation after launch releases global lock"
    run_capture 10 bash "$TEST_SCRIPT" --text third
    assert_rc 0 "third translation after launch releases global lock"
    run_capture 10 bash "$TEST_SCRIPT" --text fourth
    assert_rc 0 "fourth translation after launch releases global lock"
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop after repeated translations releases global lock"

    new_case t3-health-hang
    reset_model
    install_test_model
    register_fake_control
    set_control "$CASE_CONTROL" '{"health_hang":true,"hang_seconds":10}'
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    run_capture 8 bash "$SHORT_SCRIPT" --text Hello
    assert_rc 3 "nonresponding health endpoint is bounded by readiness timeout"

    new_case t3-pid-reuse
    reset_model
    install_test_model
    register_fake_control
    reset_fake_logs
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    REUSED_PID=$(start_fake_detached "$PORT")
    wait_listening "$PORT"
    python_limited 'import json,sys; from pathlib import Path; root=Path(sys.argv[1]); state=root/"state/plamo-translate"; state.mkdir(parents=True); (state/f"server-{sys.argv[2]}").write_text(json.dumps({"pid":int(sys.argv[3]),"starttime":"0","port":int(sys.argv[2]),"revision":"test-revision"}),encoding="utf-8")' "$CASE_ROOT" "$PORT" "$REUSED_PID"
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop handles reused PID state safely"
    assert_no_file "$(state_file_for "$PORT")" "stop clears stale reused-PID state"
    if run_limited 3 python3 -c 'import os,sys; os.kill(int(sys.argv[1]),0)' "$REUSED_PID"; then pass "stop does not kill a process with a different starttime"; else fail "stop killed reused PID process"; fi
    assert_stderr_contains '止めません' "stop warns when the port belongs to another process"

    new_case t3-state-less-stop
    reset_model
    install_test_model
    register_fake_control
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT"
    start_stub "$PORT" "$CASE_CONTROL" "$CASE_REQUESTS" "$CASE_DOWNLOADS" "$FIXTURE_DIR"
    FOREIGN_PID=$(last_pid "$PID_LOG")
    run_capture 10 bash "$TEST_SCRIPT" --stop
    assert_rc 0 "stop with a state-less listener succeeds"
    if run_limited 3 python3 -c 'import os,sys; os.kill(int(sys.argv[1]),0)' "$FOREIGN_PID"; then pass "stop does not stop a state-less listener"; else fail "stop killed a state-less listener"; fi

    new_case t3-missing-llama
    reset_model
    install_test_model
    register_fake_control
    PORT=$(free_port)
    export PLAMO_TRANSLATE_PORT="$PORT" PATH="/usr/bin:/bin"
    run_capture 10 bash "$TEST_SCRIPT" --text Hello
    assert_rc 3 "missing llama-server.exe maps to exit code 3"
    assert_stderr_contains 'winget install ggml.llamacpp' "missing llama-server suggests WinGet installation"

    new_case t3-missing-model
    reset_model
    register_fake_control
    PORT=$(free_port)
    export PATH="$FAKE_SERVER_BIN_DIR:$ORIGINAL_PATH" PLAMO_TRANSLATE_PORT="$PORT"
    run_capture 10 bash "$TEST_SCRIPT" --text Hello
    assert_rc 3 "missing model maps to exit code 3"
    assert_stderr_contains --setup "missing model suggests setup"
}

test_product_constants_and_copy_boundary
test_t1_request_and_io
test_t1_stream
test_t2_model_setup
test_t3_server_management

if ((FAILED > 0)); then
    printf '%s test assertion(s) failed.\n' "$FAILED" >&2
    exit 1
fi
printf 'All plamo-translate tests passed.\n'
