"""Exercise a snapshot-free game, return Home, resume and locate a missing game."""
from candidate import Player, Terminal, command, environment, ROOT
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
        with Player(env,args,executable=exe,checkout=home) as p:
            p.expect("Detach")
            p.key("ctrl+d")
            p.exit()
        rows=[json.loads(line) for line in trace.read_text().splitlines()]
        assert [p.child.pid,writer,"controller",exe,*args] in rows
        assert any(row[1:]==[str(ROOT/"src/runtime/runner-entry.mjs"),"runner"] for row in rows)

    trace.write_text("")
    with Player(env,["--menu"],executable=command("tames"),checkout=home) as p:
        p.expect("▸ Select console")
        p.key("q")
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
    # Keep stdout on this PTY. The serial suite covers the other host tests.
    with Terminal(env,["--experimental-ffi","--test-name-pattern=^OpenTUI and memory replay",
                       "tests/app/host.test.mjs"],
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

    def session(graphics=False):
        return Player(env,["--experimental-ffi","--input-type=module","-e",entry],
                      executable="node",graphics=graphics,size=(120,36))

    def return_home(p):
        p.step("down","▸ Return home")
        p.step("enter","Leave without saving?","▸ Cancel")
        p.step("down","▸ Leave without saving")
        p.step("enter","Select console","Settings")
        p.step("enter","▸ Game Boy Advance")

    with session(graphics=True) as p:
        p.expect("Leave")
        p.step("ctrl+d","Leave without saving?","▸ Cancel")
        p.step("enter","checkpoints","▸ Resume")
        p.step("down","▸ Return home")
        p.step("enter","Leave without saving?","▸ Cancel")
        p.step("esc","checkpoints","▸ Resume")
        return_home(p)
        # Only a verified saved preview includes the played time.
        p.step("enter","▸ Bridge Resume","Played")
        p.step("enter","Detach")
        p.key("ctrl+d")
        p.exit()
    with session() as p:
        p.expect("Leave")
        p.step("esc","checkpoints","▸ Resume")
        missing=path.with_suffix(".moved")
        path.rename(missing)
        return_home(p)
        # Replay the incremental paint. Locate can reuse the final e of Resume.
        p.step("enter","▸ Bridge Locate","Enter Locate")
        p.step("enter","Locate game","Bridge","Paste or drop a .gba or .zip","↵")
        p.step("esc","▸ Bridge Locate","Enter Locate")
        p.step("esc","Select console","▸ Game Boy Advance")
        p.step("esc","Settings")
        p.key("q")
        p.exit()
        missing.rename(path)
    with session() as p:
        p.expect("Leave")
        p.step("ctrl+d","Leave without saving?","▸ Cancel")
        p.step("down","▸ Leave without saving")
        p.key("enter")
        p.exit()
    print("OpenTUI · cancel, confirmed return-home, GBA resume, missing Locate, confirmed exit")

if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="tames entry ") as tmp:
        check_entries(Path(tmp).resolve())
    with tempfile.TemporaryDirectory(prefix="tames-host-") as tmp:
        check(tmp)
