#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${1:-1.0.0}"
TARBALL="${ROOT}/dist-release/lenslink-v${VERSION}-linux-x86_64.tar.gz"

if [[ ! -f "${TARBALL}" ]]; then
  echo "Missing ${TARBALL}; rebuild the Linux standalone tarball first." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d /tmp/lenslink-makepkg-XXXXXX)"
trap 'rm -rf "${WORK_DIR}"' EXIT

cp "${ROOT}/packaging/arch/PKGBUILD" "${WORK_DIR}/PKGBUILD"
cp "${ROOT}/packaging/arch/lenslink.desktop" "${WORK_DIR}/lenslink.desktop"
cp "${ROOT}/packaging/arch/lenslink.install" "${WORK_DIR}/lenslink.install"
cp "${ROOT}/web/mobile/src/icon.svg" "${WORK_DIR}/lenslink.svg"
cp "${TARBALL}" "${WORK_DIR}/lenslink-v${VERSION}-linux-x86_64.tar.gz"

(
  cd "${WORK_DIR}"
  PKGEXT=".pkg.tar.zst" makepkg -f --noconfirm
)

PKG_FILE="$(ls -1 "${WORK_DIR}"/lenslink-*.pkg.tar.zst | head -n 1)"
cp "${PKG_FILE}" "${ROOT}/dist-release/"
echo "Built CachyOS/Arch package: ${ROOT}/dist-release/$(basename "${PKG_FILE}")"
