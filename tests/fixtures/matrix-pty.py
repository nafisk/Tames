"""Play twice on a private PTY or relay the real terminal's replies unchanged."""
import hashlib
import re
import sys
import tempfile
import tty
from candidate import (ROOT, Terminal, environment, json, os, Path, record,
                       select, subprocess, termios, text, time)

SIZES = [(209,56), (80,24), (64,20)]


def game(home):
    path = home/'Marker.gba'
    env = environment(home)
    subprocess.run(['node','--input-type=module','-e',"""
        import {testRom} from './src/diagnostics/test-rom.mjs'
        import {existsSync, readFileSync, writeFileSync} from 'node:fs'
        const path=process.argv[1], marker=Buffer.from(testRom())
        if (!existsSync(path)) writeFileSync(path,marker,{flag:'wx'})
        else if (!readFileSync(path).equals(marker)) throw Error('Wrong test cartridge')
    """,path], env=env, cwd=ROOT, check=True)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    return env, path, home/'data'/'games'/'gba'/digest


class Slow(Terminal):
    def read(self, timeout=.05):
        time.sleep(.025)
        super().read(timeout)
        for _ in range(8):
            if not select.select([self.master],[],[],0)[0]:
                break
            super().read(0)


class Relay(Terminal):
    """Use the enclosing terminal for negotiation, rendering and keyboard encoding."""
    def __init__(self, env, *args, size, **kwargs):
        assert os.get_terminal_size()==size, (os.get_terminal_size(), size)
        env.update({k:os.environ[k] for k in ('TERM','TERM_PROGRAM','TMUX','COLORTERM') if k in os.environ})
        super().__init__(env,*args,size=size,**kwargs)
        self.saved = termios.tcgetattr(0)
        tty.setraw(0)

    def read(self, timeout=.05):
        for fd in select.select([self.master,0],[],[],timeout)[0]:
            data = os.read(fd,65536)
            if fd==0:
                self.send(data)
            else:
                self.output.extend(data)
                while data:
                    data = data[os.write(1,data):]

    def key(self, key):
        if os.getenv('REX_BLOCK') and os.getenv('MATRIX_REX'):
            subprocess.run([os.environ['MATRIX_REX'],'send-key','-b',os.environ['REX_BLOCK'],
                            {'menu':'f1','esc':'escape','ctrl+d':'ctrl+d'}.get(key,key)],check=True,stdout=subprocess.DEVNULL)
        elif os.getenv('TMUX_PANE') and os.getenv('TMUX'):
            subprocess.run(['tmux','send-keys','-t',os.environ['TMUX_PANE'],
                            {'menu':'F1','esc':'Escape','ctrl+d':'C-d'}.get(key,key)],check=True)
        else:
            super().key(key)

    def __exit__(self,*args):
        termios.tcsetattr(0,termios.TCSANOW,self.saved)
        super().__exit__(*args)


def play(home, size, terminal=Terminal, *, graphics=True, releases=True, previous=False):
    env,path,folder = game(home)
    if graphics=='sixel':
        env['TERM_PROGRAM']='xterm'
    def open_game(args, name):
        cell = (4,7) if graphics=='sixel' else (8,16)
        return terminal(env,args,size=size,name=name,graphics=graphics,releases=releases,cell=cell)

    def paused(saved):
        with open_game(['--resume-paused'],'termgba') as p:
            p.wait('Press a key')
            p.press('ctrl+d')
            p.exit()
        after = record(folder)
        for key in ('activeMs','frameNumber'):
            assert after[key]==saved[key]
        assert after['payloads']['frame']['hash']==saved['payloads']['frame']['hash']
    if previous:
        paused(record(folder))

    with open_game([path],'tames') as p:
        first = p.wait('Detach')
        p.settle(.25)
        first += bytes(p.output)
        p.press('z',.32)
        p.press('menu' if releases else '?',.32)
        menu = p.wait('Resume')
        assert 'Saveslots' in text(menu)
        if not releases:
            p.press('end',.2)
            p.wait('key repeat')
        p.press('esc',.32)
        p.wait('Resumed')
        p.press('ctrl+d')
        p.exit()
    saved = record(folder)
    assert saved['frameNumber']>0
    paused(saved)
    protocol = 'Kitty' if b'a=t,' in first else 'Sixel' if re.search(rb'\x1bP[0-9;]*q"',first) else 'text'
    if graphics=='sixel' and size==(64,20):
        assert protocol=='Sixel', text(first)[:140]
    return size, protocol, saved['frameNumber'], 'exact resume'


def controls(home):
    env,path,folder = game(home)
    config = home/'data'/'config.json'
    config.parent.mkdir(mode=0o700)
    conflict = b'{"version":1,"overrides":{"bindings":{"a":"x"}}}'
    config.write_bytes(conflict)
    config.chmod(0o600)
    with Terminal(env,[path]) as p:
        screen = text(p.wait('Use safe defaults'))
        assert 'bindings.a' in screen
        p.press('down')
        p.press('enter',.6)
        p.wait('Temporary settings')
        p.press('m',.3)
        p.press('ctrl+d')
        p.exit()
    assert config.read_bytes()==conflict and not (folder/'settings.json').exists()
    before = record(folder)
    with Terminal(env,['--resume-paused']) as p:
        p.wait('Back up and reset')
        for key in ('down','down','enter'):
            p.press(key)
        p.wait('Keep all game saves')
        p.press('down')
        p.press('enter',.55)
        p.wait('Press a key')
        p.press('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']==before['frameNumber']
    assert [f.read_bytes() for f in config.parent.glob('settings-backup-*/settings.json')]==[conflict]
    with Terminal(env,[path]) as p:
        p.wait('Detach')
        p.press('esc')
        p.wait('Save slots')
        for key in ('down','down','down','down','enter'):
            p.press(key)
        p.wait('Controls')
        for _ in range(9):
            p.press('down',.08)
        p.press('enter')
        p.wait('Test controls')
        p.press('enter')
        p.wait('Press a button')
        p.send(b'\x1b[122;1:1u\x1b[97;1:1u')
        chord=text(p.wait('L (a)'))
        assert 'A(z)' in chord, chord[-250:]
        p.send(b'\x1b[122;1:3u\x1b[97;1:3u')
        p.wait('Press a button')
        p.press('esc')
        p.wait('Test controls')
        def bind_a():
            p.press('end')
            for _ in range(5):
                p.press('up',.1)
            p.press('enter')
            p.wait('Bind A')
        bind_a()
        p.press('x')
        p.wait('Swap controls')
        p.press('esc')
        p.wait('Test controls')
        bind_a()
        p.press('v')
        p.wait('Controls')
        assert json.loads((folder/'settings.json').read_bytes())['overrides']['bindings']['a']=='v'
        for _ in range(3):
            p.press('esc')
        p.wait('Resumed')
        p.press('h')
        p.press('ctrl+d')
        p.exit()
    assert not json.loads((folder/'settings.json').read_bytes())['overrides']['statusRow']
    print('Bindings, temporary changes, reset, pad chord, conflict and hidden row OK',flush=True)


def interruptions(home):
    env,path,folder = game(home)
    with Terminal(env,[path],graphics=False) as p:
        p.wait('Detach')
        p.settle(.2)
        p.send(b'\x1b[122;1:1u\x1b[32;1:1u')
        p.wait('4×')
        p.send(b'\x1b[O\x1b[O')
        p.settle(.45)
        frame=record(folder)['frameNumber']
        p.resize(11,4)
        p.settle(.45)
        p.send(b'\x1b[I\x1b[I')
        p.wait('Enlarge')
        p.resize(80,24)
        p.wait('Press a key')
        p.send(b'\x1b[122;1:3u\x1b[32;1:3u')
        p.press('j')
        p.wait('Resumed')
        p.press('esc')
        p.wait('Save slots')
        for key in ('down','down','down','enter'):
            p.press(key)
        p.wait('Automatic progress')
        p.resize(11,4)
        p.wait('Enlarge')
        p.send(b'\x1b[O')
        p.settle(.25)
        p.resize(80,24)
        p.settle(.4)
        p.press('enter')
        p.send(b'\x1b[I')
        p.wait('Automatic progress')
        p.press('esc')
        p.wait('Save slots')
        p.press('esc')
        p.wait('Press a key')
        p.press('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']>frame
    assert json.loads((folder/'game.json').read_bytes())['record']['slots']==[None]*3
    print('Overlapping tiny pane, focus and Pause require a fresh wake key',flush=True)


class Echo(Terminal):
    echo_focus=True


def reattach(home):
    env,path,folder=game(home)
    with Echo(env,[path]) as p:
        p.wait('Detach')
        p.settle(.45)
        p.graphics=False
        p.output.clear()
        p.send(b'\x1b[I')
        p.wait('retry G')
        p.settle(.5)
        p.output.clear()
        p.send(b'\x1b[I')
        p.settle(.45)
        assert b'\x1b[14t' not in p.output
        p.press('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']>0
    print('Focus echoes and a lone client reattach reached the installed player',flush=True)


class Background(Terminal):
    reported=False

    def read(self, timeout=.05):
        super().read(timeout)
        if not self.reported and b'\x1b[?1004h' in self.output:
            self.reported=True
            self.send(b'\x1b[O\x1b[O')


def blurred(home):
    env,path,folder=game(home)
    with Background(env,[path],graphics=False) as p:
        p.wait('Waiting for focus')
        p.send(b'\x03')
        p.exit()
    assert not folder.exists()
    with Background(env,[path],graphics=False) as p:
        p.wait('Waiting for focus')
        assert p.reported
        p.key('j')
        p.settle(.25)
        assert not folder.exists()
        assert 'retryG' not in text(p.output)
        p.send(b'\x1b[I\x1b[I')
        first=p.wait('Press a key')
        assert 'retryG' in text(first)
        p.press('j')
        p.wait('Resumed')
        p.press('g',.6)
        p.wait('retry G')
        p.press('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']>0
    print('Started blurred, fresh wake and graphics retry OK',flush=True)


def tiny_start(home):
    env,path,folder=game(home)
    with Terminal(env,[path],size=(11,4),graphics=False) as p:
        p.wait('Enlarge')
        assert not folder.exists()
        p.resize(80,24)
        p.wait('Press a key')
        p.press('j')
        p.wait('Resumed')
        p.press('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']>0
    print('Tiny startup waited for a usable pane and a fresh key',flush=True)


def candidate_focus(home, terminal, mode, graphics):
    env,path,folder = game(home)
    env['TERMGBA_HOME'] = env['TAMES_HOME']
    args = ['--experimental-ffi',ROOT/'tests/fixtures/focus.mjs',path,mode]
    query = b'\x1b[14t'
    rebuild = (b'\x1b[2J',b'\x1b[?1049l',b'\x1b[?1049h',b'\x1b[<u',b'\x1b[>11u')

    def retained(data):
        for seq in rebuild:
            assert seq not in data, (mode,graphics,seq)

    def repeated(paused=False):
        p.output.clear()
        p.send(b'\x1b[I\x1b[I')
        p.settle(.45)
        retained(p.output)
        assert query not in p.output, (mode,graphics,'duplicate focus queried pixels')
        if paused:
            assert b'\x1b_G' not in p.output, 'Changed a paused Kitty picture'

    with terminal(env,args,executable='node',graphics=graphics) as p:
        first = p.wait('Detach')
        p.settle(.4)
        first += bytes(p.output)
        assert (b'a=t,' in first) == (graphics and mode=='auto')
        assert ('retryG' in text(first)) == (not graphics)
        if mode=='blocks':
            assert 'Blocks' in text(first)
        repeated()
        p.output.clear()
        p.send(b'\x1b[O')
        p.settle(.2)
        p.send(b'\x1b[I')
        returned = p.wait('Press a key')
        p.settle(.4)
        returned += bytes(p.output)
        retained(returned)
        assert query not in returned
        repeated(paused=True)
        paused_frame = record(folder)['frameNumber']
        p.press('j')
        # OpenTUI may keep individual letters of the old footer. Check
        # playback by its saved frame instead of matching a partial repaint.
        p.settle(.4)
        if not graphics:
            p.graphics = True
            p.press('g')
            retry = p.wait(b'a=t,')
            assert query in retry
            p.settle(.4)
        repeated()
        p.press('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber'] > paused_frame


def main():
    if sys.argv[1:]==['--candidate-focus']:
        for terminal,mode,graphics in [(Echo,'auto',True),(Terminal,'blocks',True),(Echo,'auto',False)]:
            with tempfile.TemporaryDirectory() as tmp:
                candidate_focus(Path(tmp),terminal,mode,graphics)
        print('Candidate focus, forced Blocks and Kitty retry OK',flush=True)
        return
    if sys.argv[1:]==['--live']:
        size = tuple(os.get_terminal_size())
        if size not in SIZES:
            raise SystemExit('Use a 209 × 56, 80 × 24 or 64 × 20 test terminal.')
        with tempfile.TemporaryDirectory() as tmp:
            print(play(Path(tmp),size,Relay))
        return
    if sys.argv[1:]:
        raise SystemExit('Usage: python3 tests/fixtures/matrix-pty.py [--live]')
    for check in (controls,interruptions,blurred,tiny_start,reattach):
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp))
    for size in SIZES:
        for cls, protocol, releases in [(Slow,'sixel',True),(Terminal,False,False)]:
            with tempfile.TemporaryDirectory() as tmp:
                print(cls.__name__,play(Path(tmp),size,cls,graphics=protocol,releases=releases),flush=True)


if __name__=='__main__':
    main()
