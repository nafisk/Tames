# Save recovery and ownership

The release candidate from PR #94 was tested on Apple silicon with Node 26.13.0, ABI 3 and state version 11. This pass adds a wake fix to the terminal controller. All cartridges in the tests are generated locally. Each test starts with disposable storage.

## Interruptions

The integrated test stops a child inside a filesystem call in the checkpoint worker. A parent sends SIGKILL before or after each observed write, flush, staging directory creation, index replacement and journal removal. It counts primary index replacements independently of the recovery reader. The worker never has a chance to clean up or report success at the chosen boundary.

| Scenario | Kills | Reopens | Required position |
| --- | ---: | ---: | --- |
| First checkpoint | 64 | 128 | No verified save until publication, then the entire new position |
| Later checkpoint | 50 | 100 | The prior or replacement position with its exact predecessor |
| Undo | 84 | 168 | The old position, the newly protected source, or the committed undo target according to the observed publication |

Each reopen acquires a new game lock. The test resolves any pending journal, verifies the current and fallback bytes, and opens fresh mGBA instances to compare the picture, flash, clock and four more frames of input. A locked slot remains readable. While replacing the fallback index, both index files can legitimately be identical. The test checks the predecessor in the history in that case. These are process crashes. A power failure can have different filesystem effects.

The separate load test interrupts each journal flush twice on both sides. It compares both indexes, undo, pins and the resolution on two restarts. Launch tests repeat missing and broken index cases through the controller. With both indexes lost, only inspection, a copy to a new location and cancellation remain. The tests compare source bytes, reject a mismatched game and check that a cartridge trial can be cancelled before adoption. A confirmed copy accepts a new in-game write and reopens.

## Storage pressure

The integrated worker committed 10,000 consecutive autosaves in 702 seconds. The test uses a fixed 128-byte state and a 256-byte frame with one locked slot. At most four generation directories remained after each commit. The separate staging test observed a fifth directory during a write. Sampling file lengths every 100 saves gave a maximum of 6,308 bytes against the predeclared bound of 870,304 bytes for five payloads and manifests, three index budgets and lock metadata. This measures logical bytes for the synthetic fixture. Filesystem allocation and full GBA states have different sizes. Two fresh workers read the last position and the original locked slot.

On a temporary 64 MiB APFS image the test wrote 65,331,200 filler bytes. The next save failed with ENOSPC. Revision one remained current. After removing the filler, Retry committed frame 39 and two fresh workers reopened it with matching hashes for all four payloads. Fault injection also covers a failed directory flush after a successful rename when the new index already reads back correctly.

## Ownership and controls

The legacy tests exercise two old writers racing to remove stale markers, an old unlink resuming after the new barrier, and live players under either launcher name. The current lock test races separate processes and verifies another game remains accessible. Failed contenders cannot evict the owner.

A failed switch exposed a discrepancy between the runner and keyboard focus. Both now wait for a wake key after recovery. The PTY walkthrough selects a second game, fails the first game's save, tries both Retry and Return to play, and verifies selection, Esc to Pause, Esc to Play, wake on an unbound J and clean detach. A unit test rejects repeated wake keys and consumes the matching release.

## Reproduce

All 472 tests passed, followed by both launcher walkthroughs. The full-volume and long retention runs were separate.

Start with the [candidate prerequisites](candidate.md). Use an isolated home. The APFS check creates and detaches its own small, hidden image with macOS hdiutil. It checks the mount and size before filling it.

```sh
npm test
python3 tests/fixtures/candidate-pty.py
node --experimental-ffi tests/fixtures/full-volume.mjs
TAMES_WORKER_STRESS=1 node --experimental-ffi --test --test-name-pattern='integrated autosave worker' tests/data/storage/retention.test.mjs
```
