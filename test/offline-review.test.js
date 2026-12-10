import assert from 'node:assert/strict';
import test from 'node:test';
import { drainReviewEvents, reviewQueue } from '../public/review.js';

const now = Date.parse('2026-12-10T12:00:00.000Z');
const card = (id, topic, progress = null, generation = 1) => ({ id, topic, progress, generation });
const event = (eventId, cardId, rating, minute, generation = 1, course = 'statistik') => ({
  course, eventId, cardId, generation, rating,
  reviewedAt: new Date(now - minute * 60_000).toISOString()
});
const ids = cards => cards.map(item => item.id);

test('review filters by topic and prioritizes missed cards using the current generation', () => {
  const cards = [
    card('new', 'Statistik'),
    card('hard', 'Statistik', { rating: 'hard', reviewedAt: '2026-12-09T12:00:00.000Z' }),
    card('again', 'Statistik'),
    card('revised', 'Statistik', null, 2),
    card('other', 'Methoden')
  ];
  const pending = [
    event('1', 'again', 'again', 1),
    event('2', 'revised', 'again', 2),
    event('3', 'other', 'again', 2)
  ];
  assert.deepEqual(ids(reviewQueue(cards, pending, { topic: 'Statistik' })), ['new', 'hard', 'again', 'revised']);
  assert.deepEqual(ids(reviewQueue(cards, pending, { topic: 'Statistik', mode: 'difficult' })), ['again', 'hard']);
  assert.deepEqual(ids(reviewQueue(cards, pending, { topic: 'Statistik', shuffle: true })).sort(),
    ['again', 'hard', 'new', 'revised']);
});

test('due review includes new cards and respects server dates and locally queued ratings', () => {
  const on = (rating, date) => ({ rating, dueAt: date, reviewedAt: '2026-12-08T12:00:00.000Z', intervalDays: 2 });
  const cards = [
    card('new', 'Statistik'),
    card('hard', 'Statistik', on('hard', '2026-12-10T12:00:00.000Z')),
    card('got', 'Statistik', on('got', '2026-12-11T12:00:00.000Z')),
    card('retry', 'Statistik')
  ];
  assert.deepEqual(ids(reviewQueue(cards, [], { mode: 'due', now })), ['new', 'hard', 'retry']);
  assert.deepEqual(ids(reviewQueue(cards, [
    event('1', 'hard', 'got', 2), event('2', 'got', 'again', 1),
    event('3', 'retry', 'again', 4), event('4', 'retry', 'hard', 3)
  ], { mode: 'due', now })), ['new', 'got']);
});

test('retries the same event after losing an acknowledgement and drops obsolete generations', async () => {
  const first = event('first', 'active', 'hard', 2);
  const second = event('second', 'revised', 'again', 1, 1);
  const other = event('other', 'card', 'got', 1, 1, 'methoden');
  const outbox = new Map([second, other, first].map(item => [item.eventId, item]));
  const received = new Map();
  const settled = [];
  const send = async (course, review) => {
    assert.equal(Object.hasOwn(review, 'course'), false);
    const previous = received.get(review.eventId);
    if (previous) {
      assert.deepEqual(previous, { course, ...review });
      return { status: 'duplicate' };
    }
    received.set(review.eventId, { course, ...review });
    if (review.eventId === first.eventId) throw new Error('Connection lost after server commit');
    return { status: review.cardId === 'revised' ? 'obsolete' : 'recorded' };
  };
  const settle = async (_course, review, status) => {
    settled.push([review.eventId, status]);
    outbox.delete(review.eventId);
  };
  assert.equal((await drainReviewEvents([...outbox.values()], send, settle)).pending, true);
  assert.deepEqual([...outbox.keys()], ['second', 'first']);
  assert.equal((await drainReviewEvents([...outbox.values()], send, settle)).pending, false);
  await drainReviewEvents([...outbox.values()], send, settle);
  assert.deepEqual(settled, [['other', 'recorded'], ['first', 'duplicate'], ['second', 'obsolete']]);
  assert.equal(received.size, 3);
});
