"""Flash any .bin to the ArPlus using arplus-drums' tools/flash.py logic.

    python flash_bin.py <path/to/arplus-drums/tools/flash.py> <firmware.bin> [--wait SECONDS]

Reuses that script's bootloader handshake (USB "arplus-boot", Daisy
bootloader detection, dfu-util download to QSPI 0x90040000) with BINARY
pointed at our image. Needs pyserial and dfu-util, like flash.py itself.
"""

import importlib.util
import os
import sys


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    flash_py, binary = sys.argv[1], os.path.abspath(sys.argv[2])
    wait = float(sys.argv[sys.argv.index("--wait") + 1]) if "--wait" in sys.argv else 0
    spec = importlib.util.spec_from_file_location("arplus_flash", flash_py)
    flash = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(flash)
    flash.BINARY = binary
    if wait:
        print(f"waiting up to {wait:.0f} s for the Daisy bootloader (tap RESET)")
        flash.flash_app(wait_seconds=wait)
    else:
        flash.reach_daisy_bootloader()
        flash.flash_app()


if __name__ == "__main__":
    main()
