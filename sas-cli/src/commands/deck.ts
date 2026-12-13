/**
 * sas deck — deck status and monitoring
 *
 * `deck status` is intentionally not implemented as a tool — deck state is
 * pushed via the SSE event stream rather than queried per-call. Use
 * `sas deck watch` (live SSE) or read the underlying engine state from the
 * app UI. The command is kept here as a clear stub.
 */

import { Command } from 'commander';
import EventSource from 'eventsource';
import { SASClient } from '../client';
import {
  printToolResult,
  isJsonMode,
  exitCodeFromToolResult,
  type OperationResultLike,
} from '../output';
import { getConfig } from '../config';

// D-674: Deck B (loop-b, the performance deck) is retired; the app refuses it with DECK_B_RETIRED.
const VALID_DECK_IDS = ['loop-a'] as const;
type DeckId = (typeof VALID_DECK_IDS)[number];

function assertValidDeckId(value: string): asserts value is DeckId {
  if (value === 'loop-b') {
    console.error("Deck B (loop-b, the performance deck) is retired (D-674); use loop-a.");
    process.exit(2);
  }
  if (!VALID_DECK_IDS.includes(value as DeckId)) {
    console.error(
      `Invalid deck '${value}'. Must be one of: ${VALID_DECK_IDS.join(', ')}.`,
    );
    process.exit(2);
  }
}

interface SSEMessageEvent {
  data: string;
  type: string;
  lastEventId: string;
}

export function registerDeckCommand(program: Command): void {
  const deck = program
    .command('deck')
    .description(
      'Deck playback control (loop-a; Deck B is retired, D-674). Use when the user says "play the deck", "stop loop A", "mute the deck", or "stop everything".',
    );
  deck.addHelpText(
    'after',
    `\nExamples\n` +
      `  sas deck play loop-a                    # start the scene deck\n` +
      `  sas deck stop loop-a\n` +
      `  sas deck stop-all                       # stop everything (the scene deck + transport)\n` +
      `  sas deck mute loop-a --muted true       # mute without stopping\n` +
      `  sas deck status                         # SSE-pushed; use sas deck watch\n`,
  );

  // ── status ──────────────────────────────────────────────────────────
  deck
    .command('status')
    .description('Show current deck states (use `sas deck watch` for live updates)')
    .action(() => {
      console.error('deck status is not exposed as a tool — deck state is pushed via SSE.');
      console.error("Run 'sas deck watch' for live deck/track state events.");
      process.exit(2);
    });

  // ── play ────────────────────────────────────────────────────────────
  deck
    .command('play <deckId>')
    .description('Start playback on the scene deck (loop-a)')
    .action(async (deckId: string) => {
      assertValidDeckId(deckId);
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('deck_play', { deckId });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── stop ────────────────────────────────────────────────────────────
  deck
    .command('stop <deckId>')
    .description('Stop playback on the scene deck (loop-a)')
    .action(async (deckId: string) => {
      assertValidDeckId(deckId);
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('deck_stop', { deckId });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── stop-all ────────────────────────────────────────────────────────
  deck
    .command('stop-all')
    .description('Stop everything: the scene deck (loop-a), the transport, a MIDI panic')
    .action(async () => {
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('deck_stop_all', {});
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── mute ────────────────────────────────────────────────────────────
  deck
    .command('mute <deckId>')
    .description('Mute or unmute a deck without stopping playback')
    .option('--muted <bool>', 'true to mute, false to unmute (default true)', 'true')
    .action(async (deckId: string, opts: { muted: string }) => {
      assertValidDeckId(deckId);
      const muted = opts.muted === 'true' || opts.muted === '1';
      const client = new SASClient(program.opts());
      const envelope = await client.execute<OperationResultLike>('deck_set_mute', {
        deckId,
        muted,
      });
      printToolResult(envelope);
      process.exit(exitCodeFromToolResult(envelope));
    });

  // ── watch ───────────────────────────────────────────────────────────
  // Uses /api/v1/events/stream which IS implemented (api-server.ts:243).
  deck
    .command('watch')
    .description('Stream live engine events (NDJSON)')
    .action(() => {
      const config = getConfig();
      const host = program.opts().host || config.host || 'localhost';
      const port = program.opts().port || config.port || 7655;
      const url = `http://${host}:${port}/api/v1/events/stream`;

      const es = new EventSource(url);

      es.onopen = () => {
        if (!isJsonMode()) {
          console.error('Connected to event stream. Ctrl+C to stop.');
        }
      };

      es.onerror = (err: unknown) => {
        console.error('SSE error:', err);
      };

      es.onmessage = (event: SSEMessageEvent) => {
        const line = JSON.stringify({
          event: 'message',
          ts: new Date().toISOString(),
          data: JSON.parse(event.data),
        });
        console.log(line);
      };

      for (const eventName of ['deckStateChanged', 'trackStateChanged', 'deckBoundary', 'jobProgress', 'jobComplete', 'jobFailed']) {
        es.addEventListener(eventName, (event: unknown) => {
          const msg = event as SSEMessageEvent;
          const line = JSON.stringify({
            event: eventName,
            ts: new Date().toISOString(),
            data: JSON.parse(msg.data),
          });
          console.log(line);
        });
      }

      process.on('SIGINT', () => {
        es.close();
        process.exit(0);
      });
    });
}
