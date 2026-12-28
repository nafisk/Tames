"""Exercise the real local installer with only a temporary prefix and generated game."""
from candidate import ROOT, Player, cartridge, environment, offline_audio, record
from pathlib import Path
from tempfile import TemporaryDirectory
import hashlib
import os
import time
import subprocess

with TemporaryDirectory(prefix="tames local ") as tmp:
    home = Path(tmp).resolve()
    prefix = home / "prefix"
    base = prefix / "opt/tames"
    exe = prefix / "bin/tames"
    alias = exe.with_name("termgba")
    env = offline_audio(environment(home))
    game = home / "Example.gba"
    game.write_bytes(cartridge(env, "gba"))
    data = home / "data"
    folder = data / "games/gba" / hashlib.sha256(game.read_bytes()).hexdigest()

    def change(action, error=None, **extra):
        proc = subprocess.run(["node", "scripts/distribution/local.mjs", action], cwd=ROOT,
                              env=dict(os.environ, TAMES_PREFIX=str(prefix), **extra),
                              capture_output=True, text=True, timeout=90)
        if error:
            assert proc.returncode and error in proc.stderr, proc.stderr
        else:
            assert proc.returncode == 0, proc.stderr

    def detach(player):
        player.key("ctrl+d")
        deadline = time.monotonic() + 8
        while player.child.poll() is None and time.monotonic() < deadline:
            player.read()
        assert player.child.wait(timeout=1) == 0, player.errors()

    exe.parent.mkdir(parents=True)
    exe.write_text("unrelated")
    change("install", "Existing launcher")
    assert exe.read_text() == "unrelated"
    exe.unlink()
    change("install")
    first = exe.resolve()
    env["PATH"] = "/usr/bin:/bin"
    with Player(env, [game], executable=exe, cwd=home, size=(120,36)) as p:
        p.expect("Detach")
        p.step("m", "Muted")
        detach(p)
    saved = record(folder)
    assert saved["frameNumber"] > 0 and (folder / "settings.json").is_file()
    before = {f:f.read_bytes() for f in data.rglob("*") if f.is_file()}

    if os.uname().sysname == "Darwin":
        change("install", "Unexpected Node archive checksum", TAMES_NODE_ARCHIVE=str(game))
        assert exe.resolve() == first
    change("install")
    second = exe.resolve()
    assert second != first and (base / "previous/tames").resolve() == first
    change("rollback")
    assert exe.resolve() == first and (base / "previous/tames").resolve() == second
    alias.write_text("unrelated")
    change("uninstall")
    assert alias.read_text() == "unrelated" and not exe.is_symlink()
    assert not first.exists() and not second.exists()
    change("install")
    assert before == {f:f.read_bytes() for f in data.rglob("*") if f.is_file()}
    with Player(env, ["--resume-paused"], executable=exe, cwd=home) as p:
        p.expect("Press a key")
        detach(p)
    resumed = record(folder)
    assert saved["frameNumber"] == resumed["frameNumber"]
    assert saved["payloads"]["frame"]["hash"] == resumed["payloads"]["frame"]["hash"]
    alias.unlink()
    alias.symlink_to(exe)
    change("uninstall")
    assert not alias.is_symlink()
    print("Local install, upgrade, rollback, uninstall and exact resume passed at frame", saved["frameNumber"])
