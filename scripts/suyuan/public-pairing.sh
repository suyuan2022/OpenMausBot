#!/bin/zsh
# Open, inspect, or close the temporary public pairing window on lizhi-vm (default 5 minutes).
# Usage:
#   scripts/suyuan/public-pairing.sh status
#   scripts/suyuan/public-pairing.sh open [minutes] [--code]
#   scripts/suyuan/public-pairing.sh close
set -euo pipefail

PORT=${OMB_PORT:-8799}
VM=${OMB_VM:-lizhi-vm}
cmd=${1:-status}
shift || true

call_local() {
  local method=$1 endpoint=$2 body=${3:-}
  local url="http://127.0.0.1:${PORT}${endpoint}"
  if [[ -n $body ]]; then
    curl -fsS -X "$method" -H 'content-type: application/json' -d "$body" "$url"
  else
    curl -fsS -X "$method" "$url"
  fi
}

run_on_host() {
  local method=$1 endpoint=$2 body=${3:-}
  if [[ -d "$HOME/.openmausbot" && "$(hostname -s 2>/dev/null || true)" == *lizhi* ]]; then
    call_local "$method" "$endpoint" "$body"
  else
    local remote="curl -fsS -X ${(q)method}"
    if [[ -n $body ]]; then
      remote+=" -H 'content-type: application/json' -d ${(q)body}"
    fi
    remote+=" http://127.0.0.1:${PORT}${endpoint}"
    ssh -o ConnectTimeout=10 "$VM" "$remote"
  fi
}

case "$cmd" in
  status)
    run_on_host GET /api/suyuan/public-pairing
    echo
    ;;
  open)
    minutes=5
    with_code=0
    for arg; do
      case "$arg" in
        --code) with_code=1 ;;
        *) minutes=$arg ;;
      esac
    done
    if [[ ! $minutes =~ ^[0-9]+$ ]] || (( minutes < 1 || minutes > 60 )); then
      echo "minutes must be an integer between 1 and 60" >&2
      exit 2
    fi
    run_on_host POST /api/suyuan/public-pairing "{\"minutes\":${minutes}}"
    echo
    if (( with_code )); then
      ttl_ms=$(( minutes * 60000 ))
      run_on_host POST /api/auth/pairing "{\"label\":\"New device\",\"ttlMs\":${ttl_ms}}"
      echo
    fi
    ;;
  close)
    run_on_host DELETE /api/suyuan/public-pairing
    echo
    ;;
  *)
    echo "Usage: $0 {status|open [minutes] [--code]|close}" >&2
    exit 2
    ;;
esac
