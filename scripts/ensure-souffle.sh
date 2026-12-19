#!/usr/bin/env bash
set -euo pipefail

version=2.5
archive_sha256=5d009ad6c74ccec10207d865c059716afac625759bff7c8070e529bd80385067
install_dir="${SOUFFLE_INSTALL_DIR:-$HOME/.local/bin}"
is_64bit() {
  [[ -x "$1" ]] && "$1" --version 2>/dev/null | grep -Eq '64bit Domain|Word size: 64 bits'
}
if is_64bit "$install_dir/souffle"; then
  exit 0
fi
for executable in /usr/local/bin/souffle "$(command -v souffle || true)"; do
  if is_64bit "$executable"; then
    mkdir -p "$install_dir"
    install -m 755 "$executable" "$install_dir/souffle"
    exit 0
  fi
done
sudo apt-get update
sudo apt-get install -y --no-remove build-essential cmake bison flex libfl-dev libffi-dev libsqlite3-dev sqlite3 zlib1g-dev libncurses-dev curl ca-certificates
build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT
archive="$build_dir/souffle-$version.tar.gz"
curl --fail --location --retry 3 "https://github.com/souffle-lang/souffle/archive/refs/tags/$version.tar.gz" -o "$archive"
printf '%s  %s\n' "$archive_sha256" "$archive" | sha256sum -c
tar -xzf "$archive" -C "$build_dir"
cmake -S "$build_dir/souffle-$version" -B "$build_dir/build" \
  -DCMAKE_BUILD_TYPE=Release -DSOUFFLE_DOMAIN_64BIT=ON \
  -DSOUFFLE_BASH_COMPLETION=OFF -DSOUFFLE_SWIG=OFF -DSOUFFLE_ENABLE_TESTING=OFF
cmake --build "$build_dir/build" --target souffle -j "${SOUFFLE_BUILD_JOBS:-2}"
"$build_dir/build/src/souffle" --version
is_64bit "$build_dir/build/src/souffle"
mkdir -p "$install_dir"
install -m 755 "$build_dir/build/src/souffle" "$install_dir/souffle"
"$install_dir/souffle" --version
