"""Exercise an actual blocked fd 1 and a separately delayed OpenTUI process."""
from candidate import Terminal, environment, record
from pathlib import Path
import json
import math
import os
import select
import sys
import tempfile
import time

def now():
    return time.monotonic_ns()/1e6

class Screen(Terminal):
    total=0
    def read(self,timeout=.05):
        before=len(self.output)
        super().read(timeout)
        self.total+=len(self.output)-before

def check(delayed,device,system='gba'):
    fps,hz,boot={'gba':(16777216/280896,65536,1),
                 'gb':(4194304/70224,131072,2),
                 'gbc':(8388608/140448,131072,1)}[system]
    with tempfile.TemporaryDirectory() as tmp:
        env=environment(tmp)
        env['TAMES_TRACE']=tmp
        if delayed: env['TAMES_DELAY']='25'
        if device: env['TAMES_DEVICE']='1'
        path=Path(tmp)/'trace'
        def rows(kind):
            return [r for line in path.read_bytes().split(b'\n')[:-1]
                    if (r:=json.loads(line))['type']==kind]
        def session(*args):
            return Screen(env,['--experimental-ffi','tests/fixtures/stall.mjs',*args,system],
                          graphics=False,executable='node',size=(100,32))
        def edge(k,down):
            t=now()
            p.send(f'\x1b[{ord(k)};1:{1 if down else 3}u'.encode())
            return t
        def elapse(ms):
            if delayed: p.settle(ms/1000)
            else: time.sleep(ms/1000)
        def blocked():
            deadline=now()+1500
            while select.select([],[p.slave],[],0)[1]:
                assert now()<deadline,'fd 1 never blocked'
                time.sleep(.01)
            return now()
        with session() as p:
            p.wait('Detach')
            p.settle(.25)
            fd=rows('fd')[0]
            assert fd['tty'] and fd['device']==os.fstat(p.slave).st_rdev
            begin=now() if delayed else blocked()
            elapse(250)
            taps=[]
            for k in 'xzxz':
                start=edge(k,True)
                # Darwin can coalesce a 5 ms timer well past the edge.
                time.sleep(.001)
                while now()<start+5:
                    pass
                taps.append(edge(k,False)-start)
                elapse(75)
            holds=[]
            for i in range(100 if delayed else 1):
                start=edge(' ',True)
                duration=525 if i==0 else [1,5,15,25][i%4]
                if duration<=5: time.sleep(duration/1000)
                else: elapse(duration)
                holds.append((start,edge(' ',False)))
                elapse(8)
            elapse(max(0,5500-(now()-begin)))
            if not delayed:
                assert not select.select([],[p.slave],[],0)[1]
                # A frame is outstanding this whole time on the actual tty.
                outstanding=rows('draw')[-1]
                assert outstanding['t']<=begin+60 and rows('paint')[-1]['id']<outstanding['id']
            samples=[s for s in rows('sample') if s['t']>=begin]
            assert samples[-1]['t']-samples[0]['t']>5000
            assert samples[-1]['saves']>=1 and samples[-1]['speed']==1
            assert not any(s['failed'] or s['paused'] for s in samples)
            assert max(b['t']-a['t'] for a,b in zip(samples,samples[1:]))<200
            # Prove progress within the stall, before a catch-up is possible.
            for a,b in zip(samples,samples[12:]):
                assert b['frame']>a['frame'] and b['pairs']>a['pairs']
            if device:
                assert samples[-1]['played']-samples[0]['played']>200000*(hz//65536)
                assert all(b['played']>a['played'] for a,b in zip(samples,samples[25:]))
            for s in samples:
                predicted=(s['active']+3*s['fast'])*fps/1000
                assert abs(s['frame']-1-predicted)<1.001,(s,predicted)
            # A metrics reply can arrive after release. Compare the runner
            # cursor with accepted edges on the same controller clock.
            speeds=[e for e in rows('key') if e['action']=='fastForward']
            assert len(speeds)==len(holds)*2 and all(e['posted']=='posted' for e in speeds)
            assert all(e['down']==(i%2==0) for i,e in enumerate(speeds))
            accepted=[(a['at'],b['at']) for a,b in zip(speeds[::2],speeds[1::2])]
            start,end=accepted[0]
            assert all(any(a-5<=s['cursor']<=b+(60 if device else 12) for a,b in accepted)
                       for s in samples if s['speed']==4)
            assert any(s['speed']==4 and start+90<s['cursor']<end for s in samples)
            assert any(s['speed']==1 and s['cursor']>accepted[-1][1]+65 for s in samples)
            # Freeze on resize before releasing the blocked writer. A larger
            # pane still needs a fresh wake key. No paused time may accrue.
            p.resize(10,4)
            elapse(240 if delayed else 5300)
            frozen=rows('sample')[-1]
            assert frozen['paused'] and frozen['speed']==1,frozen
            release=now()
            p.settle(.45)
            p.resize(100,32)
            p.settle(.6)
            still=rows('sample')[-1]
            assert still['paused'] and still['frame']==frozen['frame']
            assert still['active']==frozen['active']
            fresh=[m for m in rows('draw') if m['t']>release]
            assert fresh and fresh[0]['frame']==still['frame'],fresh[:2]
            assert any(m['id']==fresh[0]['id'] and m['ok'] for m in rows('paint'))
            if not delayed:
                assert fresh[0]['hash']!=outstanding['hash']
            p.press('x',.24)
            resumed=rows('sample')[-1]
            assert not resumed['paused'] and 0<resumed['frame']-still['frame']<30,resumed
            if not delayed:
                blocked()
                time.sleep(.22)
            p.key('ctrl+d')
            if not delayed:
                deadline=now()+2000
                while not rows('released') and now()<deadline:
                    time.sleep(.02)
                assert rows('key')[-1]['action']=='detach'
                assert rows('released')[0]['committed'] and not select.select([],[p.slave],[],0)[1]
                game,=(Path(tmp)/'data/games'/system).iterdir()
                assert record(game)['frameNumber']==rows('key')[-1]['frame']
            p.exit()
            while select.select([p.master],[],[],0)[0]:
                p.read(0)
            size=p.total
        saved=rows('saved')[0]
        keys=saved['keys']
        messages=rows('key')
        assert saved['system']==system
        assert len(keys)==saved['frame']-boot==messages[-1]['frame']-boot
        presses=[e for e in messages if e['action'] in ('a','b') and e['down']]
        # The runner can still owe a prior sample at IPC receipt. Compare
        # against the first actual frame boundary at or after the press.
        dt=1000/fps
        expected=[(e['frame']-boot+max(0,math.ceil((e['at']-e['next']-1e-8)/dt)),
                   1 if e['action']=='a' else 2) for e in presses]
        actual=[(i,b) for i,b in enumerate(keys) if b]
        assert len(expected)==4 and actual==expected,(expected,actual)
        assert all(5<=ms<12 for ms in taps)
        edges=[e for e in messages if e['action']=='fastForward']
        assert len(edges)==len(holds)*2 and all(e['posted']=='posted' for e in edges)
        assert edges==speeds
        controller=sum(b-a for a,b in accepted)
        external=sum(b-a for a,b in holds)
        m=saved['metrics']
        assert abs(controller-external)<max(15,external*.02),(controller,external)
        assert abs(m['game']['fastMs']-controller)<max(6,controller*.02),(m['game'],controller)
        assert m['saves']['peakPending']<=1 and not m['saves']['failed']
        assert max(s['depth'] for s in samples)<=2 and saved['video']['peakPending']<=1
        assert saved['video']['bytes']==size,(size,saved['video'])
        if delayed:
            paints={r['id']:r for r in rows('paint')}
            assert len({d['hash'] for d in rows('draw')})>40
            delays=[paints[d['id']]['t']-d['t'] for d in rows('draw')[1:] if d['id'] in paints]
            assert len(delays)>60 and min(delays)>=24
        skipped=len(rows('busy'))
        path.unlink()
        with session('--reopen') as p:
            p.wait('Detach')
            p.settle(.2)
            assert rows('start')[0]['resumed']
            first=rows('draw')[0]
            assert first['hash']==saved['hash'] and first['frame']==saved['frame']
            p.press('ctrl+d')
            p.exit()
        again=rows('saved')[0]
        assert again['frame']==saved['frame'] and again['keys']==keys
        if not delayed:
            # With no reader at all, the alternate-screen cleanup bytes may
            # be undeliverable. The supervisor must still stop both children.
            path.unlink()
            with session('--reopen','--no-reader') as p:
                p.wait('Detach')
                p.press('x',.15)
                blocked()
                time.sleep(.2)
                p.key('ctrl+d')
                p.child.wait(timeout=7)
                assert not select.select([],[p.slave],[],0)[1]
                assert rows('released')[0]['committed']
                p.exit()
            assert rows('saved')[0]['frame']==rows('key')[-1]['frame']>saved['frame']
        print(json.dumps(dict(system=system,hz=hz,mode='25ms' if delayed else 'blocked',ms=round(release-begin),
              frames=samples[-1]['frame']-samples[0]['frame'],pairs=samples[-1]['pairs']-samples[0]['pairs'],
              consumed=(samples[-1]['played']-samples[0]['played']) if device else None,
              holds=len(holds),wallMs=round(external,2),fastMs=round(m['game']['fastMs'],2),
              tapsMs=[round(x,2) for x in taps],busy=skipped,submitted=saved['video']['submitted'],
              bytes=size,peakPictures=saved['video']['peakPending'],peakSaves=m['saves']['peakPending'],
              inputMaxMs=round(m['input']['elapsed']['maxMs'],2),saveMaxMs=round(m['saves']['committed']['maxMs'],2),
              restored=saved['frame'])),flush=True)

if __name__=='__main__':
    args=sys.argv[1:]
    device=args[:1]==['--device']
    if device: args.pop(0)
    if args and args not in (['gb'],['gbc'],['gba']):
        raise SystemExit('Expected [--device] [gba|gb|gbc].')
    system=args[0] if args else 'gba'
    check(False,device,system)
    check(True,False,system)
