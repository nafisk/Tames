"""Exercise both checkout-local launchers with original fixtures only."""
from candidate import ROOT, Terminal, command, environment, record, text
from pathlib import Path
import hashlib
import json
import os
import shutil
import sys
import subprocess
import tempfile

def files(root):
    return {str(p.relative_to(root)):p.read_bytes() for p in root.rglob("*") if p.is_file()}

def node(script, env, *args):
    return subprocess.check_output(["node","--experimental-ffi","--input-type=module","-e",script,*args],
                                   cwd=ROOT,env=env,text=True)

def run(env,name,*args,checkout=ROOT):
    result = subprocess.run([checkout/".native"/"bin"/name,*args], cwd=checkout, env=env,
                            text=True,capture_output=True,timeout=8)
    assert result.returncode==0 and not result.stderr, (args,result.stderr[-140:])
    assert "\x1b" not in result.stdout
    return result.stdout

def inspect(env,name,checkout=ROOT,missing=False):
    run(env,name,"--help",checkout=checkout)
    run(env,name,"config","show",checkout=checkout)
    run(env,name,"config","check",checkout=checkout)
    listing=json.loads(run(env,name,"list","--json",checkout=checkout))
    doctor=json.loads(run(env,name,"doctor","--json",checkout=checkout))
    assert listing["version"]==doctor["version"]==1
    assert doctor["build"]["status"]==("missing" if missing else "ready")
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
    paths=subprocess.check_output(["git","ls-files","-z"],cwd=ROOT).decode().split('\0')
    for item in filter(None,paths):
        if not item.endswith((".mjs",".js")) and item!="package.json":
            continue
        (folder/item).parent.mkdir(parents=True,exist_ok=True)
        shutil.copy2(ROOT/item,folder/item)
    (folder/"node_modules").symlink_to(ROOT/"node_modules")
    (folder/".native"/"bin").mkdir(parents=True)
    for tool in ("audio-probe","tty-probe","legacy-owner"):
        shutil.copy2(ROOT/".native"/tool,folder/".native"/tool)
    before=files(root)
    for name in ("tames","termgba"):
        (folder/".native"/"bin"/name).symlink_to("../../terminal.mjs")
        assert len(inspect(env,name,folder,True))==1
        for args in ([path],["--resume"]):
            with Terminal(env,args,name=name,checkout=folder) as p:
                p.exit(1)
                assert b"npm run core" in p.child.stderr.read()
                assert b"\x1b[?1049h" not in p.output
        with Terminal(env,name=name,checkout=folder) as p:
            p.wait("Check setup")
            p.press("esc",.5)
            p.wait("Select console")
            p.press("q")
            p.exit()
    assert files(root)==before
    print("Missing bridge · passive CLI, explicit errors, automatic setup, unchanged files")

def check_upgrade(tmp,name):
    # The fixture builds the archived v1 writer if its cache is empty.
    setup=dict(os.environ,TMPDIR=tmp)
    source=node("""import {createV1} from './tests/fixtures/v1.mjs'
        const f=await createV1({after(){}},3)
        console.log(JSON.stringify({dir:f.dir,id:f.id,frames:f.saved.frames}))""",setup)
    info=json.loads(source)
    base=Path(info["dir"])
    assert base.resolve().is_relative_to(Path(tmp).resolve())
    env=environment(tmp)
    env["TAMES_HOME"]=str(base)
    original=base/(info["id"]+".json")
    before=original.read_bytes()
    with Terminal(env,["--resume-paused"],name=name) as p:
        p.wait("Press a key")
        p.press("ctrl+d")
        p.exit()
    assert original.read_bytes()==before
    assert record(base/"games"/"gba"/info["id"])["frameNumber"]==info["frames"]
    print("Migrated v1 through",name,"and detached on the untouched first frame")

def failed_switch(tmp):
    env=environment(tmp)
    env["NODE_OPTIONS"]="--import="+(ROOT/"tests"/"fixtures"/"save-fault.mjs").as_uri()
    marker=Path(env["TAMES_HOME"])/"test-save-fault"
    a=Path(tmp)/"A.gba"
    node("""import {testRom} from './src/diagnostics/test-rom.mjs'
        import {writeFileSync} from 'node:fs'
        writeFileSync(process.argv[1],testRom())""",env,a)
    digest=hashlib.sha256(a.read_bytes()).hexdigest()
    with Terminal(env,[a],size=(120,36)) as p:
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
    assert catalog["target"] is None
    print("Failed return-home · Return to play, unbound wake, Retry, durable save, Home")

def check(tmp):
    env=environment(tmp)
    root=Path(env["TAMES_HOME"])
    path=Path(tmp)/"Local demo.gba"
    node("""import {testRom} from './src/diagnostics/test-rom.mjs'
         import {writeFileSync} from 'node:fs'
         writeFileSync(process.argv[1],testRom())""",env,path)
    digest=hashlib.sha256(path.read_bytes()).hexdigest()
    folder=root/"games"/"gba"/digest
    with Terminal(env,[path],name="termgba",size=(120,36)) as p:
        p.wait("Detach")
        for name in ("tames","termgba"):
            entries=inspect(env,name)
            assert len(entries)==1 and entries[0]["id"]=="gba:"+digest[:8]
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
    assert json.loads((folder/"game.json").read_bytes())["record"]["slots"][0]["name"]=="Pier"
    assert json.loads((folder/"settings.json").read_bytes())["overrides"]["muted"]
    personal=files(root)
    preview_and_demo(env)
    assert {k:v for k,v in files(root).items() if not k.startswith("demos/")}==personal
    assert record(root/"demos"/"stripe-v1"/"games"/"gba"/digest)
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
    for name in ("termgba","tames"):
        check_upgrade(tmp,name)

def menus(tmp):
    home = Path(tmp)
    env = environment(tmp)
    env['TERMGBA_HOME'] = env['TAMES_HOME']
    env['NODE_NO_WARNINGS'] = '1'
    root = Path(env['TAMES_HOME'])
    path = home / 'Marker.gba'
    node("""import {testRom} from './src/diagnostics/test-rom.mjs'
         import {writeFileSync} from 'node:fs'
         writeFileSync(process.argv[1],testRom())""",env,path)
    def launch(mode):
        args = ['--experimental-ffi','tests/fixtures/menus.mjs',mode]
        return Terminal(env,args,executable='node',size=(120,36))
    def screen(p, title):
        captured = p.wait(title)
        p.settle(.12)
        visible = text(captured + p.output)
        for label in ('Checksetup','Reloadsettings','Devicepicker','MacAudio','Focus tracking','Kitty','Sixel'):
            assert label.lower().replace(' ','') not in visible.lower(), (title,label)
        return visible
    with launch('home') as p:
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
        p.wait('1 / 17')
        p.press('end')
        p.wait('Wii')
        p.press('enter')
        p.wait('Wii is coming soon. Choose another console.')
        p.resize(64,20)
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
    assert not (root/'games').exists()
    with launch('play') as p:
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
    with launch('return-home') as p:
        p.wait('Detach')
        p.press('menu')
        screen(p,'Save slots')
        p.press('h')
        screen(p,'Select console')
        assert catalog()['target'] is None
        p.press('q')
        p.exit()
    with launch('play') as p:
        p.wait('Detach')
        target = catalog()['target']
        assert target
        p.resize(11,4)
        p.settle(.4)
        p.send(b'\x1b[100;5:1u\x1b[100;5:2u\x1b[100;5:3u')
        p.exit()
        assert catalog()['target'] == target
    with launch('play') as p:
        p.wait('Detach')
        p.press('cmd+d')
        p.exit()
    for shortcut in ('h','ctrl+d'):
        with launch('memory') as p:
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
    before = files(root)
    with launch('missing') as p:
        p.exit(1)
        assert b'Emulator unavailable' in p.child.stderr.read()
        assert b'\x1b[?1049h' not in p.output
    assert files(root) == before
    print('Menus, Pause search, Home, 11 x 4 detach, forwarded Command+D and cartridge retry verified')

if __name__=="__main__" and sys.argv[1:]==["--menus"]:
    with tempfile.TemporaryDirectory(prefix="tames-menus-") as tmp:
        menus(tmp)
elif __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="tames-switch-") as tmp:
        failed_switch(tmp)
    with tempfile.TemporaryDirectory(prefix="tames-candidate-") as tmp:
        check(tmp)
