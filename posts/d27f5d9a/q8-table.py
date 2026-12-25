#!/usr/bin/env python3
"""Give a Qwen4 Basalt file the 8-bit n-gram table of a GGUF: python3 q8-table.py OLD.basalt GGUF_WITH_THE_TABLE NEW.basalt

The published NVFP4 file stores this table in 4 bits. It is read from the SSD a few rows at a time, so 8 bits cost disk
space only. Everything else is copied byte for byte (what convert.py --splice --ple-q q8_0 does, which needs the original
40 GB table instead of a GGUF). OLD stays as it is; NEW is read back and compared before it gets its name.
"""
import hashlib, json, mmap, os, shutil, struct, sys, threading, time
from pathlib import Path

HOME = Path.home() / "models/basalt"                              # the engine's own reader and writer: BASALT_DIR, or the one in use, or the newest
ENGINE = os.environ.get("BASALT_DIR") or next((p for p in [HOME / "current", *sorted(HOME.glob("basalt-v*"), reverse=True)] if p.is_dir()), HOME)
sys.path.insert(0, str(Path(ENGINE) / "tools"))
from model_file import ModelFile, ModelWriter  # noqa: E402

TABLE, Q8_0, ROW = "per_layer_token_embd.weight", 8, 136         # a row: 128 values = 4 blocks of (fp16 scale + 32 int8)
MIN_FREE_C = 20 << 30                                            # the WSL disk is a file on C: and can grow
CHUNK = 64 << 20


def gguf_table(path):
    """Offset and shape of the table in the GGUF, and its hash settings when that file has them."""
    size = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
    f = mmap.mmap(os.open(path, os.O_RDONLY), 0, prot=mmap.PROT_READ)
    def u(fmt): return struct.unpack("<" + fmt, f.read(struct.calcsize("<" + fmt)))
    def text(): return f.read(u("Q")[0]).decode()
    def value(t):
        if t == 8: return text()
        if t == 9:
            t, n = u("IQ"); return [value(t) for _ in range(n)]
        return f.read(size[t])
    assert f.read(4) == b"GGUF", f"{path} is no GGUF"
    _, tensors, keys = u("IQQ"); align = 32
    for _ in range(keys):
        k = text(); v = value(u("I")[0])
        if k == "general.alignment": align = int.from_bytes(v, "little")
    found = None
    for _ in range(tensors):
        name = text(); shape = list(u(f"{u('I')[0]}Q")); kind, off = u("IQ")
        if name == TABLE: found = (shape, kind, off)
    assert found, f"{path} has no {TABLE}"
    return found[0], found[1], -(-f.tell() // align) * align + found[2]


def digest(path, off, n):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        f.seek(off)
        while n:
            b = f.read(min(CHUNK, n)); assert b, f"{path}: short read"
            h.update(b); n -= len(b)
        os.posix_fadvise(f.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
    return h.digest()


def main(old, gguf, new):
    old, new = Path(old).resolve(), Path(new)
    assert not new.exists(), f"{new} exists"
    base = ModelFile(str(old), one_file=True); meta = json.loads(base.read("meta")); tensors = meta["tensors"]; t = tensors[TABLE]
    shape, kind, at = gguf_table(gguf); size = shape[1] * ROW
    assert kind == Q8_0 and shape == t["shape"], f"the tables differ: {shape} type {kind}, {t['shape']}"
    assert os.path.getsize(gguf) >= at + size
    record = [c for c in meta["conversions"]["tensors"] if c["name"] == TABLE]; assert len(record) == 1
    start = base.section("gguf")[0]; order = sorted(tensors, key=lambda n: tensors[n]["offset"])
    parts = [(str(gguf), at, size) if n == TABLE else (str(old), start + tensors[n]["offset"], tensors[n]["bytes"]) for n in order]
    total = sum(base.section(s)[1] for s in base.names()) - t["bytes"] + size
    assert shutil.disk_usage(new.parent).free > total + MIN_FREE_C, "not enough disk space"
    part = new.with_name(f".{new.name}.partial"); w = ModelWriter(str(part)); stop = threading.Event(); low = []

    def watch():          # keep the copy out of the file cache (the model next to it needs the RAM) and look at C:
        while not stop.wait(3):
            os.fdatasync(w.f.fileno())
            for p in (part, old, gguf):
                d = os.open(p, os.O_RDONLY); os.posix_fadvise(d, 0, 0, os.POSIX_FADV_DONTNEED); os.close(d)
            free = shutil.disk_usage("/mnt/c").free if os.path.isdir("/mnt/c") else MIN_FREE_C
            print(f"\r写了 {part.stat().st_size / 1e9:.1f} / {total / 1e9:.1f} GB，C 盘剩 {free / 1e9:.0f} GB  ", end="", flush=True)
            if free < MIN_FREE_C: low.append(free); return
    thread = threading.Thread(target=watch); thread.start(); t0 = time.time()

    def guarded(it):
        for x in it:
            assert not low, "C 盘快满了，已停止"
            yield x
    try:
        for s in guarded(base.names()):
            off, n = base.section(s)
            if s == "meta": continue
            if s != "gguf": w.add_file(s, str(old), off, n); continue
            offsets = w.add_parts("gguf", guarded(parts))
        for n, o in zip(order, offsets): tensors[n]["offset"] = o
        t.update(type="Q8_0", type_id=Q8_0, bytes=size)
        record[0].update(src_type="Q8_0", dst_type="Q8_0", method=f"copied from {Path(gguf).name}")
        w.add_bytes("meta", json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode())
        stop.set(); thread.join(); w.f.flush(); os.fsync(w.f.fileno()); w.close()
        print(f"\n写完，{time.time() - t0:.0f} 秒。读回来核对…", flush=True)
        made = ModelFile(str(part), one_file=True); assert set(made.names()) == set(base.names())
        m2 = json.loads(made.read("meta"))["tensors"]; g2 = made.section("gguf")[0]
        for s in made.names():
            if s in ("meta", "gguf"): assert made.verify(s), s
            else:
                assert digest(part, *made.section(s)) == base.sections[s][2], f"section {s} differs from {old.name}"
        for n, (src, o, size_) in zip(order, parts):
            assert digest(part, g2 + m2[n]["offset"], size_) == digest(src, o, size_), f"tensor {n} differs"
        os.link(part, new)
        print(f"核对通过：{len(made.names()) - 2} 个区段和 {len(order) - 1} 个张量与旧文件逐字节一致，表与 GGUF 逐字节一致\n{new}  {new.stat().st_size / 1e9:.1f} GB，共 {time.time() - t0:.0f} 秒")
    finally:
        stop.set(); thread.join(); part.unlink(missing_ok=True)


if __name__ == "__main__":
    if len(sys.argv) != 4: sys.exit(__doc__)
    main(*sys.argv[1:])
