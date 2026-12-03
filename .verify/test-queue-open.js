const assert = require('node:assert/strict');
const { run, handle } = require('./offline-player');

const tracks = Array.from({ length: 1173 }, (_, i) => ({
  bvid: 'BV' + i, cid: i + 1, title: 'Queue song ' + i, duration: 120,
}));
// Repeated songs must locate the current queue entry, not its first occurrence.
tracks[20] = { ...tracks[877] };
handle('queue:load', () => ({ tracks, index: 877, name: 'Long queue' }));

run('test-queue-open', async ({ ev, click }) => {
  await ev(`DB.favorites = queue.tracks.slice(); currentView = 'favorites'; renderAll(); content().scrollTop = 500; void 0`);
  const pageScroll = () => ev(`[content().scrollTop, document.querySelector('.main').scrollTop, document.scrollingElement.scrollTop]`);
  const originalScroll = await pageScroll();
  const assertLocated = async label => {
    const state = await ev(`(() => {
      const box = $('queueList');
      const row = box.querySelector('.collect-row[data-qi="' + queue.index + '"]');
      const bounds = box.getBoundingClientRect(), item = row.getBoundingClientRect();
      return {
        visible: item.top >= bounds.top && item.bottom <= bounds.bottom,
        highlighted: row.classList.contains('on'),
        index: queue.index,
      };
    })()`);
    assert.equal(state.visible, true, label + ': current row outside viewport at ' + state.index);
    assert.equal(state.highlighted, true, label + ': current row not highlighted');
    assert.deepEqual(await pageScroll(), originalScroll, label + ': underlying page moved');
  };

  await click('#btnQueue');
  await assertLocated('open restored long queue');
  assert.equal(await ev('!!audio.src'), false, 'opening a restored queue does not start playback');

  await ev(`$('queueList').scrollTop = 0`);
  await click('#btnCloseQueue');
  await click('#btnQueue');
  await assertLocated('reopen after scrolling away');

  const filter = () => ev(`$('queueSearch').value = 'Queue song 0'; $('queueSearch').dispatchEvent(new Event('input', { bubbles: true })); void 0`);
  await filter();
  assert.equal(await ev(`$('queueList').querySelectorAll('.collect-row').length`), 1);
  await click('#btnCloseQueue');
  await click('#btnQueue');
  assert.equal(await ev(`$('queueSearch').value`), '');
  await assertLocated('reopen after filtering out current song');

  await filter();
  await click('#btnQueueLocate');
  await assertLocated('manual locate still works');

  for (const index of [0, tracks.length - 1]) {
    await click('#btnCloseQueue');
    await ev(`queue.index = ${index}`);
    await click('#btnQueue');
    await assertLocated('queue boundary');
  }
  await click('#btnCloseQueue');
  await ev('queue.index = -1');
  await click('#btnQueue');
  assert.equal(await ev(`$('queueList').querySelectorAll('.collect-row.on').length`), 0);
  await click('#btnCloseQueue');
  await ev('queue.tracks = []');
  await click('#btnQueue');
  assert.equal(await ev(`$('queueSub').textContent`), '队列是空的');
});
