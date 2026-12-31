# LensLink

LensLink turns an Android phone into a webcam and microphone for Linux. It sends video up to 4K at 60 fps to a virtual camera at `/dev/video10` and audio to a PipeWire virtual microphone.

## Why LensLink

The free DroidCam app caps video at 480p and adds a watermark. LensLink streams up to 4K at 60 fps and adds no watermark.

- Virtual camera at `/dev/video10` through `v4l2loopback`.
- Virtual microphone through PipeWire, created with `pactl`.
- USB streaming through ADB. LensLink sets up the reverse tunnel itself, which keeps latency low and avoids the TLS certificate warning.
- Zero-install phone camera through the mobile web page. Scan the QR code in the desktop studio.
- Native Android app in `android/` built with CameraX.
- Legacy DroidCam client compatibility for phones running the existing DroidCam app.

## Requirements

- Linux with PipeWire.
- Bun. If `bun --version` fails, install it from https://bun.sh.
- An Android phone with a camera. USB mode needs USB debugging enabled. Wi-Fi mode needs both devices on the same network.

Install the system packages. On CachyOS and Arch Linux:

```fish
sudo pacman -S v4l2loopback-dkms ffmpeg v4l-utils libpulse android-tools
```

On Debian and Ubuntu:

```fish
sudo apt install v4l2loopback-dkms ffmpeg v4l-utils pulseaudio-utils adb
```

## Quick start

```fish
bun install
bun run build:web
./scripts/setup-linux-virtual-cam.sh
./scripts/lenslink.sh
```

`setup-linux-virtual-cam.sh` requires `v4l2loopback`, `ffmpeg`, and `v4l2-ctl`. It warns and continues if either optional tool is missing. The virtual microphone needs `pactl`, and USB streaming needs `adb`.

The script loads the module and checks that `/dev/video10` appears. Pass `--persist` to keep the same options after reboot. This writes `/etc/modules-load.d/lenslink.conf` and `/etc/modprobe.d/lenslink.conf`.

```fish
./scripts/setup-linux-virtual-cam.sh --persist
```

`lenslink.sh` builds `web/desktop` and `web/mobile` when either `dist/` directory is missing, then runs `bun run start`.

- `--build` rebuilds both web apps before starting.
- `--port 4748` sets the HTTP port. The default is 4748.
- `--https-port` sets the HTTPS port for Wi-Fi connections. It defaults to the HTTP port plus one, so HTTP port 4748 gives HTTPS port 4749.

Open http://127.0.0.1:4748 on the desktop. The Studio API at `/api/*` accepts only loopback connections, except for `GET /api/health`.

Phones on the LAN can load `/cam/` and connect to the camera WebSocket at `/ws`. Turn on **Require PIN** in Studio to check a pairing PIN when a camera connects.

## Connect a phone

### USB ADB

USB ADB keeps video traffic on the cable. It has the lowest latency and avoids the TLS certificate warning.

1. Enable Developer options on the phone, then turn on USB debugging.
2. Connect the phone with a USB cable.
3. Accept the RSA debugging prompt on the phone.
4. Run `adb devices` and check that the phone is listed as `device`.
5. Start LensLink and open the USB URL shown in the desktop studio on the phone.

LensLink runs `adb reverse` for connected devices, so the phone reaches the local server through USB. If `adb devices` shows `unauthorized`, replug the cable and accept the prompt. If it shows `offline`, run `adb kill-server` and then `adb start-server`.

### Wi-Fi QR code

1. Connect the phone and PC to the same network.
2. Start LensLink and open the desktop studio.
3. Scan the QR code with the phone camera.
4. Open the link, accept the certificate warning once, and allow camera and microphone access.

Mobile browsers only allow camera and microphone access on HTTPS pages or localhost. The QR code opens the HTTPS address. USB mode opens localhost on the phone through the ADB tunnel, so it skips the warning.

### Native Android app

The `android/` directory holds a native Android app built with CameraX. Open `android/` in Android Studio, build the app, and install it on the phone. The app connects over USB ADB or Wi-Fi with the address and pairing PIN shown in the desktop studio.

### Existing DroidCam phone app

LensLink keeps legacy DroidCam client compatibility. Install and start the existing DroidCam app on the phone, then add the phone as a DroidCam source in the desktop studio with the phone's IP address and port 4747. Keep both devices on the same Wi-Fi network.

## Troubleshooting

### /dev/video10 is missing

Run `v4l2-ctl --list-devices` and `lsmod | grep v4l2loopback`. Then check these items:

- If `v4l2loopback` is not loaded, rerun `./scripts/setup-linux-virtual-cam.sh`.
- If the module is loaded without `/dev/video10`, close apps that use the virtual camera and reload the module with the LensLink options:

```fish
sudo modprobe -r v4l2loopback
sudo modprobe v4l2loopback devices=1 video_nr=10 card_label="LensLink Camera" exclusive_caps=1
```

- If another loopback device uses video number 10, stop it or remove it. LensLink expects `/dev/video10`.
- If the module fails to load at boot, run `./scripts/setup-linux-virtual-cam.sh --persist` and inspect `/etc/modules-load.d/lenslink.conf` and `/etc/modprobe.d/lenslink.conf`.
- Secure Boot can reject unsigned DKMS modules. Sign the module or turn off Secure Boot, then rerun the setup script.

Select the camera named `LensLink Camera` in OBS, the browser, or the call app.

### PipeWire virtual microphone is missing

`pactl` creates the virtual microphone on PipeWire's PulseAudio server. Check each step:

1. Run `pactl info`. It should succeed and name PipeWire as the server.
2. Run `pactl list short sources` while LensLink streams with phone audio enabled. Look for the LensLink source.
3. If `pactl` is missing, install the `libpulse` package on Arch or `pulseaudio-utils` on Debian and Ubuntu. Then check that the user service runs:

```fish
systemctl --user status pipewire-pulse
```

4. If the source is still missing, restart the audio server and LensLink:

```fish
systemctl --user restart pipewire-pulse
```

Select the LensLink microphone in the input settings of OBS, the browser, or the call app.

### Self-signed HTTPS certificate warning

LensLink creates a self-signed certificate in `.certs/` for Wi-Fi connections. The first visit on the phone shows a privacy warning. Tap Advanced, then Proceed, and the mobile page loads.

- Use USB ADB to avoid the warning. The USB tunnel opens the server at localhost on the phone.
- Check that the phone URL starts with `https://`. Plain HTTP on a LAN address blocks camera and microphone access in mobile browsers.
- Open http://127.0.0.1:4748 on the desktop to skip the warning there.
