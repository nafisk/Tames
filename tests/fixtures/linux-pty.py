"""Exercise the Linux source build without a display, speaker or personal data."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from candidate import ROOT, Player, cartridge, environment, record


def smoke(home):
    env = environment(home)
    del env["TAMES_HOME"]
    if "LD_LIBRARY_PATH" in os.environ:
        env["LD_LIBRARY_PATH"] = os.environ["LD_LIBRARY_PATH"]
    env.update(SDL_AUDIODRIVER="dummy", XDG_DATA_HOME=str(home / "data"))
    command = ROOT / ".native/bin/tames"
    report = json.loads(subprocess.check_output([command, "doctor", "--json"], env=env, cwd=home))
    assert report["build"]["status"] == "ready", report
    assert report["audio"]["status"] == "available", report

    # Check the live callback rather than inferring playback from a device probe.
    subprocess.run(["node", "--experimental-ffi", "--input-type=module", "-e", """
        import assert from 'node:assert/strict'
        import fs from 'node:fs'
        import {setTimeout as delay} from 'node:timers/promises'
        import {loadCandidateAudio} from './src/systems/audio.mjs'
        import {openPrivate, renameExclusive} from './src/data/files.mjs'
        import {lockUpgrade} from './src/data/lock.mjs'
        const root = process.env.HOME
        const a = lockUpgrade(root, false), b = lockUpgrade(root, false)
        assert.throws(() => lockUpgrade(root, true), {code:'EBUSY'})
        a.close()
        b.close()
        lockUpgrade(root, true).close()
        fs.symlinkSync(root, root + '/alias')
        assert.throws(() => openPrivate(root + '/alias/upgrade.lock', fs.constants.O_RDONLY), {code:'ELOOP'})
        fs.writeFileSync(root + '/one', 'first')
        fs.writeFileSync(root + '/two', 'second')
        assert.throws(() => renameExclusive(root + '/one', root + '/two'))
        assert.equal(fs.readFileSync(root + '/two','utf8'), 'second')
        renameExclusive(root + '/one', root + '/three')
        const {lib, functions:f} = loadCandidateAudio()
        try {
          assert.equal(f.sound_start(2, 65536, 100, 1), 0)
          const pcm = Buffer.alloc(4096 * 4, 1)
          assert.equal(f.sound_submit(pcm, pcm.length), 0)
          const deadline = performance.now() + 2000
          while (!f.sound_first() && performance.now() < deadline) await delay(10)
          assert.ok(f.sound_first(), 'SDL did not consume queued PCM')
        } finally {
          f.sound_close()
          lib.close()
        }
    """], cwd=ROOT, env=env, check=True, timeout=8)

    rom = cartridge(env, "gba")
    game = home / "test.gba"
    game.write_bytes(rom)
    folder = home / "data/tames/games/gba" / hashlib.sha256(rom).hexdigest()
    with Player(env, [game], size=(120, 36)) as player:
        player.expect("Detach")
        player.step("esc", "Resume", "Saves")
        player.key("ctrl+d")
        player.exit()
    saved = record(folder)
    assert saved["frameNumber"] > 0
    with Player(env, ["--resume-paused"], name="termgba") as player:
        player.expect("Press a key")
        player.key("ctrl+d")
        player.exit()
    resumed = record(folder)
    assert saved["frameNumber"] == resumed["frameNumber"]
    assert saved["payloads"]["frame"]["hash"] == resumed["payloads"]["frame"]["hash"]
    print("Linux storage, SDL callback, pause, detach and resume passed at frame", saved["frameNumber"])


if __name__ == "__main__":
    if sys.platform != "linux":
        sys.exit("Run this check on Linux after npm run core.")
    with tempfile.TemporaryDirectory() as tmp:
        smoke(Path(tmp).resolve())
