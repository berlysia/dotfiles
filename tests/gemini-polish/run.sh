#!/usr/bin/env bash
# Tests for home/dot_local/bin/executable_gemini-polish.
# A stub gemini-api on PATH records its arguments and stdin; no network or API key is used.
# Usage: run.sh   (GEMINI_POLISH_SCRIPT overrides the script under test)
# The command under test runs on $BASH, so CI's /bin/bash (3.2 on macOS) is the interpreter.
unset BASH_ENV
set -euo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
SCRIPT="${GEMINI_POLISH_SCRIPT:-$REPO_ROOT/home/dot_local/bin/executable_gemini-polish}"
TMP_BASE=$(cd -P "$(mktemp -d -t gemini-polish-test-XXXXXX)" && pwd -P)
trap 'rm -rf "$TMP_BASE"' EXIT

HOME_DIR="$TMP_BASE/home"
STUB_DIR="$TMP_BASE/bin"
NO_API_DIR="$TMP_BASE/bin-without-api"
STUB_ARGS="$TMP_BASE/args"
STUB_STDIN="$TMP_BASE/stdin"
WORK="$TMP_BASE/work"
ERR="$TMP_BASE/stderr"
ORIG_PATH=$PATH
mkdir -p "$HOME_DIR" "$STUB_DIR" "$NO_API_DIR" "$WORK"

cat >"$STUB_DIR/gemini-api" <<'EOF'
#!/bin/sh
for a in "$@"; do printf '%s\n' "$a"; done > "$STUB_ARGS"
cat > "$STUB_STDIN"
printf '%s' "${STUB_OUT:-polished}"
exit "${STUB_EXIT:-0}"
EOF
chmod +x "$STUB_DIR/gemini-api"

# agy must never run: it would send the text to Google. This stub shadows any real agy on PATH,
# records the call and fails, so a regression to the agy backend fails here without leaving the machine.
AGY_CALLED="$TMP_BASE/agy-called"
cat >"$STUB_DIR/agy" <<'EOF'
#!/bin/sh
: > "$AGY_CALLED"
exit 99
EOF
chmod +x "$STUB_DIR/agy"
export AGY_CALLED

# PATH without the stub: keep the tools the script needs, but no gemini-api.
for tool in jq cat tr mktemp rm dirname; do
    if p=$(command -v "$tool"); then ln -s "$p" "$NO_API_DIR/$tool"; fi
done

export HOME="$HOME_DIR" STUB_ARGS STUB_STDIN
unset GEMINI_API_KEY GEMINI_POLISH_MODEL GEMINI_POLISH_THINKING STUB_OUT STUB_EXIT || true

FAILED=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; FAILED=$((FAILED + 1)); }

reset_case() {
    unset GEMINI_POLISH_MODEL GEMINI_POLISH_THINKING STUB_OUT STUB_EXIT RUN_STDIN RUN_PATH || true
    rm -f "$STUB_ARGS" "$STUB_STDIN"
}

# run_polish [args...]: stdin is /dev/null unless RUN_STDIN is set (exact bytes).
run_polish() {
    local path=${RUN_PATH:-$STUB_DIR:$ORIG_PATH}
    RC=0
    if [[ -n ${RUN_STDIN+x} ]]; then
        OUT=$(cd "$WORK" && printf '%s' "$RUN_STDIN" | PATH="$path" "$BASH" "$SCRIPT" "$@" 2>"$ERR") || RC=$?
    else
        OUT=$(cd "$WORK" && PATH="$path" "$BASH" "$SCRIPT" "$@" </dev/null 2>"$ERR") || RC=$?
    fi
    ERR_TEXT=$(cat "$ERR")
}

assert_eq() {
    if [[ $1 == "$2" ]]; then pass "$3"; else fail "$3 (expected: $1 / actual: $2)"; fi
}
assert_rc() {
    if [[ $RC -eq $1 ]]; then pass "$2"; else fail "$2 (exit $RC, stderr: $ERR_TEXT)"; fi
}
has_arg() { [[ -f $STUB_ARGS ]] && grep -Fxq -- "$1" "$STUB_ARGS"; }
# arg_after <flag>: the line after <flag> (single-line values only; --system spans lines).
arg_after() {
    awk -v f="$1" 'found { print; exit } $0 == f { found = 1 }' "$STUB_ARGS" 2>/dev/null
}
# system_value: everything between --system and the next argument that starts with "-m".
system_value() {
    awk 'on && $0 == "-m" { exit } on { print } $0 == "--system" { on = 1 }' "$STUB_ARGS" 2>/dev/null
}
stub_stdin() { cat "$STUB_STDIN" 2>/dev/null || printf '%s' '<not called>'; }
stub_called() { [[ -f $STUB_ARGS ]]; }

test_text_goes_to_stdin_only() {
    reset_case
    STUB_OUT='polished text'
    export STUB_OUT
    run_polish --text "対象です"
    assert_rc 0 "--text exits 0"
    assert_eq "対象です" "$(stub_stdin)" "--text is sent on stdin"
    for a in generate --stdin --no-interactive -m gemini-3.8-flash; do
        if has_arg "$a"; then pass "argument $a is passed"; else fail "argument $a is missing"; fi
    done
    if grep -Fq '対象です' < <(system_value); then fail "target text leaked into --system"; else pass "target text is not in --system"; fi
    assert_eq "polished text" "$OUT" "stdout is the stub reply"
}

test_tone_instruction_raw_in_system() {
    reset_case
    run_polish -t business -i "常体で" -r --text x
    assert_rc 0 "tone/instruction/raw exits 0"
    local sys
    sys=$(system_value)
    case $sys in *ビジネス*) pass "business tone directive in --system" ;; *) fail "business tone missing in --system" ;; esac
    case $sys in *常体で*) pass "extra instruction in --system" ;; *) fail "extra instruction missing in --system" ;; esac
    case $sys in *推敲後の本文テキストのみ*) pass "raw directive in --system" ;; *) fail "raw directive missing in --system" ;; esac
}

test_thinking_and_store_in_body() {
    reset_case
    run_polish --thinking high --text x
    local body
    body=$(arg_after --body)
    assert_eq "high" "$(jq -r '.generation_config.thinking_level' <<<"$body" 2>/dev/null || echo INVALID)" "--thinking sets thinking_level"
    assert_eq "false" "$(jq -r '.store' <<<"$body" 2>/dev/null || echo INVALID)" "store is false"

    reset_case
    run_polish --text x
    body=$(arg_after --body)
    assert_eq "medium" "$(jq -r '.generation_config.thinking_level' <<<"$body" 2>/dev/null || echo INVALID)" "thinking defaults to medium"

    reset_case
    GEMINI_POLISH_THINKING=low
    export GEMINI_POLISH_THINKING
    run_polish --text x
    body=$(arg_after --body)
    assert_eq "low" "$(jq -r '.generation_config.thinking_level' <<<"$body" 2>/dev/null || echo INVALID)" "GEMINI_POLISH_THINKING sets the default"

    reset_case
    run_polish --thinking 'a"b' --text x
    body=$(arg_after --body)
    assert_eq 'a"b' "$(jq -r '.generation_config.thinking_level' <<<"$body" 2>/dev/null || echo INVALID)" "a quote in --thinking keeps the body valid JSON"
}

test_model_selection() {
    reset_case
    GEMINI_POLISH_MODEL=gemini-pro-latest
    export GEMINI_POLISH_MODEL
    run_polish --text x
    assert_eq "gemini-pro-latest" "$(arg_after -m)" "GEMINI_POLISH_MODEL sets the model"
    run_polish -m foo --text x
    assert_eq "foo" "$(arg_after -m)" "-m overrides GEMINI_POLISH_MODEL"

    reset_case
    GEMINI_POLISH_MODEL=gemini-3.8-flash-medium
    export GEMINI_POLISH_MODEL
    run_polish --text x
    assert_eq "gemini-3.8-flash-medium" "$(arg_after -m)" "an old agy model name is passed through unchanged"
}

test_input_sources() {
    reset_case
    RUN_STDIN='パイプ入力'
    run_polish
    assert_eq "パイプ入力" "$(stub_stdin)" "piped stdin is sent"

    reset_case
    printf 'ファイル入力' >"$WORK/draft.txt"
    run_polish draft.txt
    assert_eq "ファイル入力" "$(stub_stdin)" "a file argument is sent"

    reset_case
    RUN_STDIN='対象'
    run_polish -
    assert_rc 0 "- exits 0"
    assert_eq "対象" "$(stub_stdin)" "- reads stdin"

    reset_case
    printf 'ダッシュ始まり' >"$WORK/-draft.txt"
    run_polish -- ./-draft.txt
    assert_rc 0 "-- then a file exits 0"
    assert_eq "ダッシュ始まり" "$(stub_stdin)" "the file after -- is sent"
}

test_empty_input() {
    reset_case
    run_polish --text "   "
    assert_rc 1 "blank input exits 1"
    if stub_called; then fail "blank input still calls gemini-api"; else pass "blank input does not call gemini-api"; fi
}

test_failures() {
    reset_case
    STUB_EXIT=3
    export STUB_EXIT
    run_polish --text x
    assert_rc 3 "auth failure keeps exit 3"
    case $ERR_TEXT in *GEMINI_API_KEY*) pass "auth failure explains GEMINI_API_KEY" ;; *) fail "auth hint missing ($ERR_TEXT)" ;; esac
    case $ERR_TEXT in *--api-key*) fail "auth hint suggests putting the key on the command line" ;; *) pass "auth hint keeps the key off the command line" ;; esac

    reset_case
    STUB_EXIT=1 STUB_OUT=partial
    export STUB_EXIT STUB_OUT
    run_polish --text x
    assert_rc 1 "runtime failure keeps exit 1"
    assert_eq "" "$OUT" "a failed run prints no partial output"

    reset_case
    RUN_PATH=$NO_API_DIR
    run_polish --text x
    assert_rc 1 "missing gemini-api exits 1"
    case $ERR_TEXT in *"gemini-api command not found"*) pass "missing gemini-api is reported" ;; *) fail "missing gemini-api message ($ERR_TEXT)" ;; esac

    reset_case
    run_polish --bogus
    assert_rc 1 "unknown option exits 1"
    if stub_called; then fail "unknown option still calls gemini-api"; else pass "unknown option does not call gemini-api"; fi
}

test_help() {
    reset_case
    run_polish --help
    assert_rc 0 "--help exits 0"
    case $OUT in *gemini-3.8-flash*) pass "help names the default model" ;; *) fail "help lacks the default model" ;; esac
    case $OUT in *--thinking*) pass "help documents --thinking" ;; *) fail "help lacks --thinking" ;; esac
    case $OUT in *agy*) fail "help still mentions agy" ;; *) pass "help does not mention agy" ;; esac
}

test_text_goes_to_stdin_only
test_tone_instruction_raw_in_system
test_thinking_and_store_in_body
test_model_selection
test_input_sources
test_empty_input
test_failures
test_help

if [[ -e $AGY_CALLED ]]; then fail "agy was invoked"; else pass "agy was never invoked"; fi

if [[ $FAILED -gt 0 ]]; then
    printf '%d test(s) failed\n' "$FAILED"
    exit 1
fi
printf 'all tests passed\n'
