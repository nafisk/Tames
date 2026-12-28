"""Exercise both installed launchers from outside the checkout."""
from candidate import ROOT, Terminal, environment, expected_systems, record, text, _record
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import tempfile

def files(root):
    return {str(p.relative_to(root)):p.read_bytes() for p in root.rglob("*") if p.is_file()}

def node(script, env, *args):
    return subprocess.check_output(["node","--experimental-ffi","--input-type=module","-e",script,*args],
                                   cwd=ROOT,env=env,text=True)

def run(env,name,*args,checkout=ROOT):
    result = subprocess.run([checkout/".native"/"bin"/name,*args], cwd=env["HOME"], env=env,
                            text=True,capture_output=True,timeout=8)
    assert result.returncode==0 and not result.stderr, (args,result.stderr[-140:])
    assert "\x1b" not in result.stdout
    return result.stdout

def inspect(env,name,checkout=ROOT,missing=False):
    run(env,name,"--help",checkout=checkout)
    systems=expected_systems()
    config=run(env,name,"config","show",checkout=checkout)
    assert [line for line in config.splitlines() if line.startswith('[')]==[
        '[Shared]', *('['+system.upper()+']' for system in systems)]
    run(env,name,"config","check",checkout=checkout)
    listing=json.loads(run(env,name,"list","--json",checkout=checkout))
    doctor=json.loads(run(env,name,"doctor","--json",checkout=checkout))
    assert listing["version"]==doctor["version"]==1
    assert doctor["build"]["status"]==("missing" if missing else "ready")
    assert list(doctor["builds"])==systems and doctor["builds"]["gba"]==doctor["build"]
    assert all(build["status"]==doctor["build"]["status"] for build in doctor["builds"].values())
    if not missing:
        assert doctor["build"]["abi"]==4
    assert doctor["audio"]["status"] in ("available","no-output")
    assert env["HOME"] not in str(doctor)+str(listing)
    return listing["games"]

def preview_and_demo(env):
    with Terminal(env,["--preview"],name="termgba") as p:
        p.wait("Field")
        p.press("v")
        p.wait("Battle")
        p.resize(40,4)
        p.wait("Enlarge pane")
        p.resize(80,24)
        p.wait("Battle")
        p.key("d")
        p.exit()
    with Terminal(env,["--preview"],graphics=False,releases=False) as p:
        p.wait("Battle")
        p.key("ctrl+d")
        p.exit()
    with Terminal(env,["--test-rom"]) as p:
        p.wait(b"a=t,")
        p.press("ctrl+d")
        p.exit()

def check_missing(tmp,env,path,root):
    folder=Path(tmp)/"without bridge"
    folder.mkdir()
    # A second local installation deliberately omits the native bridge.
    shutil.copytree(ROOT/"src",folder/"src")
    for item in ("terminal.mjs","package.json"):
        shutil.copy2(ROOT/item,folder/item)
    (folder/"node_modules").symlink_to(ROOT/"node_modules")
    (folder/".native").mkdir(mode=0o700)
    (folder/".native"/"bin").mkdir(mode=0o700)
    for tool in ("audio.dylib","audio-probe","tty-probe","legacy-owner"):
        shutil.copy2(ROOT/".native"/tool,folder/".native"/tool)
    before=files(root)
    for name in ("tames","termgba"):
        (folder/".native"/"bin"/name).symlink_to("../../terminal.mjs")
        assert len(inspect(env,name,folder,True))==1
        for args in ([path],["--resume"]):
            with Terminal(env,args,name=name,checkout=folder) as p:
                p.exit(1)
                error=p.child.stderr.read()
                assert b"Emulator unavailable" in error and b"npm run core" in error
                assert b"--candidate" not in error
                assert b"\x1b[?1049h" not in p.output
        with Terminal(env,name=name,checkout=folder) as p:
            p.wait("Cannot start game")
            p.press("esc",.5)
            p.wait("Select console")
            p.press("q")
            p.exit()
    assert files(root)==before
    print("Missing bridge · passive CLI, explicit errors, automatic repair guidance, unchanged files")

def failed_switch(tmp,name):
    env=environment(tmp)
    env["NODE_OPTIONS"]="--import="+(ROOT/"tests"/"fixtures"/"save-fault.mjs").as_uri()
    marker=Path(env["TAMES_HOME"])/"test-save-fault"
    a=Path(tmp)/"A.gba"
    node("""import {testRom} from './src/diagnostics/test-rom.mjs'
        import {writeFileSync} from 'node:fs'
        writeFileSync(process.argv[1],testRom())""",env,a)
    digest=hashlib.sha256(a.read_bytes()).hexdigest()
    with Terminal(env,[a.name],name=name,size=(120,36)) as p:
        p.wait("Detach")
        # First fault: Return to play at 1× keeps the live owner and unbound wake works.
        p.press("esc")
        p.wait("Save & return home")
        p.press("down")
        marker.write_text("stage")
        p.press("enter")
        p.wait("Saving failed")
        assert not marker.exists()
        p.press("down")
        p.press("down")
        p.press("enter")
        p.wait("Save & return home")
        p.press("esc")
        p.wait("Press a key")
        p.press("j")  # An unbound key must wake the runner.
        p.wait("Detach")
        # Second fault: Retry durably saves, clears auto-launch target, and returns Home.
        p.press("esc")
        p.wait("Save & return home")
        p.press("down")
        marker.write_text("stage")
        p.press("enter")
        p.wait("Saving failed")
        assert not marker.exists()
        p.press("enter")
        p.wait("Select console")
        p.press("q")
        p.exit()
    assert record(Path(env["TAMES_HOME"])/"games"/"gba"/digest)["frameNumber"] > 0
    catalog=json.loads((Path(env["TAMES_HOME"])/"library.json").read_bytes())["record"]
    assert catalog["version"]==2 and catalog["target"] is None
    print(name,"· Failed return-home · Return to play, unbound wake, Retry, durable save, Home")

def check(tmp):
    env=environment(tmp)
    root=Path(env["TAMES_HOME"])
    path=Path(tmp)/"Local demo.gba"
    node("""import {testRom} from './src/diagnostics/test-rom.mjs'
         import {writeFileSync} from 'node:fs'
         writeFileSync(process.argv[1],testRom())""",env,path)
    digest=hashlib.sha256(path.read_bytes()).hexdigest()
    folder=root/"games"/"gba"/digest
    with Terminal(env,[path.name],name="termgba",size=(120,36)) as p:
        p.wait("Detach")
        for name in ("tames","termgba"):
            entries=inspect(env,name)
            assert len(entries)==1 and entries[0]["id"]=="gba:"+digest[:8] and entries[0]["played"]
        p.press("esc")
        p.wait("Save slots")
        p.press("down")
        p.press("down")
        p.press("down")
        p.press("enter")
        p.wait("Automatic progress")
        p.press("enter")
        p.wait("Name slot")
        p.send(b"\x1b[200~Pier\x1b[201~")
        p.press("enter",.45)
        p.wait("Pier")
        p.press("esc")
        p.press("esc")
        p.wait("Resumed")
        p.press("m",.35)
        p.key("ctrl+d")
        p.exit()
    saved=record(folder)
    index=_record(folder/"game.json","index")
    assert index["version"]==2 and len(index["slots"])==4 and index["slots"][0]["name"]=="Pier"
    settings=json.loads((folder/"settings.json").read_bytes())
    assert settings["version"]==2 and settings["overrides"]["muted"]
    assert saved["build"]["abi"]==4
    personal=files(root)
    preview_and_demo(env)
    assert {k:v for k,v in files(root).items() if not k.startswith("demos/")}==personal
    assert record(root/"demos"/"stripe-v2"/"games"/"gba"/digest)["build"]["abi"]==4
    assert (root/"demos"/"preview"/"preview.json").is_file()
    with Terminal(env,["--resume-paused"],name="tames") as p:
        p.wait("Press a key")
        p.press("ctrl+d")
        p.exit()
    current=record(folder)
    for key in ("activeMs","frameNumber"):
        assert current[key]==saved[key]
    assert current["payloads"]["frame"]["hash"]==saved["payloads"]["frame"]["hash"]
    with Terminal(env,["resume",entries[0]["id"]],name="termgba") as p:
        p.wait("Detach")
        p.press("ctrl+d")
        p.exit()
    print("Both commands · active diagnostics, Pause, slot, mute, demo isolation, exact resume")
    check_missing(tmp,env,path,root)

def menus(tmp):
    home = Path(tmp)
    env = environment(tmp)
    root = Path(env['TAMES_HOME'])
    path = home / 'Marker.gba'
    node("""import {testRom} from './src/diagnostics/test-rom.mjs'
         import {writeFileSync} from 'node:fs'
         writeFileSync(process.argv[1],testRom())""",env,path)
    def launch(name,*args):
        return Terminal(env,args,name=name,size=(120,36))
    def screen(p, title):
        captured = p.wait(title)
        p.settle(.12)
        visible = text(captured + p.output)
        for label in ('Checksetup','Reloadsettings','Devicepicker','MacAudio','Focus tracking','Kitty','Sixel'):
            assert label.lower().replace(' ','') not in visible.lower(), (title,label)
        return visible
    with launch('tames') as p:
        screen(p,'Select console')
        p.press('down')
        p.press('enter')
        settings = screen(p,'Menu audio')
        assert 'Controls' in settings
        p.press('esc')
        screen(p,'Select console')
        p.press('enter')
        screen(p,'Game Boy Advance')
        p.output.clear()
        p.resize(40,18)  # Force the disabled notice onto two lines.
        # OpenTUI can repaint the previous list before the resize probe.
        # Only the menu painted after that probe owns navigation keys.
        p.wait(b'\x1b[?1004$p')
        p.wait('1 / 17')
        p.press('end')
        p.wait('Wii')
        p.press('enter')
        p.wait('Wii is coming soon. Choose another console.')
        p.resize(64,20)
        p.wait(b'\x1b[?1004$p')
        screen(p,'17 / 17')
        p.output.clear()
        p.send(b'\x1b[57356;1:1u\x1b[57356;1:3u')  # Kitty Home press and release.
        screen(p,'Game Boy Advance')
        p.press('enter')
        screen(p,'Add game')
        p.press('esc')
        screen(p,'Select console')
        p.press('esc')
        screen(p,'Settings')
        p.press('q')
        p.exit()
    assert not any((root/'games'/'gba').iterdir())
    with launch('termgba',path.name) as p:
        p.wait('Detach')
        p.press('esc')
        paused = screen(p,'Save slots')
        for label in ('Resume', 'Save&returnhome', 'Save&detach', 'Restart/Startfresh', 'Settings', 'Ctrl+D'):
            assert label in paused, (label, paused[-300:])
        p.press('/')
        p.press('h')
        p.press('ctrl+d')
        p.send(b'\x1b[200~settings\x1b[201~')
        p.wait('No matching actions')
        p.press('esc')
        p.wait('Save slots')
        p.press('esc')
        p.wait('Resumed')
        p.press('ctrl+d')
        p.exit()
    def catalog():
        return json.loads((root/'library.json').read_bytes())['record']
    assert catalog()['target']
    with launch('tames') as p:
        p.wait('Detach')
        p.press('menu')
        screen(p,'Save slots')
        p.press('h')
        screen(p,'Select console')
        assert catalog()['target'] is None
        p.press('q')
        p.exit()
    with launch('tames',path.name) as p:
        p.wait('Detach')
        target = catalog()['target']
        assert target
        p.resize(11,4)
        p.settle(.4)
        p.send(b'\x1b[100;5:1u\x1b[100;5:2u\x1b[100;5:3u')
        p.exit()
        assert catalog()['target'] == target
    with launch('termgba') as p:
        p.wait('Detach')
        p.press('cmd+d')
        p.exit()
    # Only this simulated profile can exercise leaving without checkpoint support.
    memory_home=home/'Memory only'
    memory_home.mkdir()
    env=environment(memory_home)
    root=Path(env['TAMES_HOME'])
    env.update(TERMGBA_HOME=str(root),NODE_NO_WARNINGS='1')
    args=['--experimental-ffi','tests/fixtures/menus.mjs','memory']
    for shortcut in ('h','ctrl+d'):
        with Terminal(env,args,executable='node',size=(120,36)) as p:
            p.wait('Leave')
            p.press('esc')
            screen(p,'Leave without saving')
            memory = next((root/'games'/'simulated').glob('*/session.lock')).with_name('memory.srm')
            memory.write_bytes(b'prior')
            for blocked in (True,False):
                p.press(shortcut)
                screen(p,'Cancel')
                p.press('down')
                p.press('enter')
                if blocked:
                    screen(p,'Cartridge save failed')
                    assert memory.read_bytes() == b'prior'
                    memory.unlink()
            if shortcut == 'h':
                screen(p,'Select console')
                p.press('q')
            p.exit()
            assert len(memory.read_bytes()) == 1
    print('Menus, Pause search, Home, 11 x 4 detach, forwarded Command+D and cartridge retry verified')

if __name__=="__main__":
    for name in ("tames","termgba"):
        with tempfile.TemporaryDirectory(prefix="tames switch ") as tmp:
            failed_switch(tmp,name)
    with tempfile.TemporaryDirectory(prefix="tames installed ") as tmp:
        check(tmp)
    with tempfile.TemporaryDirectory(prefix="tames menus ") as tmp:
        menus(tmp)
