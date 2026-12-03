# Denkstelle Pi capture client

A Raspberry Pi client for the [device API](../../docs/DEVICE_API.md). Press the button, hear the greeting and beep, speak. Recording stops on a second press, after a few seconds of quiet following speech, or at the project's time limit. The finished WAV goes into a spool folder and uploads in the background, so it survives flaky Wi-Fi and reboots.

It runs on a Pi Zero 2 W with a USB mic, using only Python's standard library and the ALSA tools.

## Desk test (no button, no service)

```bash
sudo apt install alsa-utils            # arecord / aplay
arecord -l                             # find the USB mic, e.g. card 1 → plughw:1,0
python3 denkstelle_device.py --meter --capture-device plughw:1,0    # check levels: talk, whisper, stay quiet

npm run devices -- create <project-slug> "Desk Pi"   # on your dev machine; copy the dk_… key
python3 denkstelle_device.py --url https://… --key dk_… \
  --spool ~/denkstelle-spool --capture-device plughw:1,0 --trigger enter --no-greeting
```

Press Enter to start and Enter again to stop (or just stop talking). Uploads are logged. A recording appears in the project like any other audio source.

## Install as a service

```bash
sudo apt install alsa-utils python3-gpiozero          # + ffplay or mpg123 for MP3/M4A greetings, espeak-ng for spoken text
sudo useradd -r -G audio,gpio denkstelle
sudo mkdir -p /opt/denkstelle /etc/denkstelle /var/spool/denkstelle
sudo cp denkstelle_device.py /opt/denkstelle/
sudo cp env.example /etc/denkstelle/device.env && sudo nano /etc/denkstelle/device.env
sudo chown denkstelle /var/spool/denkstelle && sudo chmod 600 /etc/denkstelle/device.env
sudo cp denkstelle-device.service /etc/systemd/system/
sudo systemctl enable --now denkstelle-device
journalctl -u denkstelle-device -f
```

Wire a momentary button between GPIO17 (pin 11) and GND (pin 9). No resistor is needed because the internal pull-up is used.

## Notes

- **Speaker:** the Zero 2 W has no audio jack. To play the greeting you need a USB sound card or an I2S amp (e.g. MAX98357A). Without one, set `DENKSTELLE_NO_GREETING=1` and print the question on the poster. The beep also needs a speaker, so the client can't signal "recording started" without one; an LED is a possible addition.
- **Whispering:** auto-stop compares the level to the room noise measured in the first 0.5 s after the beep. Whispers may not reach `SPEECH_FACTOR` × that noise floor, so check with `--meter` in the real room and lower the factor if needed. If nothing counts as speech, a recording stopped by silence or time is discarded. A recording stopped with the button is always kept.
- **USB mic gain:** cheap USB mics often have automatic gain that you can't turn off. Set a fixed level with `alsamixer -c 1` where the mic allows it.
- **Consent:** every upload sends `X-Consent: capture_analysis`, which asserts that the speaker was told about recording and analysis. The greeting or a printed notice on the poster has to cover that.
- **Rejected uploads:** files the server refuses permanently (wrong key, closed project, too short) move to `<spool>/rejected/` along with the server's reason. They are never deleted automatically.
- **Offline:** the last good config is cached, so recording keeps working while the network is down, and uploads resume when it's back.
