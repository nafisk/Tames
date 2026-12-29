"""Installed Settings and writer timing. Use --raw for replay bytes, --self-test to skip the PTY.

Writes and reads are [byte count, monotonic ms] pairs. Only the controller
and native writer clocks are compared. Rows in the trace are one-based.
"""
import base64
from collections import Counter
import json
import re
import select
import sys
import tempfile
import time
import unicodedata
import zlib


# Match complete ECMA-48 sequences (APC/DCS/PM/SOS, OSC, CSI, nF, 2-byte ESC),
# single non-ESC ASCII bytes, or exact UTF-8 code points so truncated escapes
# or multibyte characters cannot silently slip past the end-of-trace check.
TTY_PART = re.compile(
    rb"\x1b(?:"
    rb"[_P^X][^\x1b]*\x1b\\"
    rb"|\][^\x1b\x07]*(?:\x1b\\|\x07)"
    rb"|\[[0-?]*[ -/]*[@-~]"
    rb"|[ -/]+[0-~]"
    rb"|[0-OQ-WYZ\\`-~]"
    rb")"
    rb"|[\x00-\x1a\x1c-\x7f]"
    rb"|[\xc2-\xdf][\x80-\xbf]"
    rb"|[\xe0-\xef][\x80-\xbf]{2}"
    rb"|[\xf0-\xf4][\x80-\xbf]{3}"
)


def kitty(data, active=None, changed_preview=None):
    """Track live Kitty images by ID and content. Only an expected direct RGB24
    replacement (width, height, RGB) earns a payload-byte exemption."""
    live = dict(active) if isinstance(active, dict) else ({None: active} if active is not None else {})
    before = set(live.values())
    uploaded = set()
    actions = Counter()
    chunks = []
    upload = None
    excluded = repeats = deletes = indirect = unexpected = 0
    for body in re.findall(rb"\x1b_G([^\x1b]*)\x1b\\", data):
        header, _, payload = body.partition(b";")
        fields = dict(pair.split("=", 1) for pair in header.decode().split(",") if pair)
        action = fields.get("a") or None
        if chunks:
            assert action is None, "interrupted Kitty upload"
            actions["continuation"] += 1
        else:
            actions[action or "implicit"] += 1
            if action == "d":
                deletes += 1
                scope = fields.get("d", "a")
                if scope == "A":
                    live.clear()
                elif scope == "I" and "i" in fields:
                    live.pop(("i", fields["i"]), None)
                elif scope == "N" and "I" in fields:
                    live.pop(("I", fields["I"]), None)
                continue
            if action not in ("t", "T", "f", None):
                continue
            upload = fields
        chunks.append(payload)
        if fields.get("m") == "1":
            continue
        encoded = b"".join(chunks)
        chunks.clear()
        medium = upload.get("t", "d")
        if medium != "d":
            indirect += 1
            continue
        pixels = base64.b64decode(encoded, validate=True)
        compression = upload.get("o")
        assert compression in (None, "z"), f"unsupported Kitty compression: {compression}"
        if compression == "z":
            decoder = zlib.decompressobj()
            pixels = decoder.decompress(pixels)
            assert decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail, "bad compressed image"
        w, h = int(upload.get("s", 0)), int(upload.get("v", 0))
        fmt = upload.get("f", "32")
        canonical = pixels
        if fmt == "32" and w > 0 and h > 0 and len(pixels) == 4 * w * h and pixels[3::4] == b"\xff" * (w * h):
            rgb = bytearray(3 * w * h)
            rgb[0::3], rgb[1::3], rgb[2::3] = pixels[0::4], pixels[1::4], pixels[2::4]
            canonical = bytes(rgb)
        current = (w, h, canonical)
        if current in before or current in uploaded:
            repeats += 1
        elif (upload.get("a") != "f" and current == changed_preview and
              fmt == "24" and len(pixels) == 3 * w * h):
            excluded += len(encoded)
            changed_preview = None
        else:
            unexpected += 1
        uploaded.add(current)
        if upload.get("a") != "f":
            key = next(((k, upload[k]) for k in ("i", "I") if upload.get(k, "0") != "0"), ("anon", len(live)))
            live[key] = current
    assert not chunks, "unfinished Kitty upload"
    return live, dict(kitty=dict(actions), repeats=repeats, deletes=deletes, indirect=indirect,
                      unexpected=unexpected, excluded=excluded, countedBytes=len(data) - excluded)


class Screen:
    """Replay cursor, erase and scroll operations on a virtual terminal grid."""
    def __init__(self, cols, rows):
        self.cols = cols
        self.grid = [[" "] * cols for _ in range(rows)]
        self.x = self.y = 0
        self.saved = (0, 0)
        self.synced = False
        self.last_char = None
        self.images = {}
        self.pid = None

    def lines(self):
        return ["".join(row).rstrip() for row in self.grid]

    def is_blank(self):
        return not any(cell not in (" ", "") for row in self.grid for cell in row)

    def erase(self, row, left, right):
        if left >= right:
            return False
        cells = self.grid[row]
        had_ink = any(cell != " " for cell in cells[left:right])
        if left > 0 and cells[left] == "":
            cells[left - 1] = " "
        if right < self.cols and cells[right] == "":
            cells[right] = " "
        cells[left:right] = [" "] * (right - left)
        self.touched.add(row + 1)
        return had_ink

    def put(self, ch):
        self.last_char = ch
        if self.x >= self.cols:
            return False
        if unicodedata.category(ch) in ("Mn", "Me", "Cf"):
            if self.x > 0:
                prev = self.x - 1
                if self.grid[self.y][prev] == "" and prev > 0:
                    prev -= 1
                self.grid[self.y][prev] += ch
                self.touched.add(self.y + 1)
            return False
        w = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
        if w == 2 and self.x + 1 >= self.cols:
            return False
        row = self.grid[self.y]
        was_ink = any(cell != " " for cell in row[self.x:self.x + w])
        if row[self.x] == "" and self.x > 0:
            row[self.x - 1] = " "
        if self.x + w < self.cols and row[self.x + w] == "":
            row[self.x + w] = " "
        row[self.x] = ch
        if w == 2:
            row[self.x + 1] = ""
        self.touched.add(self.y + 1)
        self.x += w
        return was_ink and ch == " "

    def apply(self, token):
        erased = False
        if token == b"\x1b7":
            self.saved = self.x, self.y
        elif token == b"\x1b8":
            self.x, self.y = self.saved
        elif token == b"\x1bc":
            self.clears += 1
            self.synced = False
            for y in range(len(self.grid)):
                erased |= self.erase(y, 0, self.cols)
            self.x = self.y = 0
            self.saved = (0, 0)
            self.last_char = None
        elif token.startswith(b"\x1b["):
            args, op = token[2:-1].decode(), chr(token[-1])
            if args.startswith("?") and op in "hl":
                modes = args[1:].split(";")
                if "2026" in modes:
                    self.synced = op == "h"
                self.switches += sum(m in ("47", "1047", "1049") for m in modes)
            elif op in "JK" and re.fullmatch(r"\??[0-9;]*", args):
                n = int((args.lstrip("?").split(";")[0]) or 0)
                if n in (0, 1, 2):
                    if op == "J":
                        full = (n == 2
                                or (n == 0 and self.y == 0 and self.x == 0)
                                or (n == 1 and self.y == len(self.grid) - 1 and self.x >= self.cols - 1))
                        self.clears += full
                        for y in range(len(self.grid)):
                            if (y < self.y and n != 0) or (y > self.y and n != 1):
                                erased |= self.erase(y, 0, self.cols)
                    erased |= self.erase(self.y, self.x if n == 0 else 0,
                                         min(self.cols, self.x + 1) if n == 1 else self.cols)
            elif re.fullmatch("[0-9;]*", args):
                parts = [int(v or 0) for v in args.split(";")]
                n = parts[0]
                col = parts[1] if len(parts) > 1 else 0
                step = n or 1
                if op in "Hf":
                    self.y, self.x = step - 1, (col or 1) - 1
                elif op == "A": self.y -= step
                elif op in "Be": self.y += step
                elif op in "Ca": self.x += step
                elif op == "D": self.x -= step
                elif op == "E": self.y, self.x = self.y + step, 0
                elif op == "F": self.y, self.x = self.y - step, 0
                elif op in "G`": self.x = step - 1
                elif op == "d": self.y = step - 1
                elif op == "s" and not args: self.saved = self.x, self.y
                elif op == "u" and not args: self.x, self.y = self.saved
                elif op == "X":
                    erased = self.erase(self.y, self.x, min(self.cols, self.x + step))
                elif op == "b" and self.last_char is not None:
                    for _ in range(min(step, self.cols)):
                        erased |= self.put(self.last_char)
                elif op == "P" and self.x < self.cols:
                    cut = min(step, self.cols - self.x)
                    row = self.grid[self.y]
                    erased = any(c not in (" ", "") for c in row[self.x:])
                    row[self.x:] = row[self.x + cut:] + [" "] * cut
                    self.touched.add(self.y + 1)
                elif op == "@" and self.x < self.cols:
                    ins = min(step, self.cols - self.x)
                    row = self.grid[self.y]
                    erased = any(c not in (" ", "") for c in row[self.cols - ins:])
                    row[self.x:] = ([" "] * ins + row[self.x:])[:self.cols - self.x]
                    self.touched.add(self.y + 1)
                elif op in "MS":
                    top = 0 if op == "S" else self.y
                    cut = min(step, len(self.grid) - top)
                    if top == 0 and cut == len(self.grid):
                        self.clears += 1
                    erased = any(c not in (" ", "") for r in self.grid[top:] for c in r)
                    self.grid[top:] = self.grid[top + cut:] + [[" "] * self.cols for _ in range(cut)]
                    self.touched.update(range(top + 1, len(self.grid) + 1))
                elif op in "LT":
                    top = 0 if op == "T" else self.y
                    ins = min(step, len(self.grid) - top)
                    if top == 0 and ins == len(self.grid):
                        self.clears += 1
                    erased = any(c not in (" ", "") for r in self.grid[len(self.grid) - ins:] for c in r)
                    self.grid[top:] = ([[" "] * self.cols for _ in range(ins)] + self.grid[top:])[:len(self.grid) - top]
                    self.touched.update(range(top + 1, len(self.grid) + 1))
        elif token == b"\r": self.x = 0
        elif token in (b"\n", b"\x1bD", b"\x1bE"):
            if token == b"\x1bE":
                self.x = 0
            if self.y == len(self.grid) - 1:
                return self.apply(b"\x1b[S")
            self.y += 1
        elif token == b"\x1bM":
            if self.y == 0:
                return self.apply(b"\x1b[T")
            self.y -= 1
        elif token == b"\b": self.x -= 1
        elif token == b"\t": self.x = min(self.cols - 1, (self.x // 8 + 1) * 8)
        elif token[0] >= 32 and token[0] != 0x7F:
            erased = self.put(token.decode("utf-8"))
        self.y = min(len(self.grid) - 1, max(0, self.y))
        self.x = min(self.cols, max(0, self.x))
        return erased

    def frames(self, data, writes):
        # A synchronized update can span writes. A single write can also
        # release multiple synced frames or expose an unsynchronized blank.
        end = offset = 0
        prev_when = None
        multirow = sum(bool(line) for line in self.lines()) > 1
        part = TTY_PART.match(data)
        for count, when in writes:
            assert count > 0, "non-positive write byte count"
            assert prev_when is None or when >= prev_when, "non-monotonic writer clock"
            prev_when = when
            end += count
            while part and part.end() <= end:
                synced = self.synced
                erased = self.apply(part[0])
                empty = erased and self.is_blank()
                if empty and synced and multirow and not self.clears:
                    self.clears += 1
                offset = part.end()
                part = TTY_PART.match(data, offset)
                if synced != self.synced or (empty and not self.synced):
                    yield when, self.lines(), True
            yield when, self.lines(), not self.synced
        assert offset == end == len(data) and not self.synced, "incomplete writer trace"

    def trace(self, data, writes, viewPid, row, label, value, keyMs=None, changed_preview=None, meter=None, size=None, **_):
        assert isinstance(viewPid, int) and viewPid > 0, "invalid view pid"
        assert 1 <= row <= len(self.grid), "row out of range"
        before = self.lines()
        self.clears = self.switches = 0
        self.touched = set()
        self.images, images = kitty(data, self.images, changed_preview)
        blank = not any(before)
        blanks = 0
        painted = None
        expected = " ".join(x for x in (label, meter, value) if x).split()

        def matches(line):
            # The Blocks preview caption can share a row without the help divider.
            if size:
                line = line.removesuffix(f"240×160 → {size} · Blocks")
                line = re.sub(r"(?:Fit|Fill|Integer) · (?:Sharp|Fast|Blocks)(?: · Smooth)?$", "", line)
            return line.partition("┆")[0].strip().removeprefix("▸").split() == expected

        for when, lines, visible in self.frames(data, writes):
            # Inside synchronized mode (?2026h) the terminal buffers updates
            # until ?2026l, so neither blank frames nor painted rows are visible yet.
            if visible:
                empty = not any(lines)
                blanks += empty and not blank
                blank = empty
                line = lines[row - 1]
                matched = line != before[row - 1] and matches(line)
                if matched:
                    if painted is None and (keyMs is None or when >= keyMs):
                        painted = when
                else:
                    painted = None
        lines = self.lines()
        final = lines[row - 1]
        assert matches(final), (label, value, final)
        assert painted is not None and (keyMs is None or painted >= keyMs), "missing changed-row write"
        restart = self.pid is not None and self.pid != viewPid
        self.pid = viewPid
        return dict(**images, bytes=len(data), clears=self.clears, switches=self.switches, blankFrames=blanks,
                    restart=restart, touchedRows=sorted(self.touched), paintedMs=painted,
                    changedRows=[i + 1 for i, line in enumerate(lines) if line != before[i]],
                    latencyMs=None if keyMs is None else painted - keyMs)


def p95(samples):
    assert samples and all(s["latencyMs"] is not None for s in samples), "missing latency samples"
    values = sorted(s["latencyMs"] for s in samples)
    return values[(95 * len(values) + 99) // 100 - 1]


def violations(samples):
    assert samples, "expected at least one sample"
    found = {k for s in samples for k in ("clears", "switches", "blankFrames", "restart", "repeats", "indirect", "unexpected") if s.get(k)}
    if any(s.get("deletes") or s["kitty"].get("d") for s in samples):
        found.add("delete")
    if any(s["countedBytes"] > 8192 for s in samples):
        found.add("bytes")
    if p95(samples) > 50:
        found.add("latency")
    return sorted(found)


def self_test():
    screen = Screen(40, 4)
    initial = b"\x1b[2;3HScreen size   < Fit >"
    screen.trace(initial, [(len(initial), 1)], 7, 2, "Screen size", "< Fit >")
    # An unrelated write contains the answer on the wrong row. The value
    # then arrives as a partial patch. A later footer must not inflate it.
    parts = [b"\x1b[3;1H< Fill >", b"\x1b[2;21", b"Hll >", b"\x1b[4;1HEsc"]
    writes = [(len(part), ms) for part, ms in zip(parts, (11, 13, 17, 200))]
    fast = screen.trace(b"".join(parts), writes, 7, 2, "Screen size", "< Fill >", 10)
    assert not violations([fast]) and fast["latencyMs"] == 7 and fast["changedRows"] == [2, 3, 4]

    # Erasing only the occupied rows without ?2026h creates a blank frame
    # without a full-screen CSI 2J clear, and a 100 ms gap trips latency.
    erase_rows = b"\x1b[2;1H\x1b[2K\x1b[3;1H\x1b[2K\x1b[4;1H\x1b[2K"
    slow = screen.trace(erase_rows + initial, [(len(erase_rows), 301), (len(initial), 400)],
                        7, 2, "Screen size", "< Fit >", 300)
    assert violations([slow]) == ["blankFrames", "latency"] and slow["latencyMs"] == 100
    assert not violations([fast] * 19 + [dict(fast, latencyMs=100, countedBytes=8192)])
    assert violations([dict(fast, latencyMs=50, countedBytes=8193)]) == ["bytes"]

    # Synchronized updates hold visibility until ?2026l releases the frame.
    sync = b"\x1b[?2026h\x1b[2;1H\x1b[2K"
    redraw = b"\x1b[2;3HScreen size   < Fill >\x1b[?2026l"
    release = b"\x1b[?2026l"
    writes = [(len(sync), 401), (len(redraw) - len(release), 402), (len(release), 403)]
    same = screen.trace(sync + redraw, writes, 7, 2, "Screen size", "< Fill >", 400)
    assert not violations([same]) and same["changedRows"] == [2] and same["paintedMs"] == 403

    # A 100 ms stall before ?2026l must fail latency even if row bytes arrived early.
    fit_clean = initial + b" "
    delayed_release = screen.trace(
        b"\x1b[?2026h" + fit_clean + release,
        [(8 + len(fit_clean), 411), (len(release), 515)],
        7, 2, "Screen size", "< Fit >", 410,
    )
    assert delayed_release["paintedMs"] == 515 and violations([delayed_release]) == ["latency"]

    # Two synced updates in one write where the first leaves the screen blank.
    combined = sync + b"\x1b[?2026l\x1b[?2026h" + redraw
    flash = screen.trace(combined, [(len(combined), 520)], 7, 2, "Screen size", "< Fill >", 519)
    assert violations([flash]) == ["blankFrames"]

    # Shortening "< Fill >" to "< Fit >" without clearing the trailing cell leaves "< Fit >>" and must fail.
    short_screen = Screen(40, 4)
    fill_line = b"\x1b[2;3HScreen size   < Fill >"
    short_screen.trace(fill_line, [(len(fill_line), 1)], 7, 2, "Screen size", "< Fill >")
    try:
        short_screen.trace(initial, [(len(initial), 2)], 7, 2, "Screen size", "< Fit >", 1)
    except AssertionError:
        pass
    else:
        raise AssertionError("accepted un-erased trailing cell on shortened row")

    # The expected value can be a complete token and still have stale text.
    stale = initial + b" r >"
    short_screen.trace(fill_line, [(len(fill_line), 3)], 7, 2, "Screen size", "< Fill >")
    try:
        short_screen.trace(stale, [(len(stale), 4)], 7, 2, "Screen size", "< Fit >", 3)
    except AssertionError:
        pass
    else:
        raise AssertionError("accepted stale tokens after new value")

    # Unsynchronized blank + redraw in a single write must still catch blankFrames.
    unsync_single = b"\x1b[2;1H\x1b[2K" + initial
    single_blank = screen.trace(unsync_single, [(len(unsync_single), 525)], 7, 2, "Screen size", "< Fit >", 524)
    assert violations([single_blank]) == ["blankFrames"]

    # Single-write CSI 2J + alt-screen switch + Kitty delete + PID change.
    bad = b"\x1b[2J\x1b[?1049l\x1b[?1049h\x1b_Ga=d,d=A\x1b\\" + b"\x1b[2;3HScreen size   < Fill >"
    result = screen.trace(bad, [(len(bad), 530)], 8, 2, "Screen size", "< Fill >", 529)
    assert result["switches"] == 2 and result["clears"] == 1
    assert violations([result]) == ["blankFrames", "clears", "delete", "restart", "switches"]

    # Full-clear variants even inside synchronized mode: H+0J, ?2J, RIS, scroll-all.
    for seq, expected_val in (
        (b"\x1b[?2026h\x1b[H\x1b[J" + initial + release, "< Fit >"),
        (b"\x1b[?2026h\x1b[?2J\x1b[2;3HScreen size   < Fill >" + release, "< Fill >"),
        (b"\x1bc" + initial, "< Fit >"),
        (b"\x1b[?2026h\x1b[4S\x1b[2;3HScreen size   < Fill >" + release, "< Fill >"),
    ):
        cleared = screen.trace(seq, [(len(seq), 540)], 8, 2, "Screen size", expected_val, 539)
        assert cleared["clears"] == 1 and "clears" in violations([cleared])

    # Legacy alt-screen modes (47, 1047) and combined private mode lists.
    combo = b"\x1b[?1047;2026h" + fit_clean + b"\x1b[?1047;2026l"
    switched = screen.trace(combo, [(len(combo), 550)], 8, 2, "Screen size", "< Fit >", 549)
    assert switched["switches"] == 2 and "switches" in violations([switched])

    # Token boundary: "0%" must not falsely match "10%" when only the meter updates first.
    vol_screen = Screen(40, 3)
    vol_open = b"\x1b[2;2HGame volume   \xe2\x96\x88\xe2\x96\x91 10%"
    vol_screen.trace(vol_open, [(len(vol_open), 1)], 9, 2, "Game volume", "10%", meter="█░")
    bar_only = b"\x1b[2;16H\xe2\x96\x91"
    val_patch = b"\x1b[2;19H 0%"
    vol_edit = vol_screen.trace(
        bar_only + val_patch, [(len(bar_only), 12), (len(val_patch), 120)],
        9, 2, "Game volume", "0%", 10, meter="░░",
    )
    assert vol_edit["paintedMs"] == 120 and violations([vol_edit]) == ["latency"]

    # Flickering row: matches early, cleared mid-edit, repainted after stall.
    f1, f2, f3 = b"\x1b[2;19H10%", b"\x1b[2;19H   ", b"\x1b[2;19H10%"
    flicker = vol_screen.trace(
        f1 + f2 + f3, [(len(f1), 210), (len(f2), 215), (len(f3), 320)],
        9, 2, "Game volume", "10%", 200, meter="░░",
    )
    assert flicker["paintedMs"] == 320 and violations([flicker]) == ["latency"]

    late_meter = b"\x1b[2;16H\xe2\x96\x88"
    stalled = vol_screen.trace(val_patch + late_meter, [(len(val_patch), 400), (len(late_meter), 510)],
                               9, 2, "Game volume", "0%", 390, meter="█░")
    assert stalled["latencyMs"] == 120

    # A wipe starting below the empty top margin still clears the whole menu.
    for wipe in (b"\x1b[2;1H\x1b[J", erase_rows, b"\x1b[4;1H\n\n\n\n"):
        probe = Screen(40, 4)
        menu = initial + b"\x1b[3;3HBack"
        probe.trace(menu, [(len(menu), 1)], 7, 2, "Screen size", "< Fit >")
        reset = b"\x1b[?2026h" + wipe + fill_line + release
        report = probe.trace(reset, [(len(reset), 10)], 7, 2, "Screen size", "< Fill >", 2)
        assert violations([report]) == ["clears"]

    early = fit_clean + b"\x1b[?2026h"
    report = probe.trace(early + release, [(len(early), 20), (len(release), 200)],
                         7, 2, "Screen size", "< Fit >", 12)
    assert report["paintedMs"] == 20

    # VT robustness: nF escape \x1b(B, DEL 0x7f, CSI b REP, wide char do not corrupt row.
    vt = Screen(40, 3)
    vt_seq = b"\x1b(B\x7f\x1b[2;2HScreen size \x1b[2b< Fit >"
    vt.trace(vt_seq, [(len(vt_seq), 1)], 10, 2, "Screen size", "< Fit >")
    assert vt.lines()[1] == " Screen size   < Fit >"

    def packet(header, payload=b""):
        return b"\x1b_G" + header + (b";" + payload if payload else b"") + b"\x1b\\"

    rgb_a = (2, 1, b"abcdef")
    rgb_b = (2, 1, b"ghijkl")
    cmd_a = b"i=2,f=24,s=2,v=1"
    start = packet(b"a=t," + cmd_a + b",m=1", b"YWJj")
    upload = start + packet(b"m=0", b"ZGVm")
    live, good = kitty(upload, None, rgb_a)
    assert live == {("i", "2"): rgb_a} and good["countedBytes"] == len(upload) - 8
    assert good["kitty"] == {"t": 1, "continuation": 1}
    assert not violations([{**fast, **good}])

    # Resends via a=t, a=T, a=f, omitted action, zlib, and opaque f=32 RGBA all count.
    rgba_a = b"abc\xffdef\xff"
    repeat_all = (
        upload
        + packet(b"a=T," + cmd_a, b"YWJjZGVm")
        + packet(b"i=3,o=z,f=24,s=2,v=1", base64.b64encode(zlib.compress(rgb_a[2])))
        + packet(b"a=f,i=4,f=32,s=2,v=1", base64.b64encode(rgba_a))
    )
    _, bad_img = kitty(repeat_all, live, rgb_a)
    assert bad_img["repeats"] == 4 and bad_img["excluded"] == 0 and bad_img["kitty"]["implicit"] == 1
    assert violations([{**fast, **bad_img}]) == ["repeats"]

    # Multi-image tracking: resending an earlier live image is detected even after a second image.
    live2, second = kitty(packet(b"a=t,i=5,f=24,s=2,v=1", b"Z2hpamts"), live, rgb_b)
    assert second["repeats"] == 0 and second["excluded"] == 8
    _, resent_first = kitty(packet(b"i=6,f=24,s=2,v=1", b"YWJjZGVm"), live2)
    assert resent_first["repeats"] == 1 and violations([{**fast, **resent_first}]) == ["repeats"]

    # Overwriting or freeing (d=I) an image allows legitimate toggle back later as changed_preview.
    live_b, swap_b = kitty(packet(b"a=t,i=2,f=24,s=2,v=1", b"Z2hpamts"), live, rgb_b)
    assert swap_b["repeats"] == 0 and swap_b["excluded"] == 8
    _, swap_a = kitty(packet(b"a=t,i=2,f=24,s=2,v=1", b"YWJjZGVm"), live_b, rgb_a)
    assert swap_a["repeats"] == 0 and swap_a["excluded"] == 8

    # Non-direct transmission (t=f / t=t) cannot bypass detection or earn byte exemption.
    _, indirect = kitty(packet(b"a=t,t=t,i=7,f=24,s=2,v=1", base64.b64encode(b"/tmp/x")), live, rgb_b)
    assert indirect["indirect"] == 1 and indirect["excluded"] == 0
    assert violations([{**fast, **indirect}]) == ["indirect"]

    # Bare a=d (omitted d= defaults to d=a) is caught as delete.
    _, bare_del = kitty(packet(b"a=d"), live)
    assert bare_del["deletes"] == 1 and violations([{**fast, **bare_del}]) == ["delete"]

    # Unknown changed image without changed_preview is neither exempted nor called a repeat.
    _, unknown = kitty(packet(cmd_a, b"Z2hpamts"), live)
    assert unknown["excluded"] == 0 and unknown["repeats"] == 0
    assert violations([{**fast, **unknown}]) == ["unexpected"]
    for prefix in (b"I=1,", b"i=0,", b""):
        a = packet(prefix + b"f=24,s=2,v=1", b"YWJjZGVm")
        b = packet(b"I=2,f=24,s=2,v=1", b"Z2hpamts")
        images, _ = kitty(a + b)
        assert kitty(a, images)[1]["repeats"] == 1
    animated, stats = kitty(packet(b"a=f," + cmd_a, b"Z2hpamts"), live, rgb_b)
    assert animated == live and stats["unexpected"] and not stats["excluded"]
    junk = base64.b64encode(zlib.compress(rgb_b[2]) + b"x" * 9000)
    try:
        kitty(packet(b"o=z," + cmd_a, junk), live, rgb_b)
    except AssertionError:
        pass
    else:
        raise AssertionError("ignored bytes after a compressed preview")

    # Reject missing row, truncated escapes/APC/UTF-8, bad byte counts and non-monotonic clocks.
    for data, bad_writes in (
        (b"\x1b[3;1Hother row", [(15, 600)]),
        (initial, [(len(initial) - 1, 600)]),
        (initial + b"\x1b[2;", [(len(initial) + 4, 600)]),
        (initial + b"\x1b_Ga=d", [(len(initial) + 6, 600)]),
        (initial + b"\x1b", [(len(initial) + 1, 600)]),
        (initial + b"\xe2\x96", [(len(initial) + 2, 600)]),
        (initial, [(4, 602), (len(initial) - 4, 601)]),
        (initial, [(0, 600), (len(initial), 601)]),
    ):
        probe = Screen(40, 4)
        probe.trace(initial, [(len(initial), 1)], 8, 2, "Screen size", "< Fit >")
        try:
            probe.trace(data, bad_writes, 8, 2, "Screen size", "< Fit >", 550)
        except AssertionError:
            continue
        raise AssertionError(("accepted invalid trace", data, bad_writes))


def capture(tty, screen, key):
    """Drain fd 1 while waiting for the side channel, then match byte totals."""
    reads = []
    start = len(tty.output)
    sent = time.monotonic_ns() / 1e6
    if key:
        tty.key(key)
    report = None
    deadline = time.monotonic() + 8
    while not report or len(tty.output) < report["totalBytes"]:
        if time.monotonic() >= deadline:
            raise AssertionError(("settings trace timeout", key, len(tty.output), report))
        fds = [tty.master] + ([tty.child.stderr] if report is None else [])
        ready = select.select(fds, [], [], 0.1)[0]
        if report is None and tty.child.stderr in ready:
            line = tty.child.stderr.readline()
            if not line.startswith(b"{"):
                rest = tty.child.stderr.read(4096) if tty.child.poll() is not None else b""
                raise AssertionError(("unexpected settings stderr", key, tty.child.poll(),
                                      (line + rest).decode("utf-8", "replace")))
            report = json.loads(line)
        if tty.master in ready:
            before = len(tty.output)
            try:
                tty.read(0)
            except OSError:
                if tty.child.poll() is not None:
                    break
                raise
            added = len(tty.output) - before
            if added:
                reads.append((added, time.monotonic_ns() / 1e6))
            elif tty.child.poll() is not None:
                break
        if not ready and tty.child.poll() is not None and (not report or len(tty.output) < report["totalBytes"]):
            break
    if not report:
        rest = tty.child.stderr.read(4096) if tty.child.poll() is not None else b""
        raise AssertionError(("settings child exited before report", key, tty.child.poll(),
                              rest.decode("utf-8", "replace")))
    assert len(tty.output) == report["totalBytes"], (key, len(tty.output), report["totalBytes"])
    data = bytes(tty.output[start:])
    report.update(screen.trace(data, **report))
    report.update(sentMs=sent if key else None, reads=reads)
    if "--raw" in sys.argv:
        report["rawBase64"] = base64.b64encode(data).decode()
    print(json.dumps(report), flush=True)
    return report


def baseline(home, graphics):
    from candidate import Terminal, environment
    env = environment(home)
    env["NODE_NO_WARNINGS"] = "1"
    args = ["--experimental-ffi", "tests/fixtures/presentation.mjs", env["TAMES_HOME"]]
    size = (120, 36)
    with Terminal(env, args, executable="node", graphics=graphics, size=size) as tty:
        screen = Screen(*size)
        first = capture(tty, screen, None)
        assert first["mode"] == ("kitty" if graphics else "blocks")
        assert bool(screen.images) == graphics and first["requested"] == "fit"
        edits = []
        for key, expected in [("right", "fill"), ("left", "fit")] * 5:
            edit = capture(tty, screen, key)
            assert edit["key"] == key and edit["requested"] == expected and not edit["stallMs"]
            assert edit["value"] == "< " + expected.capitalize() + " >"
            edits.append(edit)
        stalled = capture(tty, screen, "enter")
        assert stalled["stallMs"] == 100 and stalled["requested"] == "fill" and stalled["value"] == "< Fill >"
        assert stalled["latencyMs"] >= 100 and "latency" in violations([stalled])
        tty.key("q")
        tty.exit()
        print(json.dumps(dict(baseline=first["mode"], field=first["label"], samples=len(edits),
                              p95Ms=p95(edits), observedViolations=violations(edits), stalledMs=stalled["latencyMs"])))


def measured_settings(home, graphics):
    from candidate import Terminal, environment
    from pathlib import Path
    env = environment(home)
    env["NODE_NO_WARNINGS"] = "1"
    args = ["--experimental-ffi", "tests/fixtures/presentation.mjs", env["TAMES_HOME"], "candidate"]
    size = (120, 36)
    mode = "kitty" if graphics else "blocks"
    rows = [
        ("appearance", None, None),
        ("menuSize", None, None),
        ("volume", 60, 70),
        ("muted", False, True),
        ("menuAudio", True, False),
        ("menuMusic", True, False),
        ("reducedMotion", False, True),
        ("controls", None, None),
        ("speedMode", "hold", "toggle"),
        ("muteFastForward", False, True),
        ("layout", "fit", "fill"),
        ("video", "sharp", "fast"),
        ("smooth", False, True),
        ("statusRow", True, False),
    ]
    editable = sum(1 for _, default, _ in rows if default is not None)
    with Terminal(env, args, executable="node", graphics=graphics, size=size) as tty:
        screen = Screen(*size)
        first = capture(tty, screen, None)
        images = screen.images
        assert bool(images) == graphics
        edits, moves = [], []
        # The 46-column menu starts at column 11 in this pane. The preview
        # caption may share a row with the reserved two-line note.
        note_row = next(i for i, line in enumerate(screen.lines()) if first["note"] in line[10:56])
        for index, (field, default, changed) in enumerate(rows):
            keys = ["down" if index else "open"] + ([] if default is None else ["right", "left"] * 5)
            for key in keys:
                sample = first if key == "open" else capture(tty, screen, key)
                assert (sample["mode"], sample["key"], sample["field"]) == (mode, key, field)
                assert screen.images == images and (graphics or key == "open" or not sample["kitty"])
                if key in ("open", "down"):
                    row = sample["row"]
                    if key == "down":
                        moves.append(sample)
                if default is not None:
                    requested = changed if key == "right" else default
                    assert sample["requested"] == requested, (field, key, sample["requested"])
                    if field == "volume":
                        value = f"{requested}%"
                    elif isinstance(requested, bool):
                        value = "On" if requested else "Off"
                    else:
                        value = f"< {requested.capitalize()} >"
                    assert sample["value"] == value, (field, key, sample["value"])
                    if key not in ("open", "down"):
                        assert sample["row"] == row, (field, row, sample["row"])
                        assert sample["stallMs"] == (0 if edits else 100)
                        if not edits:
                            # A single blocked paint can slip below the mode's p95.
                            assert sample["latencyMs"] < sample["stallMs"], sample["latencyMs"]
                        edits.append(sample)

                lines = screen.lines()
                assert not any("Reload settings" in line for line in lines)
                note = " ".join(" ".join(line[10:56] for line in lines[note_row:note_row + 2]).split())
                assert note == sample["note"], (field, note, sample["note"])
                assert sample["size"] and sample["size"] not in note, (field, note)
                if field == "layout":
                    # 8 x 16 pixels per cell with one status row reserved.
                    sizes = ("840×560", "960×560") if graphics else ("105×35 cells", "120×35 cells")
                    assert sample["size"] == sizes[requested == "fill"], (mode, requested, sample["size"])
                if default is not None:
                    renderer = requested if field == "video" else "sharp"
                    assert sample["requestedRenderer"] == renderer
                    assert sample["renderer"] == (renderer.capitalize() if graphics else "Blocks")
                    effective = requested
                    if not graphics and field == "video":
                        effective = "blocks"
                    if not graphics and field == "smooth":
                        effective = False
                    if field != "statusRow":
                        assert sample["effective"] == effective, (field, sample["effective"], effective)
                    if sample["effective"] != requested:
                        active = {"blocks": "Blocks", False: "Off", True: "On"}[sample["effective"]]
                        reason = sample["reason"].split(" · ")[0]
                        if field == "video" and sample["effective"] == "blocks" and reason == "Graphics unavailable":
                            assert "text blocks" in note and "graphics are unavailable" in note, (field, note)
                        else:
                            assert reason and note.startswith(f"Active: {active} · {reason}"), (field, note)
        tty.key("q")
        tty.exit()
        saved = json.loads((Path(env["TAMES_HOME"]) / "config.json").read_text())
        assert saved["version"] == 2 and saved["overrides"].get("video", "sharp") == "sharp"
        assert not {"menuAudio", "menuMusic", "reducedMotion"}.intersection(saved["overrides"])
        assert len(edits) == 10 * editable
        failures = violations(edits)
        print(json.dumps(dict(settings=mode, samples=len(edits), p95Ms=p95(edits),
                              maxBytes=max(s["countedBytes"] for s in edits),
                              observedViolations=failures)))
        assert not failures, (mode, failures)
        assert not violations(moves), (mode, "down", violations(moves))


def installed(home, graphics):
    from candidate import CONSOLES, Player, environment, expected_systems
    from pathlib import Path
    env = environment(home)
    data = Path(env["TAMES_HOME"])
    for name, key, before, after in (("tames", "right", "Fit", "Fill"),
                                     ("termgba", "left", "Fill", "Fit")):
        with Player(env, ["--menu"], name=name, graphics=graphics, size=(120, 36)) as p:
            p.choose("Settings", "Game picture", f"< {before} >", "Menu sounds", "Controls")
            p.focus("Game picture")
            p.step(key, f"< {after} >", gone=f"< {before} >")
            p.step("esc", "Select console")
            p.quit_home()
        saved = json.loads((data / "config.json").read_bytes())
        assert saved["version"] == 2
        assert saved["overrides"].get("layout", "fit") == after.lower()
        backup = json.loads((data / "config.last-good.json").read_bytes())
        assert backup["version"] == 2 and backup["overrides"] == saved["overrides"]
    with Player(env, ["--menu"], graphics=graphics, size=(90, 36)) as p:
        for system in expected_systems():
            console = ("1 / 1", CONSOLES[system], "━" if graphics else "▸ " + CONSOLES[system], "Ready · 0 games")
            p.choose("Select console", *console)
            p.step("enter", "▸ + Add game", f"Choose a .{system} file.")
            p.step("esc", *console)
            p.step("esc", "▸ Select console", "Settings")
            p.choose("Settings", "Controls")
            p.focus("Controls")
            rows = p.step("enter", "All games on " + system.upper(), "▸ Test controls", "Mute M")
            assert all(key in rows for key in ("Up Up", "Down Down", "Left Left", "Right Right",
                                               "A Z", "B X", "Start Enter", "Select Backspace"))
            shoulders = [row for row in rows if row.startswith(("L ", "R "))]
            assert shoulders == (["L A", "R S"] if system == "gba" else []), rows
            p.step("esc", "Menu sounds")
            p.step("esc", "▸ Select console")
        p.quit_home()
    print(json.dumps(dict(installed="kitty" if graphics else "blocks", field="layout")))


if __name__ == "__main__":
    self_test()
    if "--self-test" not in sys.argv:
        for graphics in (True, False):
            # Only the timing probes need the instrumented view and injected stalls.
            for check in (installed, baseline, measured_settings):
                with tempfile.TemporaryDirectory(prefix="tames settings ") as home:
                    check(home, graphics)
