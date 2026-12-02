# JSNerves

Nerves running in a web page. The machine is
[unkernel](https://github.com/pithings/unkernel): Linux compiled to
WebAssembly, with an aarch64 emulator (kwemu, an interpreter and a JIT to
WebAssembly) that runs the Nerves user space. The BEAM is the ordinary
aarch64 one, with its JIT. The Nerves system is a fork of Steffen Deusch's
[nerves_system_unkernel](https://github.com/SteffenDE/nerves_system_unkernel)
([lawik/nerves_system_unkernel](https://github.com/lawik/nerves_system_unkernel),
which adds an I2C adapter), and the firmware is
[web-demo-nerves](https://github.com/lawik/web-demo-nerves).

This repository is the page side: `nerves-vm.js` runs the machine and
reports what it does as DOM events, `board.js` is the hardware around it
(LEDs, buttons, I2C sensors, firmware updates), `term.js` is a terminal, and
`build_site.sh` turns firmware into a directory to serve.

The browser needs WebAssembly JSPI: Chrome or Edge 137, Firefox 153,
Safari 27, or later. `NervesVM.supported()` says whether it is there.

Measured on a Ryzen 9 5950X in headless Chromium, from localhost: boot to
IEx about 8 s, restored from the snapshot at the prompt in 0.7 s, an update
from the click to the new firmware running in about 10 s. A first visit
downloads about 43 MB.

## Building a site

```sh
./build_site.sh ../web-demo-nerves/deps/nerves_system_unkernel site 1.3.0.fw 1.3.1.fw
```

The first argument is the checkout of the system the firmware was built
with (the firmware project's `deps/nerves_system_unkernel`): its
`priv/host` has the boot loader and names the unkernel SDK that matches the
kernel. The first firmware file is the one in the disk image; with more
files, a delta is made from every one to every other. It needs fwup,
Node.js 24 or later with npm, and for the deltas elixir, xdelta3, zip and
unzip. It writes:

```
index.html              a plain page: terminal, LEDs, buttons
nerves-vm.js            NervesVM
board.js, term.js
nerves-loader.mjs       the boot loader, from the system's priv/host
extents.mjs             the disk image reader, from the same place
unkernel/               the unkernel SDK: web.mjs and its chunks
firmware.json           names the image and the snapshot; the machine's memory
firmware/<id>.json      the disk image: where the data goes
firmware/<id>.data      its non-zero blocks (about 24 MB)
firmware/<id>.snap.gz   the machine at the IEx prompt (about 18 MB)
updates/                fwup deltas between the firmware versions, index.json
VERSION                 what it was built from
```

Serve the directory with any static server and open `index.html`
(`?fresh` drops what an earlier visit wrote to the disk, `?boot` boots even
where there is a snapshot). `<id>` is the start of the data's SHA-256, so
the files in `firmware/` can be cached forever; `firmware.json` and the
scripts need revalidation.

The kernel is in the disk image (a slot per firmware slot), so a firmware
update also updates the kernel. There is no boot loader in the machine: the
page (`nerves-loader.mjs`) reads the Nerves KV, picks the slot, counts boots
of unvalidated firmware and goes back to the other slot when it has had
its one (see Firmware updates).

## JavaScript API

```js
const vm = new NervesVM({ cols: 80, rows: 30 });
const board = NervesBoard.attach(vm);
vm.addEventListener("console", (e) => term.write(e.detail.data));
vm.addEventListener("download", (e) => show(e.detail.percent));
board.addEventListener("led", (e) => light(e.detail.led, e.detail.on));
await vm.start();
```

Options: `manifest` (`"firmware.json"`), `cols`, `rows`, `resetDisk` (drop
the saved disk first), `snapshot` (`false`: always boot), `diskName` (the
IndexedDB overlay's name), `lines` (the firmware's names for the GPIO
chip's lines), `wake` (see Snapshots).

Events are CustomEvents with the payload in `event.detail`:

| Event | Detail | When |
| --- | --- | --- |
| `console` | `{data, replayed}` | console output, a string of byte values for a terminal |
| `line` | `{text, time}` | one console line without escape sequences (also `vm.log`) |
| `stage` | `{stage, label, sinceBoot, slot, restored}` | `loading`, `downloading`, `restoring`, `linux`, `erlang`, `ready`; `reset` on a reboot, `off` at power off. From a snapshot: `ready` with `restored: true` |
| `download` | `{loaded, total, percent, bytesPerSecond, secondsLeft, elapsed, done}` | the disk image, and the snapshot if it is used |
| `snapshot` | `{phase, message}` | `start`, `restored`, or `skipped` / `error` (then it boots) |
| `disk` | `{status}` | `on`: what the machine writes is kept in IndexedDB |
| `reset` | `{}` | the guest rebooted; the next kernel starts in the same page |
| `trial` | `{slot}` | the boot loader starts a slot whose firmware is new and not validated yet |
| `revert` | `{from, to}` | the boot loader went back to slot `to`: the firmware in `from` was not validated |
| `poweroff` | `{status}` | the guest powered off |
| `power` | `{on}` | |
| `gpio` | `{line, name, label, direction, value, input, on}` | a GPIO line changed |
| `error` | `{message}` | |

Methods: `start()`, `write(str)` (type into the console), `setInput(name,
level)` and `press(name, ms)` (drive a GPIO input), `attachI2C(address,
device)` and `detachI2C(address)`, `putFile(path, bytes)` (write a file in
the machine). `vm.kernel` is the unkernel SDK's kernel while the machine
runs (`exec`, `fetch`, `stats`), `vm.transcript` the console so far.

## Board

`board.js` is the demo's hardware, driven by the firmware
(`WebDemoNerves.Board`):

* LEDs: `power` (the machine runs), `ready` (`LED_READY`), `slotA`,
  `slotB` (the firmware slot that runs). `board.leds`, `led` events.
* Buttons: `board.button("BUTTON_1", true)`, `board.press("BUTTON_1")`.
* An FPS sensor at I2C `0x10`: `board.fps.set(59.8)`, `board.fps.measure()`.
* A mailbox at I2C `0x51`, where the firmware says what it runs
  (`board.firmware`: `{active, a, b, valid}`, `firmware` events) and how an
  update goes (`update` events).
* `board.sendUpdate(bytes)` puts a `.fw` file where
  `WebDemoNerves.Update.install()` looks for it.

GPIO: the system's `unkernel-hw` makes a gpio-sim chip in the machine
(`/dev/gpiochip0`, lines `GPIO0` to `GPIO27`) and reports its lines to the
page over vsock (port 7101, one JSON object per line). `nerves-vm.js` turns
that into `gpio` events and `vm.gpio`, with the firmware's names for the
lines (`options.lines`, the same table as the firmware's
`config/target.exs`).

I2C: the machine has a virtio I2C adapter, `/dev/i2c-0`, and the devices on
its bus are the page's. `vm.attachI2C(address, device)` puts one there:
`device.write(bytes)` gets each write and `device.read(length)` answers each
read. `NervesVM.I2CRegisters` is a device with a register pointer. An
address with nothing attached does not acknowledge, so a bus scan in the
firmware finds what is attached.

## Snapshots

`tools/make_image.mjs` (run by `build_site.sh`) makes the snapshot in
Node.js, not in a browser: fwup writes the firmware to a disk image, the
machine boots on it, a warm-up is typed at the IEx prompt, the machine is
saved, and the disk image is packed as the snapshot left it. A snapshot
resumes only on the same kernel build, memory size, devices and disk.

The page restores it only on a disk nothing was written to (a first visit,
or `resetDisk: true`); a disk with changes boots. The console up to the
first prompt is in `firmware.json` and shown again after a restore.

Two things about the machine at the snapshot:

* unkernel cannot take a snapshot while a program waits for a GPIO
  interrupt. The warm-up calls `WebDemoNerves.Board.disarm()`, which closes
  the buttons, and after a restore the page runs `options.wake` in the
  machine (`killall -USR2 beam.smp`), at which the firmware opens them
  again and watches for edges. A machine that boots arms itself.
* While the machine boots in Node, the tool accepts `unkernel-hw`'s
  connection and says nothing. The daemon looks for the page less often
  while nothing listens (up to every 10 s), and a snapshot would keep that
  wait; with a connection that breaks at the restore it connects again at
  once.

## Persistence, reboot and power off

The disk's changes are kept in IndexedDB (database
`kwdisk:jsnerves-unkernel`), so the application partition and the firmware
state survive a reload. A reboot ends the kernel (exit `halt`, code 2);
`nerves-vm.js` emits `reset`, runs the boot loader again and starts a new
kernel in the same page on the same disk. The compiled kernel module is
kept, so a reboot into a slot with the same kernel does not compile it
again. A power off emits `poweroff` and stops.

## Firmware updates

`tools/make_deltas.exs` makes fwup delta files between firmware versions
with fwup_delta (about 20 KB between two versions of the demo) and
`updates/index.json`, which lists them. A page fetches one, hands it to the
machine with `board.sendUpdate(bytes)` and has the firmware apply it
(`WebDemoNerves.Update.install()`): fwup writes the slot that is not
running and the machine reboots into it. `WebDemoNerves.Update.revert()`
goes back.

New firmware runs on trial, and firmware that does not come up is reverted
without anyone asking:

* fwup leaves `upgrade_available=1` in the Nerves KV. The boot loader boots
  such a slot `bootlimit` times (an option of `NervesVM`, 1) and says so:
  a line on the console and a `trial` event.
* The firmware validates itself once all its applications have started
  (`WebDemoNerves.Validator`), which clears `upgrade_available`. Until then
  `board.firmware.valid` is false and `board.firmware.revertIn` counts
  down the seconds it has left.
* Firmware that is not validated after 20 s reboots. The boot loader finds
  a slot that had its boot and is still not validated, and starts the other
  one: a line on the console and a `revert` event, `{from, to}`.

The demo firmware has a version that is broken on purpose to show this
(`v1.4.2-broken`, which never finishes starting).

## Not done

* Networking (unkernel has Wisp in browsers; nothing is wired up).
* Browsers other than Chromium have not been tried.
* The whole disk image is downloaded before the machine starts, although a
  restored machine reads little of it.

## Credits

unkernel is by Pooya Parsa (MIT; its kernel is Linux, GPL-2.0).
nerves_system_unkernel is by Steffen Deusch. `term.js` is from JSLinux by
Fabrice Bellard (MIT).
