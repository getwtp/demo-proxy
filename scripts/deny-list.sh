#!/bin/sh
# Write the front's account deny list where the relay reads it
# (accounts-and-quotas.md §4). Run this on the relay host: it reads the ticket
# key that is already there, and the file it writes is the file `posthouse
# --deny-file` watches.
#
# It signs `deny.v1.<kid>.<exp>` with the ticket key, because the list names
# every suspended account and that is not something this deployment publishes.
# The key never travels: only the HMAC does.
#
#   ./scripts/deny-list.sh --key /etc/posthouse/ticket.key -o /etc/posthouse/deny.txt
#   ./scripts/deny-list.sh --key … -o … --url https://demo.vaultless.dev --kid k1 --mode 0640
#
# The write is a rename over the old file, so the relay's `stat` sees one change
# and never a half-written list.

set -eu

KEY=/etc/posthouse/ticket.key
KID=k1
URL=https://demo.vaultless.dev
OUT=/etc/posthouse/deny.txt
# The list names the accounts this deployment has suspended, so it is not for
# every account on the box to read. 0640 by default: owner and group only, and
# the group is the unit's to set.
MODE=0640

while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY=$2; shift 2 ;;
    --kid) KID=$2; shift 2 ;;
    --url) URL=$2; shift 2 ;;
    --out|-o) OUT=$2; shift 2 ;;
    --mode) MODE=$2; shift 2 ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "deny-list.sh: unknown argument $1 (see --help)" >&2; exit 2 ;;
  esac
done

command -v openssl >/dev/null || { echo "deny-list.sh: openssl is required" >&2; exit 2; }
command -v curl >/dev/null || { echo "deny-list.sh: curl is required" >&2; exit 2; }
[ -r "$KEY" ] || { echo "deny-list.sh: cannot read the ticket key at $KEY" >&2; exit 2; }

# The relay trims trailing line endings from its key file, so this does too: a
# key that differs by one byte is a key that verifies nothing.
key=$(tr -d '\r\n' <"$KEY")
[ "${#key}" -ge 32 ] || { echo "deny-list.sh: $KEY is not a ticket key (under 32 bytes)" >&2; exit 2; }

exp=$(( $(date +%s) + 300 ))
signed="deny.v1.$KID.$exp"
sig=$(printf %s "$signed" \
  | openssl dgst -sha256 -hmac "$key" -binary \
  | openssl base64 -A \
  | tr '+/' '-_' | tr -d '=')

dir=$(dirname "$OUT")
tmp=$(mktemp "$dir/.deny.XXXXXX")
trap 'rm -f "$tmp"' EXIT

curl -fsS --max-time 20 \
  -H "x-wayfarer-signature: v1.$KID.$sig" \
  "$URL/deny-list?exp=$exp" >"$tmp"

# Nothing but account ids: a body carrying anything else would mean the route
# answered with an error page, and renaming that over the real list would deny
# nobody (or everybody) on the relay. Refuse rather than install it.
sed -e '/^[[:space:]]*$/d' -e '/^#/d' "$tmp" | grep -v -E '^[A-Za-z0-9_-]{1,64}$' >/dev/null 2>&1 && {
  echo "deny-list.sh: the answer is not a list of account ids; leaving $OUT alone" >&2
  exit 1
}

chmod "$MODE" "$tmp"
mv "$tmp" "$OUT"
trap - EXIT
printf 'deny-list.sh: wrote %s (%s accounts)\n' "$OUT" "$(sed -e '/^[[:space:]]*$/d' -e '/^#/d' "$OUT" | wc -l | tr -d ' ')"
