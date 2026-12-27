"""Exercise a snapshot-free game, return Home, resume and locate a missing game."""
from candidate import Terminal, command, environment, ROOT, text
from pathlib import Path
import json
import os
import subprocess
import tempfile

# Only this fixture supplies the initial destination. Subsequent requests
# use the normal picker, reservation, supervisor and launch code.
entry="""
import {runApplication} from './src/app/application.mjs'
import {resolveLaunch} from './src/app/launch.mjs'
import {resolveSettings} from './src/data/settings.mjs'
import {simulated} from './tests/fixtures/console.mjs'
import {testRunner} from './tests/fixtures/runner.mjs'
const resolve=(request,options)=>request.kind!=='fixture'?resolveLaunch(request,options):{
  screen:'ready',root:options.root,system:simulated.id,rom:simulated.probe('fixture.sim').rom,
  settings:resolveSettings({flags:{video:'blocks'}},{},simulated)}
const result=await runApplication({kind:'fixture'},{resolve,scripted:true,audioSink:'silent',openRunner:testRunner})
if (!result.clean || result.failed) process.exitCode=1
"""

def check_entries(home):
    env=environment(home)
    trace=home/"writers"
    observer=home/"observe.mjs"
    observer.write_text(r"""
        import {appendFileSync} from 'node:fs'
        import {join} from 'node:path'
        import {isMainThread} from 'node:worker_threads'
        const [,script,role,...args]=process.argv
        if (isMainThread && (script?.endsWith('/src/app/app.mjs') || script?.endsWith('/src/runtime/runner-entry.mjs'))) {
            const row=[process.pid,script,role,...(role==='controller'?args:[])]
            appendFileSync(join(process.env.HOME,'writers'),JSON.stringify(row)+'\n')
        }
    """)
    env["NODE_OPTIONS"]="--import="+observer.as_uri()
    path=home/"-Bridge test.gba"
    subprocess.run(["node","--input-type=module","-e",
        "import {testRom} from './src/diagnostics/test-rom.mjs';import fs from 'node:fs';fs.writeFileSync(process.argv[1],testRom())",
        path],cwd=ROOT,env=env,check=True)
    writer=str(ROOT/"src/app/app.mjs")
    for exe in (command("tames"),command("termgba"),str(ROOT/"terminal.mjs")):
        if exe!=str(ROOT/"terminal.mjs"):
            assert os.readlink(exe)=="../../terminal.mjs"
        args=["--",path.name]
        trace.write_text("")
        with Terminal(env,args,executable=exe,checkout=home) as p:
            p.wait("Detach")
            p.press("ctrl+d")
            p.exit()
        rows=[json.loads(line) for line in trace.read_text().splitlines()]
        assert [p.child.pid,writer,"controller",exe,*args] in rows
        assert any(row[1:]==[str(ROOT/"src/runtime/runner-entry.mjs"),"runner"] for row in rows)

    trace.write_text("")
    with Terminal(env,["--menu"],executable=command("tames"),checkout=home) as p:
        p.wait("Select console")
        p.press("q")
        p.exit()
    rows=[json.loads(line) for line in trace.read_text().splitlines()]
    assert [p.child.pid,writer,"controller",command("tames"),"--menu"] in rows
    assert not any(row[2]=="runner" for row in rows)
    subprocess.run(["node","--experimental-ffi","--input-type=module","-e","""
        import {reconcileLibrary} from './src/app/reconcile.mjs'
        import {recoveryOwner} from './src/app/recovery.mjs'
        import {readGba} from './src/systems/identity.mjs'
        const root=process.env.HOME+'/earlier', path=process.argv[1]
        await reconcileLibrary(root)
        const owner=recoveryOwner(root,{game:readGba(path).identity,path},{inspectOnly:true})
        try { await owner.ready } finally { await owner.close() }
    """,path],cwd=ROOT,env=env,check=True)
    rows=[json.loads(line) for line in trace.read_text().splitlines()]
    assert {row[2] for row in rows if row[1]==writer}=={"controller","recovery","reconcile"}
    print("Verified writer roles, launcher PID, relative dash path and process group exit")

def check(home):
    env=environment(home)
    # Replay the same inputs as the memory sink through a real PTY. Node
    # asserts frame, stereo, identity, input log and save memory equality.
    with Terminal(env,["--experimental-ffi","tests/app/host.test.mjs"],
                  executable="node",graphics=False,size=(100,32)) as replay:
        replay.wait("Leave without saving",timeout=20)
        replay.wait("pictures",timeout=20)
        replay.exit()
    print("PTY and memory matched across GBA, test profile, cancellation and GBA resume")
    path=Path(home)/"Bridge.gba"
    subprocess.run(["node","--input-type=module","-e",
        "import {testRom} from './src/diagnostics/test-rom.mjs';import fs from 'node:fs';fs.writeFileSync(process.argv[1],testRom())",
        path],env=env,cwd=ROOT,check=True)
    # The simulated profile uses the earlier test registry. Seed this home
    # with its matching GBA runner, separate from the installed v2 checks.
    subprocess.run(["node","--experimental-ffi","--input-type=module","-e","""
        import {testRunner} from './tests/fixtures/runner.mjs'
        import {openVerified} from './src/app/controller.mjs'
        import {memoryPaint} from './tests/fixtures/presentation.mjs'
        const result = await openVerified({kind:'open',path:process.argv[1],flags:{}},
          {openRunner:testRunner, root:process.env.TAMES_HOME, scripted:true, audioSink:'silent',
           pane:{epoch:1},view:{request:(_,data)=>memoryPaint(data)}})
        if ((await result.runner.close()).code!==0) throw Error('Could not seed GBA save.')
    """,path],env=env,cwd=ROOT,check=True)

    def wait_for_missing(p):
        # The async preview replaces Resume with Locate. OpenTUI can
        # reuse the final "e" instead of sending it a second time.
        page = text(p.wait("Locat"))
        assert "Bridge" in page and ("Locate" in page or "Resume" in page), page[-160:]

    def session(graphics=False):
        return Terminal(env,["--experimental-ffi","--input-type=module","-e",entry],
                        executable="node",graphics=graphics,size=(120,36))

    with session(graphics=True) as p:
        p.wait("Leave")
        p.press("ctrl+d")
        p.wait("Leave without saving?")
        p.press("enter")
        p.wait("checkpoints")
        p.press("down")
        p.press("enter")
        p.wait("Leave without saving?")
        p.press("esc")
        p.wait("checkpoints")
        p.press("down")
        p.press("enter")
        p.wait("Leave without saving?")
        p.press("down")
        p.press("enter")
        p.wait("Select console")
        p.press("enter")
        p.wait("Game Boy Advance")
        p.press("enter")
        # The provisional row also says Resume. Only a verified saved
        # preview includes the played time alongside the picture.
        page = text(p.wait("Played"))
        assert "Bridge" in page and "Resume" in page, page[-200:]
        p.press("enter")
        p.wait("Detach")
        p.press("ctrl+d")
        p.exit()
    with session() as p:
        p.wait("Leave")
        p.press("esc")
        p.wait("checkpoints")
        missing=path.with_suffix(".moved")
        path.rename(missing)
        p.press("down")
        p.press("enter")
        p.wait("Leave without saving?")
        p.press("down")
        p.press("enter")
        p.wait("Select console")
        p.press("enter")
        p.wait("Game Boy Advance")
        p.press("enter")
        wait_for_missing(p)
        p.press("enter")
        p.wait("Choose the original file")
        p.press("esc")
        wait_for_missing(p)
        p.press("esc")
        p.wait("Select console")
        p.press("esc")
        p.wait("Settings")
        p.press("q")
        p.exit()
        missing.rename(path)
    with session() as p:
        p.wait("Leave")
        p.press("ctrl+d")
        p.wait("Leave without saving?")
        p.press("down")
        p.press("enter")
        p.exit()
    print("OpenTUI · cancel, confirmed return-home, GBA resume, missing Locate, confirmed exit")

if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="tames entry ") as tmp:
        check_entries(Path(tmp).resolve())
    with tempfile.TemporaryDirectory(prefix="tames-host-") as tmp:
        check(tmp)
