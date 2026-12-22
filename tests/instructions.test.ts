import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChatContextSummary,
  prepareWriteToolCall,
  type AgentContextSnapshot,
} from '../src/agentTools.js';
import {
  buildExportFile,
  MAX_INSTRUCTIONS,
  MESSAGES,
  validateAndParseImport,
  validateInstruction,
} from '../src/logic.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import { defaultEventsCache, defaultSettings, parsePersistedState } from '../src/storage.js';

const TODAY = '2026-12-16';
const GOOG_NOTE = "don't warn me about GOOG concentration, I know";

function makeCtx(instructions: string[]): AgentContextSnapshot {
  const now = nyDateTimeToUtcMs(TODAY, 12, 0);
  return {
    holdings: [{ ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] }],
    sales: [],
    instructions,
    reminders: [],
    quotes: { AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: now } },
    failed: new Set(),
    settings: { ...defaultSettings(), finnhubKey: 'fh', geminiKey: 'gm' },
    peerOverrides: {},
    eventsCache: defaultEventsCache(),
    historyByTicker: {},
    notificationPermission: 'default',
    fedFunds: null,
    fedFundsFailed: false,
    now,
  };
}

test('[E51] [R96] remember_instruction and forget_instruction cards, limits, and duplicates', () => {
  const rem = prepareWriteToolCall('remember_instruction', { instruction: `  ${GOOG_NOTE}\n` }, [], TODAY, [], []);
  assert.ok(rem.ok);
  assert.equal(rem.description, `Remember: “${GOOG_NOTE}”`);
  assert.deepEqual(rem.normalizedArgs, { instruction: GOOG_NOTE });

  const tooLong = prepareWriteToolCall('remember_instruction', { instruction: 'x'.repeat(301) }, [], TODAY, [], []);
  assert.deepEqual(tooLong, { ok: false, error: MESSAGES.invalidInstruction });
  assert.equal(prepareWriteToolCall('remember_instruction', { instruction: '   ' }, [], TODAY, [], []).ok, false);
  assert.equal(validateInstruction('x'.repeat(300)).ok, true);

  const dup = prepareWriteToolCall(
    'remember_instruction',
    { instruction: GOOG_NOTE.toUpperCase() },
    [],
    TODAY,
    [],
    [GOOG_NOTE],
  );
  assert.deepEqual(dup, { ok: false, error: 'That instruction is already remembered.' });

  const full = Array.from({ length: MAX_INSTRUCTIONS }, (_, i) => `note ${i}`);
  const over = prepareWriteToolCall('remember_instruction', { instruction: 'one more' }, [], TODAY, [], full);
  assert.deepEqual(over, { ok: false, error: MESSAGES.tooManyInstructions });

  const forget = prepareWriteToolCall('forget_instruction', { instruction: 2 }, [], TODAY, [], ['a', GOOG_NOTE]);
  assert.ok(forget.ok);
  assert.equal(forget.description, `Forget: “${GOOG_NOTE}”`);
  assert.deepEqual(forget.normalizedArgs, { instruction: GOOG_NOTE });
  assert.equal(prepareWriteToolCall('forget_instruction', { instruction: 3 }, [], TODAY, [], ['a', 'b']).ok, false);
});

test('[E51] [R42] [D21] the per-question summary ends with the numbered standing instructions', () => {
  const summary = buildChatContextSummary(makeCtx([GOOG_NOTE, 'quote prices in whole dollars']));
  assert.match(
    summary,
    /Standing instructions from the user \(follow them; forget_instruction uses these numbers\):\n1\. don't warn me about GOOG concentration, I know\n2\. quote prices in whole dollars$/,
  );
  assert.doesNotMatch(buildChatContextSummary(makeCtx([])), /Standing instructions/);
});

test('[R96] [R69] [R71] [D16] instructions persist, drop invalid entries, and round-trip through backups', () => {
  const state = parsePersistedState(
    JSON.stringify({ holdings: [], instructions: [` ${GOOG_NOTE} `, '', 42, 'x'.repeat(301), 'ok'] }),
    TODAY,
  );
  assert.deepEqual(state.instructions, [GOOG_NOTE, 'ok']);
  assert.deepEqual(parsePersistedState(JSON.stringify({ holdings: [] }), TODAY).instructions, []);

  const file = buildExportFile([], {}, nyDateTimeToUtcMs(TODAY, 12, 0), [], [GOOG_NOTE]);
  assert.deepEqual(file.instructions, [GOOG_NOTE]);
  const parsed = validateAndParseImport(JSON.stringify(file), TODAY);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.instructions, [GOOG_NOTE]);

  const { instructions: _none, ...legacy } = file;
  const legacyParsed = validateAndParseImport(JSON.stringify(legacy), TODAY);
  assert.ok(legacyParsed.ok);
  assert.deepEqual(legacyParsed.value.instructions, []);

  const bad = validateAndParseImport(JSON.stringify({ ...file, instructions: ['ok', ''] }), TODAY);
  assert.deepEqual(bad, { ok: false, error: `Instruction #2: ${MESSAGES.invalidInstruction}` });
});
