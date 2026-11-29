// Turn a firmware for nerves_system_unkernel into what the page serves: the
// disk image without its empty blocks, and a snapshot of the machine at the
// IEx prompt, which the page restores instead of booting.
//
//   node tools/make_image.mjs --host <dir> --out <dir> [options] <firmware.fw>
//
//   --host <dir>   nerves_system_unkernel's priv/host with its Node modules
//                  installed (npm ci): the firmware's
//                  deps/nerves_system_unkernel/priv/host. The SDK there
//                  matches the kernel in the firmware.
//   --out <dir>    where firmware.json and firmware/ go (replaced)
//   --mem <MiB>    the machine's memory (256). A snapshot only resumes on a
//                  machine with the same amount, so the page takes it from
//                  firmware.json.
//   --no-snapshot  only the disk image: the page boots it
//   --settle <s>   wait this long after the warm-up before saving (2)
//   --timeout <s>  give up on the boot after this long (300)
//
// Needs Node.js with JSPI (25 or later) and fwup.
//
// It writes:
//
//   firmware/<id>.data     the disk image's non-zero 4 KiB blocks
//   firmware/<id>.json     where they go (extents.mjs reads it)
//   firmware/<id>.snap.gz  the snapshot, gzip-compressed
//   firmware.json          {image, dataBytes, snapshot, snapshotBytes,
//                           memoryMiB, console, version, slot}
//
// <id> is the start of the data file's SHA-256, so every image has its own
// URLs and can be cached forever.
//
// The snapshot is made here, in Node: fwup writes the firmware to a disk
// image, the machine boots on it, a warm-up is typed at the prompt (it waits
// for the startup guard, uses the KV and the compiler once, has the firmware
// let go of its buttons, and raises so the prompt stays iex(1)>), and the
// machine is saved and stopped. The image then holds the disk exactly as
// the snapshot left it, and that is what gets packed: a snapshot only
// resumes on the disk it was taken with. The console output up to the first
// prompt goes into firmware.json for the page to show after a restore.
// While it boots, this script accepts the connection the page would (see
// below), so that the restored machine finds the page at once.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf("--" + name); if (i < 0) return false; args.splice(i, 1); return true; };
const opt = (name, def) => { const i = args.indexOf("--" + name); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const host = opt("host");
const out = opt("out");
const memoryMiB = Number(opt("mem", "256"));
const settle = Number(opt("settle", "2"));
const timeoutMs = Number(opt("timeout", "300")) * 1000;
const noSnapshot = flag("no-snapshot");
const fw = args[0];
if (!host || !out || !fw) {
  console.error("usage: make_image.mjs --host <priv/host> --out <dir> [--mem MiB] [--no-snapshot] <firmware.fw>");
  process.exit(255);
}
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const from = (file) => import(pathToFileURL(path.resolve(host, file)).href);
const { fwToImage, packImage } = await from("image.mjs");
const { nervesBoot } = await from("nerves-loader.mjs");
const sdk = await from("node_modules/unkernel/dist/node.mjs");

const WARMUP =
  '(fn -> guard = Enum.any?(1..120, fn _ -> :heart.get_callback() == :none or (Process.sleep(500) && false) end); ' +
  'health = {Application.started_applications() |> List.keymember?(:nerves_runtime, 0), ' +
  'Nerves.Runtime.KV.get("nerves_fw_active"), guard}; _ = inspect({1 + 1, [a: 1.0], %{"b" => :c}}); ' +
  // unkernel cannot take a snapshot while a program waits for a GPIO
  // interrupt: the firmware closes its buttons, and the page has it open
  // them again after a restore (nerves-vm.js, options.wake)
  'if Code.ensure_loaded?(WebDemoNerves.Board) and function_exported?(WebDemoNerves.Board, :disarm, 0), do: WebDemoNerves.Board.disarm(); ' +
  'raise "snapshot warm-up: #{inspect(health)}" end).()';

const meta = execFileSync("fwup", ["-m", "-i", fw], { encoding: "utf8" });
const version = /^meta-version="?([^"\n]+)"?$/m.exec(meta)?.[1] ?? null;

const work = fs.mkdtempSync(path.join(os.tmpdir(), "jsnerves-unkernel-"));
const image = path.join(work, "firmware.img");
fwToImage(fw, image);
log(`disk image of ${path.basename(fw)} (version ${version})`);

let snapshot = null, consoleText = "", slot = "a";
if (!noSnapshot) {
  const disk = await sdk.openDisk(image);
  const boot = await nervesBoot(disk);
  slot = boot.slot;
  const vm = await sdk.createKernel({
    ...(boot.kernel ? { kernel: boot.kernel } : {}),
    initrd: null,
    cmdline: boot.cmdline,
    disks: [disk],
    memoryMiB,
    // the page gives the machine an I2C bus, so the snapshot has to have
    // one; nothing is on it here
    i2c: { write: () => false, read: () => null },
  });
  vm.resize(80, 30);
  // Stand in for the page while the machine boots: take the connection of
  // the virtual board (unkernel-hw, port 7101) and say nothing. It looks
  // for the page less and less often while nothing listens, up to every
  // 10 s, and a snapshot would keep that wait: restored, the LEDs would
  // show up seconds late. With a connection that breaks at the restore it
  // connects again at once.
  vm.vsock.listen(7101, (conn) => { conn.readable.pipeTo(new WritableStream()).catch(() => {}); });
  let text = "";
  const decoder = new TextDecoder();
  // everything since boot, not only from now on
  vm.output.pipeTo(new WritableStream({ write: (bytes) => { text += decoder.decode(bytes, { stream: true }); } })).catch(() => {});
  const until = async (test, what) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const m = test(text);
      if (m) return m;
      if (Date.now() > end) {
        await vm.stop();
        throw new Error(`${what}: nothing within ${timeoutMs / 1000} s. The console ends with:\n${text.slice(-2000)}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const prompt = /iex\(1\)> $/;
  await until((s) => prompt.test(s), "boot");
  log("booted to the IEx prompt");
  // what a restore shows: the console up to this prompt
  consoleText = text;
  const mark = text.length;
  vm.write(WARMUP + "\r");
  const health = await until((s) => /snapshot warm-up: \{(true|false), ("\w+"|nil), (true|false)\}/.exec(s.slice(mark)), "warm-up");
  await until((s) => /iex\((\d+)\)> $/.exec(s.slice(mark)), "the prompt after the warm-up");
  if (!/iex\(1\)> $/.test(text)) throw new Error("the warm-up moved the prompt");
  if (health[1] !== "true" || health[2] === "nil" || health[3] !== "true") {
    await vm.stop();
    throw new Error(`the machine is not healthy (nerves_runtime runs, active slot, startup guard done): ${health[0]}`);
  }
  log(`warmed up: ${health[0]}`);
  await new Promise((r) => setTimeout(r, settle * 1000));
  const snap = await vm.snapshot({ stop: true });
  snapshot = zlib.gzipSync(sdk.encodeSnapshot(snap), { level: 9 });
  log(`snapshot: ${(snapshot.length / 1048576).toFixed(1)} MiB gzip-compressed (memory ${memoryMiB} MiB, kernel ${snap.fingerprint})`);
}

fs.rmSync(path.join(out, "firmware"), { recursive: true, force: true });
fs.mkdirSync(path.join(out, "firmware"), { recursive: true });
const tmp = path.join(out, "firmware", "packing");
const { size, dataSize } = packImage(image, tmp);
const index = JSON.parse(fs.readFileSync(tmp + ".json", "utf8"));
const id = index.sha256.slice(0, 16);
const name = `firmware/${id}`;
fs.renameSync(tmp + ".data", path.join(out, name + ".data"));
fs.renameSync(tmp + ".json", path.join(out, name + ".json"));
if (snapshot) fs.writeFileSync(path.join(out, name + ".snap.gz"), snapshot);
const manifest = {
  image: name,
  dataBytes: dataSize,
  diskBytes: size,
  snapshot: snapshot ? name + ".snap.gz" : null,
  snapshotBytes: snapshot ? snapshot.length : 0,
  memoryMiB,
  version,
  slot,
  console: consoleText,
};
fs.writeFileSync(path.join(out, "firmware.json"), JSON.stringify(manifest) + "\n");
fs.rmSync(work, { recursive: true, force: true });
log(`${name}: ${(dataSize / 1048576).toFixed(1)} MiB of a ${(size / 1048576).toFixed(1)} MiB disk`);
process.exit(0);
