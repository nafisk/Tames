"""Exercise both installed launchers from outside the checkout."""
from candidate import ROOT, Player, Terminal, environment, expected_systems, record, _record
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
    with Player(env,["--preview"],name="termgba") as p:
        p.expect("Field")
        p.step("v","Battle")
        p.resize(40,4)
        p.expect("Enlarge pane")
        p.resize(80,24)
        p.expect("Battle")
        p.key("d")
        p.exit()
    with Player(env,["--preview"],graphics=False,releases=False) as p:
        p.expect("Battle")
        p.key("ctrl+d")
        p.exit()
    with Player(env,["--test-rom"]) as p:
        p.wait(b"a=t,")
        p.wait(b"\x1b\\")
        p.expect("Detach")
        p.key("ctrl+d")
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
        with Player(env,name=name,checkout=folder) as p:
            p.expect("Cannot start game")
            p.step("esc","▸ Select console")
            p.key("q")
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
    with Player(env,[a.name],name=name,size=(120,36)) as p:
        p.expect("Detach")
        def fail_return():
            p.step("esc","▸ Resume","Save & return home")
            p.step("down","▸ Save & return home")
            marker.write_text("stage")
            p.step("enter","Saving failed","▸ Retry")
            assert not marker.exists()

        # First fault: Return to play at 1× keeps the live owner and unbound wake works.
        fail_return()
        p.step("down","▸ Save a copy")
        p.step("down","▸ Return to play at 1×")
        p.step("enter","Save & return home")
        p.step("esc","Press a key")
        p.step("j","Detach",gone="Press a key")  # An unbound key must wake the runner.
        # Second fault: Retry durably saves, clears auto-launch target, and returns Home.
        fail_return()
        p.step("enter","▸ Select console")
        p.key("q")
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
    with Player(env,[path.name],name="termgba",size=(120,36)) as p:
        p.expect("Detach")
        for name in ("tames","termgba"):
            entries=inspect(env,name)
            assert len(entries)==1 and entries[0]["id"]=="gba:"+digest[:8] and entries[0]["played"]
        p.step("esc","▸ Resume","Saves")
        p.step("down","▸ Save & return home")
        p.step("down","▸ Save & detach")
        p.step("down","▸ Saves")
        p.step("enter","Autosaves","Manual slots")
        p.step("right","Automatic progress","▸ Slot 1 Empty")
        p.step("enter","Name slot 1")
        p.paste("Pier")
        p.step("enter","▸ Slot 1 · Pier Saved")
        p.step("esc","▸ Resume","Saves")
        p.step("esc","Resumed")
        p.step("m","Muted")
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
    with Player(env,["--resume-paused"],name="tames") as p:
        p.expect("Press a key")
        p.key("ctrl+d")
        p.exit()
    current=record(folder)
    for key in ("activeMs","frameNumber"):
        assert current[key]==saved[key]
    assert current["payloads"]["frame"]["hash"]==saved["payloads"]["frame"]["hash"]
    with Player(env,["resume",entries[0]["id"]],name="termgba") as p:
        p.expect("Detach")
        p.key("ctrl+d")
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
        return Player(env,args,name=name,size=(120,36))
    def screen(p, *labels, key=None):
        lines = p.step(key,*labels) if key else p.expect(*labels)
        visible = ''.join(''.join(lines).split()).lower()
        for label in ('Checksetup','Reloadsettings','Devicepicker','MacAudio','Focus tracking','Kitty','Sixel'):
            assert label.lower().replace(' ','') not in visible, (labels,label)
    with launch('tames') as p:
        screen(p,'▸ Select console')
        p.step('down','▸ Settings')
        screen(p,'Menu audio','Controls',key='enter')
        screen(p,'▸ Select console',key='esc')
        screen(p,'Game Boy Advance','1 / 17','━',key='enter')
        p.resize(40,18)  # Force the disabled notice onto two lines.
        # OpenTUI can repaint the previous list before the resize probe.
        # Only the menu painted after that probe owns navigation keys.
        p.wait(b'\x1b[?1004$p')
        p.expect('1 / 17','▸ Game Boy Advance')
        p.step('end','▸ Wii','17 / 17')
        p.step('enter','Wii is coming soon. Choose another console.')
        p.resize(64,20)
        p.wait(b'\x1b[?1004$p')
        screen(p,'17 / 17','▸ Wii')
        p.send(b'\x1b[57356;1:1u\x1b[57356;1:3u')  # Kitty Home press and release.
        screen(p,'▸ Game Boy Advance','1 / 17')
        screen(p,'▸ + Add game',key='enter')
        screen(p,'Select console','▸ Game Boy Advance',key='esc')
        screen(p,'Settings','▸ Select console',key='esc')
        p.key('q')
        p.exit()
    assert not any((root/'games'/'gba').iterdir())
    with launch('termgba',path.name) as p:
        p.expect('Detach')
        screen(p,'▸ Resume', 'Save & return home', 'Save & detach', 'Saves',
               'Restart…', 'Settings', 'Ctrl+D', key='esc')
        p.step('/','Esc Close search')
        p.step('h','h|')
        p.key('ctrl+d')
        p.settle(.15)  # Detach must stay inactive while the search field owns input.
        p.send(b'\x1b[200~settings\x1b[201~')
        p.expect('hsettings|','No matching actions')
        p.step('esc','Saves',gone='Close search')
        p.step('esc','Resumed')
        p.key('ctrl+d')
        p.exit()
    def catalog():
        return json.loads((root/'library.json').read_bytes())['record']
    assert catalog()['target']
    with launch('tames') as p:
        p.expect('Detach')
        screen(p,'▸ Resume','Saves',key='menu')
        screen(p,'▸ Select console',key='h')
        assert catalog()['target'] is None
        p.key('q')
        p.exit()
    with launch('tames',path.name) as p:
        p.expect('Detach')
        target = catalog()['target']
        assert target
        p.resize(11,4)
        p.expect('Enlarge')
        p.send(b'\x1b[100;5:1u\x1b[100;5:2u\x1b[100;5:3u')
        p.exit()
        assert catalog()['target'] == target
    with launch('termgba') as p:
        p.expect('Detach')
        p.key('cmd+d')
        p.exit()
    # Only this simulated profile can exercise leaving without checkpoint support.
    memory_home=home/'Memory only'
    memory_home.mkdir()
    env=environment(memory_home)
    root=Path(env['TAMES_HOME'])
    env.update(TERMGBA_HOME=str(root),NODE_NO_WARNINGS='1')
    args=['--experimental-ffi','tests/fixtures/menus.mjs','memory']
    for shortcut in ('h','ctrl+d'):
        with Player(env,args,executable='node',size=(120,36)) as p:
            p.expect('Leave')
            screen(p,'▸ Resume','Leave without saving',key='esc')
            memory = next((root/'games'/'simulated').glob('*/session.lock')).with_name('memory.srm')
            memory.write_bytes(b'prior')
            for blocked in (True,False):
                screen(p,'▸ Cancel','Leave without saving?',key=shortcut)
                p.step('down','▸ Leave without saving')
                p.key('enter')
                if blocked:
                    screen(p,'Cartridge save failed')
                    assert memory.read_bytes() == b'prior'
                    memory.unlink()
            if shortcut == 'h':
                screen(p,'Select console')
                p.key('q')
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
