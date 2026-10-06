# AMYboard target

A native FirmwareDesigner app for the AMYboard (shorepine/tulipcc, ESP32-S3).
It replaces AMY / Tulip on the board: the generated `Patch` runs directly on
the codec.

| | |
|---|---|
| Audio | PCM9211 (ADC, S/PDIF, master clock) and PCM5101A (DAC), 44.1 kHz fixed, ESP32 as I2S slave |
| CV in | ADS1015 (0x48), 2 channels: params (0..5 V spans the range) or triggers (1 V on / 0.5 V re-arm) |
| MIDI | TRS in (UART1, GPIO 21): note-on from C1 (36) fires trigger 0, 1, … with velocity |
| Audio level | graph volts / `fullScaleVolts` (default 5) = full scale; DIP switches 3-4 set the output gain |
| Build | ESP-IDF 5.4.1 (`idfPath` in fd.config.json, default `E:/i`), `fdc build <graph> --target amyboard` |

The board's I2S, PCM9211 and calibration facts come from AMY
(github.com/shorepine/amy, MIT, Copyright (c) 2022 Brian Whitman and Daniel
PW Ellis) and the AMYboard sources in tulipcc (MIT). The specific items are:

- the I2S slave configuration;
- the PCM9211 register sequence;
- the ADS1015 calibration (raw = 20080 + 2003·V).

## Flashing (`fdc flash --target amyboard`)

1. Set `amyboardPort` (e.g. `"COM12"`) in `fd.config.json`.
2. Put the board in its ROM bootloader: hold BOOT, tap RST.
3. Run the flash command. It:
   - reads the **whole 16 MB flash to a backup** in `build/amyboard/`, and
     stops if that fails;
   - writes **only the app** to `ota_0` (0x10000) and clears `otadata`.

The stock bootloader, partition table and the `system` / `vfs` / `drums`
partitions are not touched.

To restore the stock firmware:

- write the stock app back, or the backup:
  `esptool --chip esp32s3 write_flash 0x0 <backup.bin>`;
- or use the full stock image (`amyboard-full-AMYBOARD.bin` at 0x0, which
  erases user files);
- or use the WebSerial upgrader at amyboard.com.

Never write only part of a stock image set onto an erased or unknown board.

## Known pitfalls (from _HYPER_RASP/HARDWARE.md and its recovery notes)

- **Board status:** the unit on the desk has not booted since a partial stock
  reflash on 2026-08-29. Recover it first
  (_HYPER_RASP/docs/amyboard-flash-recovery.md).
- **Clocks:** this app uses 80 MHz flash and PSRAM and runs no code from
  PSRAM. The stock 120 MHz settings are a suspect in that boot failure.
- **Power-on race:** at power-up the PCM9211 can miss I2C writes. Each
  register write is retried.
- **No gate jacks:** gates come from the CV inputs, polled every 2 ms
  (timing ±2 ms). For tight timing, use MIDI.
