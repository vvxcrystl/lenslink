#!/usr/bin/env bash
# Prepare the LensLink virtual camera on Linux using v4l2loopback.
set -euo pipefail

VIDEO_NR=10
DEVICE="/dev/video${VIDEO_NR}"
CARD_LABEL="LensLink Camera"
MODULE_OPTIONS="devices=1 video_nr=${VIDEO_NR} card_label=\"${CARD_LABEL}\" exclusive_caps=1"
MODULES_LOAD_FILE="/etc/modules-load.d/lenslink.conf"
MODPROBE_FILE="/etc/modprobe.d/lenslink.conf"
PERSIST=0

usage() {
  cat <<EOF
Usage: ./scripts/setup-linux-virtual-cam.sh [--persist]

Checks the required tools and loads v4l2loopback as ${DEVICE}.
The kernel labels the device "${CARD_LABEL}".

Options:
  --persist   Write ${MODULES_LOAD_FILE} and ${MODPROBE_FILE}
              so the module loads with the same options at boot.
  -h, --help  Show this help.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --persist)
      PERSIST=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

install_hint() {
  if command -v pacman >/dev/null 2>&1; then
    echo "sudo pacman -S v4l2loopback-dkms ffmpeg v4l-utils libpulse android-tools"
  elif command -v apt-get >/dev/null 2>&1; then
    echo "sudo apt install v4l2loopback-dkms ffmpeg v4l-utils pulseaudio-utils adb"
  else
    echo "Install v4l2loopback, ffmpeg, v4l-utils, pactl, and adb with your package manager."
  fi
}

has_v4l2loopback_module() {
  if [[ -d /sys/module/v4l2loopback ]]; then
    return 0
  fi
  if command -v modinfo >/dev/null 2>&1 && modinfo v4l2loopback >/dev/null 2>&1; then
    return 0
  fi
  if command -v lsmod >/dev/null 2>&1; then
    if lsmod | grep '^v4l2loopback ' >/dev/null 2>&1; then
      return 0
    fi
  fi
  return 1
}

missing_required=()
missing_optional=()

if has_v4l2loopback_module; then
  echo "ok: v4l2loopback kernel module found"
else
  echo "missing: v4l2loopback kernel module" >&2
  missing_required+=(v4l2loopback-dkms)
fi

for tool in ffmpeg v4l2-ctl; do
  if command -v "$tool" >/dev/null 2>&1; then
    echo "ok: $tool found"
  else
    echo "missing: $tool" >&2
    missing_required+=("$tool")
  fi
done

for tool in pactl adb; do
  if command -v "$tool" >/dev/null 2>&1; then
    echo "ok: $tool found"
  else
    echo "warning: $tool not found" >&2
    missing_optional+=("$tool")
  fi
done

if (( ${#missing_required[@]} > 0 )); then
  echo "Install the missing packages, then rerun this script." >&2
  echo "Suggested command: $(install_hint)" >&2
  exit 1
fi

if (( ${#missing_optional[@]} > 0 )); then
  echo "warning: missing ${missing_optional[*]}. The virtual microphone needs pactl and USB ADB needs adb." >&2
  echo "Suggested command: $(install_hint)" >&2
fi

run_root() {
  if [[ ${EUID:-$(id -u)} -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    echo "Root or sudo is required to run: $*" >&2
    return 1
  fi
}

write_root_file() {
  local path="$1"
  local content="$2"

  if [[ ${EUID:-$(id -u)} -eq 0 ]]; then
    printf '%s\n' "$content" > "$path"
  elif command -v sudo >/dev/null 2>&1; then
    printf '%s\n' "$content" | sudo tee "$path" >/dev/null
  else
    echo "Root or sudo is required to write $path." >&2
    return 1
  fi
}

if [[ $PERSIST -eq 1 ]]; then
  echo "Writing persistent module configuration with sudo."
  if ! write_root_file "$MODULES_LOAD_FILE" "v4l2loopback"; then
    echo "Failed to write $MODULES_LOAD_FILE." >&2
    exit 1
  fi
  if ! write_root_file "$MODPROBE_FILE" "options v4l2loopback ${MODULE_OPTIONS}"; then
    echo "Failed to write $MODPROBE_FILE." >&2
    exit 1
  fi
  echo "Wrote $MODULES_LOAD_FILE and $MODPROBE_FILE"
fi

module_loaded=0
if [[ -d /sys/module/v4l2loopback ]]; then
  module_loaded=1
fi

if [[ $module_loaded -eq 1 && -e "$DEVICE" ]]; then
  echo "v4l2loopback is already loaded and $DEVICE exists."
else
  if [[ $module_loaded -eq 1 ]]; then
    echo "v4l2loopback is loaded without $DEVICE. Reloading with LensLink options."
    if ! run_root modprobe -r v4l2loopback; then
      echo "Could not unload v4l2loopback. Close programs using it and rerun." >&2
      exit 1
    fi
  fi

  if ! run_root modprobe v4l2loopback devices=1 video_nr=10 card_label="LensLink Camera" exclusive_caps=1; then
    echo "modprobe v4l2loopback failed. Verify the module is installed for kernel $(uname -r)." >&2
    exit 1
  fi
fi

for (( attempt = 0; attempt < 20; attempt++ )); do
  if [[ -e "$DEVICE" ]]; then
    break
  fi
  sleep 0.25
done

if [[ ! -e "$DEVICE" ]]; then
  echo "$DEVICE did not appear after loading v4l2loopback." >&2
  if command -v v4l2-ctl >/dev/null 2>&1; then
    v4l2-ctl --list-devices >&2 || true
  fi
  echo "Another device may already use video number ${VIDEO_NR}, or the module ignored the options." >&2
  exit 1
fi

echo "Virtual camera ready at $DEVICE (${CARD_LABEL})."
if command -v v4l2-ctl >/dev/null 2>&1; then
  v4l2-ctl --list-devices || true
fi
