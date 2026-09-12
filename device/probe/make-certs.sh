#!/usr/bin/env bash
set -euo pipefail

OUTPUT_DIR="${1:-/tmp/beacon-probe-certs}"
PROBE_IP="${2:-$(ipconfig getifaddr en0)}"
PROBE_DNS="${3:-}"

if [[ -n "$PROBE_DNS" ]]; then
  CORRECT_SAN="DNS:$PROBE_DNS"
elif [[ -n "$PROBE_IP" ]]; then
  CORRECT_SAN="IP:$PROBE_IP"
else
  echo "Could not determine the probe certificate identity" >&2
  exit 1
fi

rm -rf "$OUTPUT_DIR"
mkdir -p "$OUTPUT_DIR/newcerts"
touch "$OUTPUT_DIR/index.txt"
printf '1000\n' > "$OUTPUT_DIR/serial"

cat > "$OUTPUT_DIR/ca.cnf" <<EOF
[ ca ]
default_ca = probe_ca

[ probe_ca ]
dir = $OUTPUT_DIR
database = \$dir/index.txt
new_certs_dir = \$dir/newcerts
certificate = \$dir/root.pem
private_key = \$dir/root.key
serial = \$dir/serial
default_md = sha256
policy = probe_policy
copy_extensions = copy
unique_subject = no

[ probe_policy ]
commonName = supplied

[ server_ext ]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = \$ENV::PROBE_SAN
EOF

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$OUTPUT_DIR/root.key" \
  -out "$OUTPUT_DIR/root.pem" \
  -sha256 -days 3650 -subj '/CN=Beacon board probe root' >/dev/null 2>&1

make_leaf() {
  local name="$1" san="$2" start="$3" end="$4"
  PROBE_SAN="$san" openssl req -new -newkey rsa:2048 -nodes \
    -keyout "$OUTPUT_DIR/$name.key" \
    -out "$OUTPUT_DIR/$name.csr" \
    -subj "/CN=$name.beacon-probe" >/dev/null 2>&1
  PROBE_SAN="$san" openssl ca -batch -config "$OUTPUT_DIR/ca.cnf" \
    -extensions server_ext -startdate "$start" -enddate "$end" \
    -in "$OUTPUT_DIR/$name.csr" -out "$OUTPUT_DIR/$name.pem" >/dev/null 2>&1
}

make_leaf valid "$CORRECT_SAN" 20260101000000Z 20360101000000Z
make_leaf wrong 'DNS:wrong.beacon-probe.invalid' 20260101000000Z 20360101000000Z
make_leaf expired "$CORRECT_SAN" 20240101000000Z 20250101000000Z
make_leaf future "$CORRECT_SAN" 20300101000000Z 20310101000000Z

chmod 600 "$OUTPUT_DIR"/*.key
printf 'Generated controlled TLS certificates for %s in %s\n' "$CORRECT_SAN" "$OUTPUT_DIR"
for name in valid wrong expired future; do
  openssl x509 -in "$OUTPUT_DIR/$name.pem" -noout -subject -dates -ext subjectAltName
 done
