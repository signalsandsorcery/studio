"use strict";
/**
 * sas deck — deck status and monitoring
 *
 * `deck status` is intentionally not implemented as a tool — deck state is
 * pushed via the SSE event stream rather than queried per-call. Use
 * `sas deck watch` (live SSE) or read the underlying engine state from the
 * app UI. The command is kept here as a clear stub.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerDeckCommand = registerDeckCommand;
const eventsource_1 = __importDefault(require("eventsource"));
const client_1 = require("../client");
const output_1 = require("../output");
const config_1 = require("../config");
// D-674: Deck B (loop-b, the performance deck) is retired; the app refuses it with DECK_B_RETIRED.
const VALID_DECK_IDS = ['loop-a'];
function assertValidDeckId(value) {
    if (value === 'loop-b') {
        console.error("Deck B (loop-b, the performance deck) is retired (D-674); use loop-a.");
        process.exit(2);
    }
    if (!VALID_DECK_IDS.includes(value)) {
        console.error(`Invalid deck '${value}'. Must be one of: ${VALID_DECK_IDS.join(', ')}.`);
        process.exit(2);
    }
}
function registerDeckCommand(program) {
    const deck = program
        .command('deck')
        .description('Deck playback control (loop-a; Deck B is retired, D-674). Use when the user says "play the deck", "stop loop A", "mute the deck", or "stop everything".');
    deck.addHelpText('after', `\nExamples\n` +
        `  sas deck play loop-a                    # start the scene deck\n` +
        `  sas deck stop loop-a\n` +
        `  sas deck stop-all                       # stop everything (the scene deck + transport)\n` +
        `  sas deck mute loop-a --muted true       # mute without stopping\n` +
        `  sas deck status                         # SSE-pushed; use sas deck watch\n`);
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
        .action(async (deckId) => {
        assertValidDeckId(deckId);
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('deck_play', { deckId });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── stop ────────────────────────────────────────────────────────────
    deck
        .command('stop <deckId>')
        .description('Stop playback on the scene deck (loop-a)')
        .action(async (deckId) => {
        assertValidDeckId(deckId);
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('deck_stop', { deckId });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── stop-all ────────────────────────────────────────────────────────
    deck
        .command('stop-all')
        .description('Stop everything: the scene deck (loop-a), the transport, a MIDI panic')
        .action(async () => {
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('deck_stop_all', {});
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── mute ────────────────────────────────────────────────────────────
    deck
        .command('mute <deckId>')
        .description('Mute or unmute a deck without stopping playback')
        .option('--muted <bool>', 'true to mute, false to unmute (default true)', 'true')
        .action(async (deckId, opts) => {
        assertValidDeckId(deckId);
        const muted = opts.muted === 'true' || opts.muted === '1';
        const client = new client_1.SASClient(program.opts());
        const envelope = await client.execute('deck_set_mute', {
            deckId,
            muted,
        });
        (0, output_1.printToolResult)(envelope);
        process.exit((0, output_1.exitCodeFromToolResult)(envelope));
    });
    // ── watch ───────────────────────────────────────────────────────────
    // Uses /api/v1/events/stream which IS implemented (api-server.ts:243).
    deck
        .command('watch')
        .description('Stream live engine events (NDJSON)')
        .action(() => {
        const config = (0, config_1.getConfig)();
        const host = program.opts().host || config.host || 'localhost';
        const port = program.opts().port || config.port || 7655;
        const url = `http://${host}:${port}/api/v1/events/stream`;
        const es = new eventsource_1.default(url);
        es.onopen = () => {
            if (!(0, output_1.isJsonMode)()) {
                console.error('Connected to event stream. Ctrl+C to stop.');
            }
        };
        es.onerror = (err) => {
            console.error('SSE error:', err);
        };
        es.onmessage = (event) => {
            const line = JSON.stringify({
                event: 'message',
                ts: new Date().toISOString(),
                data: JSON.parse(event.data),
            });
            console.log(line);
        };
        for (const eventName of ['deckStateChanged', 'trackStateChanged', 'deckBoundary', 'jobProgress', 'jobComplete', 'jobFailed']) {
            es.addEventListener(eventName, (event) => {
                const msg = event;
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
//# sourceMappingURL=deck.js.map