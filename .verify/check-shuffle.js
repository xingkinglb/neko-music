const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the real renderer playback functions with deterministic randomness, audio and timers.
// Only boot/DOM and IPC boundaries are stubbed. No Electron or persistent data is needed.
const source = fs.readFileSync(path.join(__dirname, '../src/ui/app.js'), 'utf8');
function fixture(random = () => 0.999) {
  const calls = [];
  const tasks = new Map();
  let timer = 0;
  const noop = () => {};
  const node = { addEventListener: noop, removeEventListener: noop, classList: { add: noop, remove: noop, toggle: noop } };
  const context = vm.createContext({
    document: { getElementById: () => node, addEventListener: noop }, window: { addEventListener: noop },
    console: { log: noop, error: noop, warn: noop }, Math: Object.assign(Object.create(Math), { random }),
    setTimeout(fn, ms) { tasks.set(++timer, { fn, ms }); return timer; },
    clearTimeout(id) { tasks.delete(id); },
    recordPlay: (title, cid) => calls.push([title, cid]),
  });
  const run = (code) => vm.runInContext(code, context);
  run(source.replace(/^boot\(\);/m, ''));
  run(`
    saveQueueSoon = persistLater = settleListen = beginListen = applyTrackCover = updatePlayBtn =
      syncDownloadBtn = resetLyricsOnTrackChange = reportUiState = renderAll = renderQueueList =
      applySpeed = markLocalMissing = () => {};
    api = async (name, bvid, cid) => {
      if (name === 'videoInfo') return { pages: [{ cid: 1 }], owner: {} };
      if (name === 'audioUrl') return { url: bvid + '/' + cid };
      throw new Error('Unexpected IPC: ' + name);
    };
    let finishHeldStart, abortHeldStart;
    audio.play = async () => {
      const t = queue.tracks[queue.index];
      recordPlay(t.title, t.cid);
      if (t.fail) throw new Error('Fixture playback failure');
      if (t.hold) {
        t.hold = false;
        await new Promise((resolve, reject) => {
          finishHeldStart = resolve;
          abortHeldStart = () => reject(Object.assign(new Error('Fixture playback interruption'), { name: 'AbortError' }));
        });
      }
    };
    audio.pause = () => {};
    setPlayMode('shuffle', false);
    function song(title, cid = 1, bvid = title) { return { title, bvid, cid, cover: 'stub' }; }
  `);
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return {
    calls,
    async act(code) { run(code); await flush(); },
    read: run,
    async drainSkips() {
      for (let i = 0; i < 12; i++) {
        const pending = [...tasks].find(([, task]) => [600, 900].includes(task.ms));
        if (!pending) return;
        tasks.delete(pending[0]);
        pending[1].fn();
        await flush();
      }
      assert.fail('automatic failure skip did not stop');
    },
  };
}

const tests = {
  async 'manual jumps preserve unplayed occurrences and Previous/Next replays successful history'() {
    const f = fixture();
    await f.act(`playTracks(['A', 'B', 'C', 'D'].map(title => song(title)))`);
    await f.act('prevTrack()');
    await f.act('goTo(3)');
    await f.act('next(1)');
    await f.act('prevTrack()');
    await f.act('next(1)');
    await f.act('goTo(0)');
    await f.act('next(1)');
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'D', 'B', 'D', 'B', 'A', 'C']);
  },
  async 'deleting earlier and current entries preserves surviving history and pending order'() {
    const f = fixture();
    await f.act(`playTracks(['A', 'B', 'C', 'D', 'E'].map(title => song(title)))`);
    await f.act('next(1)');
    await f.act('next(1)');
    await f.act('removeFromQueue(0)');
    await f.act('prevTrack()');
    await f.act('next(1)');
    await f.act('removeFromQueue(queue.index)');
    await f.act('next(1)');
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'B', 'C', 'B', 'C', 'D', 'E']);
  },
  async 'duplicate occurrences and resolved parts keep their own turn'() {
    const f = fixture();
    await f.act(`const p1 = song('P1', null, 'BVsame'); playTracks([p1, song('P2', 2, 'BVsame'), p1, song('X')])`);
    await f.act('goTo(2)');
    await f.act('next(1)');
    await f.act('prevTrack()');
    assert.equal(f.read('queue.index'), 2);
    await f.act('next(1)');
    await f.act('next(1)');
    assert.deepEqual(f.calls, [['P1', 1], ['P1', 1], ['P2', 2], ['P1', 1], ['P2', 2], ['X', 1]]);
  },
  async 'a superseded start stays out of history and gets another turn'() {
    const f = fixture();
    await f.act(`playTracks([song('A'), {...song('B'), hold: true}, song('C'), song('D')])`);
    await f.act('next(1)');
    await f.act('goTo(3)');
    await f.act('finishHeldStart()');
    assert.equal(f.read('DB.lastTrack.title'), 'D');
    await f.act('prevTrack()');
    await f.act('next(1)');
    await f.act('next(1)');
    await f.act('next(1)');
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'B', 'D', 'A', 'D', 'C', 'B']);
  },
  async 'a failed local start uses the same shuffle rules as a remote start'() {
    const f = fixture();
    await f.act(`playTracks([song('A'), { title: 'bad local', localPath: 'C:/fake.mp3', fail: true }, song('C')])`);
    await f.act('next(1)');
    await f.drainSkips();
    await f.act('prevTrack()');
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'bad local', 'C', 'A']);
  },
  async 'failed starts stay out of history and automatic skip tries each occurrence at most once'() {
    const f = fixture();
    await f.act(`playTracks([song('A'), {...song('bad'), fail: true}, song('C')])`);
    await f.act('next(1)');
    await f.drainSkips();
    await f.act('prevTrack()');
    await f.act('next(1)');
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'bad', 'C', 'A', 'C']);
    const all = fixture();
    await all.act(`playTracks(['A', 'B', 'C'].map(title => ({...song(title), fail: true})))`);
    await all.drainSkips();
    await all.act('prevTrack()');
    assert.deepEqual(all.calls.map(([title]) => title), ['A', 'B', 'C']);
  },
  async 'empty, one and two track queues and recent avoidance at the next round'() {
    const f = fixture();
    await f.act('next(1); prevTrack()');
    await f.act(`playTracks([song('A')])`);
    await f.act('prevTrack()');
    await f.act('next(1)');
    await f.act(`playTracks([song('B'), song('C')], 1)`);
    await f.act('next(1)');
    await f.act('next(1)');
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'A', 'C', 'B', 'C']);
    const draws = [];
    const many = fixture(() => draws.shift() ?? 0.999);
    await many.act(`playTracks(['A', 'B', 'C', 'D', 'E', 'F'].map(title => song(title)))`);
    for (let i = 0; i < 5; i++) await many.act('next(1)');
    draws.push(0.999, 0); // The next Fisher–Yates round would otherwise start with E.
    for (let i = 0; i < 6; i++) await many.act('next(1)');
    const round = many.calls.slice(6).map(([title]) => title);
    assert.deepEqual(round.slice().sort(), ['A', 'B', 'C', 'D', 'E', 'F']);
    assert.ok(!['E', 'F'].includes(round[0]));
    const duplicates = fixture();
    await duplicates.act(`playTracks([song('first A', 1, 'A'), song('second A', 1, 'A'), song('B')], 2)`);
    for (let i = 0; i < 3; i++) await duplicates.act('next(1)');
    assert.deepEqual(duplicates.calls.map(([title]) => title), ['B', 'first A', 'second A', 'B']);
  },
  async 'Next waits for the last reserved entry before it can start another round'() {
    const f = fixture();
    await f.act(`playTracks([song('A'), song('B'), {...song('C'), hold: true}])`);
    await f.act('next(1)');
    await f.act('next(1)');
    await f.act('next(1)');
    assert.equal(f.read('queue.index'), 2);
    assert.equal(f.read('DB.lastTrack.title'), 'B');
    await f.act('finishHeldStart()');
    assert.equal(f.read('DB.lastTrack.title'), 'C');
    await f.act('next(1)');
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'B', 'C', 'A']);

    const interrupted = fixture();
    await interrupted.act(`playTracks([song('A'), {...song('B'), hold: true}])`);
    await interrupted.act('next(1)');
    await interrupted.act('abortHeldStart()');
    await interrupted.act('next(1)');
    assert.equal(interrupted.read('DB.lastTrack.title'), 'B');
    assert.deepEqual(interrupted.calls.map(([title]) => title), ['A', 'B', 'B']);
  },
  async 'a failed duplicate does not replace the last successful song for boundary avoidance'() {
    const f = fixture();
    await f.act(`playTracks([song('B'), song('A'), {...song('bad B', 1, 'B'), fail: true}])`);
    await f.act('next(1)');
    await f.act('next(1)');
    await f.drainSkips();
    assert.deepEqual(f.calls.map(([title]) => title), ['B', 'A', 'bad B', 'B']);
  },
  async 'a shuffle failure delay follows the new order mode when it expires'() {
    const f = fixture();
    await f.act(`playTracks([song('A'), {...song('B'), fail: true}, song('C')])`);
    await f.act('goTo(1)');
    await f.act("setPlayMode('order', false)");
    await f.drainSkips();
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'B', 'C']);
  },
  async 'Next returns to the departed history entry while Previous is still loading'() {
    const f = fixture();
    await f.act(`playTracks(['A', 'B', 'C'].map(title => song(title)))`);
    await f.act('next(1)');
    await f.act('queue.tracks[0].hold = true; prevTrack()');
    await f.act('next(1)');
    assert.equal(f.read('queue.index'), 1);
    await f.act('finishHeldStart()');
    assert.equal(f.read('DB.lastTrack.title'), 'B');
    await f.act('next(1)');
    assert.deepEqual(f.calls.map(([title]) => title), ['A', 'B', 'A', 'B', 'C']);
  },
  async 'a large round plays each entry once'() {
    let randomState = 7;
    const f = fixture(() => ((randomState = Math.imul(1664525, randomState) + 1013904223 >>> 0) / 2 ** 32));
    await f.act(`playTracks(Array.from({ length: 500 }, (_, index) => song('T' + index)), 123)`);
    for (let i = 1; i < 500; i++) await f.act('next(1)');
    assert.deepEqual(f.calls[0], ['T123', 1]);
    assert.equal(new Set(f.calls.map(([title]) => title)).size, 500);
  },
};

async function checkShuffle() {
  const failures = [];
  for (const [name, test] of Object.entries(tests)) {
    try { await test(); } catch (error) { failures.push(new Error(name, { cause: error })); }
  }
  if (failures.length) throw new AggregateError(failures, 'shuffle regressions');
  return Object.keys(tests).length;
}

if (require.main === module) checkShuffle().then(
  (count) => console.log(`Shuffle: ${count} scenarios passed`),
  (error) => { console.error(error); process.exitCode = 1; },
);
