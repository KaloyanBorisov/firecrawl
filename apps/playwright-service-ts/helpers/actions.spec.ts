import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORTED_ACTION_TYPES,
  UnsupportedActionError,
  validateActions,
} from './actions';

test('missing actions validate to an empty list', () => {
  assert.deepEqual(validateActions(undefined), []);
  assert.deepEqual(validateActions(null), []);
  assert.deepEqual(validateActions([]), []);
});

test('accepts every supported action type', () => {
  assert.deepEqual([...SUPPORTED_ACTION_TYPES].sort(), [
    'click',
    'executeJavascript',
    'press',
    'scrape',
    'scroll',
    'wait',
    'write',
  ]);
  const actions = [...SUPPORTED_ACTION_TYPES].map((type) => ({ type }));
  assert.deepEqual(validateActions(actions), actions);
});

test('rejects Fire Engine only and malformed actions', () => {
  assert.throws(() => validateActions('scroll'), /must be an array/);
  for (const type of ['screenshot', 'pdf', 'nope', undefined]) {
    assert.throws(
      () => validateActions([{ type: 'scroll' }, { type }]),
      (error: unknown) =>
        error instanceof UnsupportedActionError &&
        error.actionType === String(type),
    );
  }
  assert.throws(() => validateActions([null]), UnsupportedActionError);
});
