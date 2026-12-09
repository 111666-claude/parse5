import { it, assert, describe } from 'vitest';
import { serialize, parse, Token, type DefaultTreeAdapterMap } from 'parse5';
import { ParserStream, type ParserStreamCancelResult } from '../lib/index.js';
import { finished } from 'parse5-test-utils/utils/common.js';

function writableState(stream: ParserStream): { buffered: unknown[]; length: number } {
    return (stream as unknown as { _writableState: { buffered: unknown[]; length: number } })._writableState;
}

function collectText(stream: ParserStream): string {
    return serialize(stream.document);
}

describe('ParserStream cancellation', () => {
    it('returns the consumed offset, last complete token and partial document', () => {
        const input = '<!doctype html><html><body><p>Hello</p>';
        const stream = new ParserStream({ sourceCodeLocationInfo: true });

        stream.write(input);
        const result = stream.cancel();

        assert.strictEqual(result.consumedOffset, input.length);
        assert.strictEqual(result.document, stream.document);
        assert.ok(result.lastToken);
        assert.strictEqual(result.lastToken?.type, Token.TokenType.END_TAG);
        assert.strictEqual((result.lastToken as Token.TagToken).tagName, 'p');

        const html = collectText(stream);
        assert.include(html, '<p>Hello</p>');
        assert.strictEqual(stream.destroyed, true);
        // The stream-level accessors mirror the snapshot.
        assert.strictEqual(stream.consumedOffset, input.length);
        assert.strictEqual(stream.lastToken, result.lastToken);
    });

    it('counts UTF-16 code units and keeps a split surrogate pair at its start boundary', () => {
        const pair = '𝄞'; // U+1D11E -> two UTF-16 code units
        const before = '<body>';

        // Cancel after feeding only the high surrogate of a pair: the pending unit is not consumed.
        const dangling = new ParserStream();
        dangling.write(before + pair[0]);
        const danglingResult = dangling.cancel();
        assert.strictEqual(danglingResult.consumedOffset, before.length);
        assert.strictEqual(danglingResult.consumedOffset, (before + pair[0]).length - 1);

        // Feed the pair across two writes and cancel after the low surrogate.
        const paired = new ParserStream();
        paired.write(before + pair[0]);
        paired.write(pair[1] + '</body>');
        const pairedResult = paired.cancel();
        assert.strictEqual(pairedResult.consumedOffset, (before + pair + '</body>').length);
        assert.include(serialize(pairedResult.document), pair);
    });

    it('resolves entities, including references split across chunks', () => {
        const decoded = new ParserStream();
        decoded.write('<body>&amp; &copy; &#169; &not;</body>');
        const result = decoded.cancel();
        const html = serialize(result.document);
        assert.include(html, '&amp;'); // the literal '&' is re-escaped by the serializer
        assert.include(html, '©');
        assert.strictEqual(result.consumedOffset, '<body>&amp; &copy; &#169; &not;</body>'.length);

        const split = new ParserStream();
        split.write('<body>a&am');
        split.write('p;b</body>');
        const splitResult = split.cancel();
        const splitHtml = serialize(splitResult.document);
        // The split reference decodes to '&', which the serializer re-escapes as '&amp;'.
        assert.include(splitHtml, 'a&amp;b');
        assert.strictEqual(splitResult.consumedOffset, '<body>a&amp;b</body>'.length);
    });

    it('is stable across repeated cancel() and abort() calls', () => {
        const stream = new ParserStream();
        stream.write('<p>one</p>');

        const first = stream.cancel();
        const second = stream.cancel();
        const viaAbort = stream.abort();

        assert.strictEqual(second, first);
        assert.strictEqual(viaAbort, first);
        assert.doesNotThrow(() => stream.cancel());
        assert.doesNotThrow(() => stream.destroy());
    });

    it('produces the same snapshot when destroy() is used and caches it for cancel()', () => {
        const input = '<p>two</p>';
        const stream = new ParserStream();
        stream.write(input);

        stream.destroy();

        const result = stream.cancel();
        assert.strictEqual(result.consumedOffset, input.length);
        assert.ok(result.lastToken);
        assert.strictEqual((result.lastToken as Token.TagToken).tagName, 'p');
        assert.strictEqual(stream.cancel(), result);
    });

    it('emits the cancel event with the snapshot', () => {
        const stream = new ParserStream();
        const events: ParserStreamCancelResult[] = [];
        stream.on('cancel', (result) => events.push(result));

        const result = stream.cancel();

        assert.lengthOf(events, 1);
        assert.strictEqual(events[0], result);
    });

    it('stops immediately at a suspended script, discards the backpressure queue and releases buffers', () => {
        const stream = new ParserStream();
        let resumeScript: (() => void) | null = null;
        const documentWrites: string[] = [];

        stream.on('script', (_scriptElement, documentWrite, resume) => {
            resumeScript = resume;
            // The preview may still call document.write before cancelling.
            documentWrite('<span>from-document-write</span>');
            documentWrites.push('called');
        });

        const scriptChunk = '<html><body><script>var a = 1;</script>';
        stream.write(scriptChunk);

        // These chunks are queued in the Writable buffer because the script write is suspended.
        const queuedChunks = ['<p>q1</p>', '<p>q2</p>', '<p>q3</p>'];
        for (const chunk of queuedChunks) {
            stream.write(chunk);
        }

        const stateBefore = writableState(stream);
        assert.strictEqual(stateBefore.buffered.length, queuedChunks.length);

        const start = performance.now();
        const result = stream.cancel();
        const elapsed = performance.now() - start;
        assert.isBelow(elapsed, 100);

        // The pending queue and the tokenizer input buffer are released.
        const stateAfter = writableState(stream);
        assert.strictEqual(stateAfter.buffered.length, 0);
        assert.strictEqual(stream.writableLength, 0);
        assert.strictEqual(stream.parser.tokenizer.preprocessor.html, '');
        assert.strictEqual(stream.parser.tokenizer.preprocessor.droppedBufferSize, 0);

        // Offset stops at the last complete token (the script end tag).
        assert.strictEqual(result.consumedOffset, scriptChunk.length);
        assert.strictEqual(result.lastToken?.type, Token.TokenType.END_TAG);
        assert.strictEqual((result.lastToken as Token.TagToken).tagName, 'script');

        const html = serialize(result.document);
        assert.include(html, '<script>var a = 1;</script>');
        assert.notInclude(html, 'q1');
        assert.notInclude(html, 'q2');
        assert.notInclude(html, 'q3');
        // The queued document.write() insertion is dropped along with the pending queue.
        assert.notInclude(html, 'from-document-write');
        assert.deepEqual(documentWrites, ['called']);

        // The resume callback handed to the script listener is now a no-op.
        assert.doesNotThrow(() => resumeScript?.());
        assert.strictEqual(stream.cancel(), result);
    });

    it('supports cancel() invoked re-entrantly from the script listener', () => {
        const stream = new ParserStream();
        const captured: { result: ParserStreamCancelResult | null; resume: (() => void) | null } = {
            result: null,
            resume: null,
        };

        stream.on('script', (_scriptElement, _documentWrite, resume) => {
            captured.resume = resume;
            captured.result = stream.cancel();
            resume(); // must not resume the cancelled tokenizer
        });

        assert.doesNotThrow(() => stream.end('<script>x</script><p>tail-after-script</p>'));

        const result = captured.result;
        assert.ok(result);
        assert.strictEqual(result!.consumedOffset, '<script>x</script>'.length);
        assert.strictEqual((result!.lastToken as Token.TagToken).tagName, 'script');
        assert.notInclude(serialize(result!.document), 'tail-after-script');
        assert.strictEqual(stream.cancel(), result);
        assert.doesNotThrow(() => captured.resume?.());
    });

    it('keeps two interleaved parsers isolated when one is cancelled', async () => {
        const parserA = new ParserStream();
        const parserB = new ParserStream();

        parserA.on('script', (_el, _write, resume) => resume());
        parserB.on('script', (_el, _write, resume) => resume());

        // Interleave chunks of two independent streams up to the midpoint.
        parserA.write('<html><body><p>A1</p>');
        parserB.write('<html><body><p>B1</p>');
        await Promise.resolve();
        parserB.write('<p>B2</p>');
        await Promise.resolve();

        // Cancel A at its midpoint: its A2 chunk is never fed/processed.
        const cancelledA = parserA.cancel();

        // B is unaffected: feed its remaining chunk and finish normally.
        parserB.end('</body></html>');
        await finished(parserB);

        const htmlA = serialize(cancelledA.document);
        const htmlB = serialize(parserB.document);

        assert.include(htmlA, 'A1');
        assert.notInclude(htmlA, 'A2');
        assert.strictEqual(cancelledA.consumedOffset, '<html><body><p>A1</p>'.length);

        assert.include(htmlB, 'B1');
        assert.include(htmlB, 'B2');
        assert.ok(parserB.writableEnded);

        // Cancelling B afterwards yields its own stable snapshot.
        const cancelledB = parserB.cancel();
        assert.include(serialize(cancelledB.document), 'B1');
        assert.include(serialize(cancelledB.document), 'B2');
        assert.notStrictEqual(cancelledA, cancelledB);
    });

    it('covers backpressure, surrogate pairs, entities and a script pause in one interleaved pair', async () => {
        const rich =
            '<!doctype html><html><head><title>T</title></head><body>' +
            '<p>alpha &amp; beta &#169; 𝄞</p>' +
            '<script>var s = "a&amp;b 𝄞";</script>' +
            '<p>queued-late</p>';

        const slow = new ParserStream();
        const other = new ParserStream();
        const resumeSlow = { current: null as (() => void) | null };

        slow.on('script', (_el, documentWrite, resume) => {
            resumeSlow.current = resume;
            documentWrite('<!--dw-->');
        });

        // Feed the rich stream in small chunks, interleaved with the second parser.
        const chunkSize = 7;
        for (let i = 0; i < rich.length; i += chunkSize) {
            slow.write(rich.slice(i, i + chunkSize));
            other.write(`<i>${i}</i>`);
            if (i % 3 === 0) {
                await Promise.resolve();
            }
        }

        // The rich stream paused at its <script>; the tail chunk(s) after the pause are queued/held.
        const result = slow.cancel();
        resumeSlow.current?.();

        assert.ok(result.consumedOffset > 0);
        assert.ok(result.lastToken);
        const html = serialize(result.document);
        // Decoded text is re-escaped by the serializer; non-ASCII code points pass through.
        assert.include(html, 'alpha &amp; beta');
        assert.include(html, '©');
        assert.include(html, '𝄞');
        assert.include(html, '<script>var s = "a&amp;b 𝄞";</script>');
        assert.notInclude(html, 'queued-late');
        assert.notInclude(html, '<!--dw-->');
        assert.strictEqual(writableState(slow).buffered.length, 0);
        assert.strictEqual(slow.parser.tokenizer.preprocessor.html, '');

        // The interleaved parser completes normally and its output is independent.
        other.end();
        await finished(other);
        assert.include(serialize(other.document), '<i>0</i>');
    });

    it('keeps consumed offsets accurate at token boundaries when the preprocessor compacts aggressively', () => {
        const input = '<!doctype html><body><p>alpha &amp; beta gamma</p><p>beta</p></body>';
        const chunkSize = 5;
        // Stable cancellation points: immediately after every complete markup token.
        const cuts: number[] = [];
        for (let i = 0; i < input.length; i++) {
            if (input[i] === '>') {
                cuts.push(i + 1);
            }
        }
        cuts.push(input.length);

        for (const cut of cuts) {
            const stream = new ParserStream();
            stream.parser.tokenizer.preprocessor.bufferWaterline = 8;

            for (let i = 0; i < cut; i += chunkSize) {
                stream.write(input.slice(i, Math.min(i + chunkSize, cut)));
            }

            const result = stream.cancel();
            // Parsed chunks are compacted out of the buffer (waterline 8); the absolute frontier
            // must still equal the fed prefix length at these complete-token boundaries.
            assert.strictEqual(result.consumedOffset, cut, `offset at cut ${cut}`);
            assert.strictEqual(stream.consumedOffset, cut, `getter at cut ${cut}`);
        }
    });

    it('works when cancelled before any chunk was written', () => {
        const stream = new ParserStream();
        const result = stream.cancel();

        assert.strictEqual(result.consumedOffset, 0);
        assert.strictEqual(result.lastToken, null);
        assert.ok(result.document);
        assert.doesNotThrow(() => serialize(result.document));
        assert.strictEqual(stream.cancel(), result);
    });

    it('works for fragment streams and exposes the partial fragment', () => {
        const stream = ParserStream.getFragmentStream<DefaultTreeAdapterMap>(undefined);
        stream.write('<p>fragment text</p>');
        const result = stream.cancel();

        assert.strictEqual(result.consumedOffset, '<p>fragment text</p>'.length);
        assert.strictEqual((result.lastToken as Token.TagToken).tagName, 'p');
        assert.include(serialize(stream.getFragment()), 'fragment text');
        assert.strictEqual(stream.cancel(), result);
    });

    it('supports an AbortController-driven cancellation flow around a suspended script', () => {
        const controller = new AbortController();
        const stream = new ParserStream();
        const snapshots: ParserStreamCancelResult[] = [];

        stream.on('script', (_scriptElement, _documentWrite, resume) => {
            // The preview is waiting on an external resource; parsing stays suspended.
            void resume;
        });
        controller.signal.addEventListener('abort', () => {
            snapshots.push(stream.cancel());
        });

        stream.write('<html><body><script>pending</script>');
        stream.write('<p>queued-after-pause</p>');

        controller.abort();

        assert.lengthOf(snapshots, 1);
        const result = snapshots[0];
        assert.strictEqual(result.consumedOffset, '<html><body><script>pending</script>'.length);
        assert.include(serialize(result.document), '<script>pending</script>');
        assert.notInclude(serialize(result.document), 'queued-after-pause');
        // Abort signals may fire more than once; cancellation stays stable.
        controller.abort();
        assert.strictEqual(stream.cancel(), result);
    });

    it('does not change normal end() output compared with a one-shot parse', async () => {
        const input = '<!doctype html><html><body><p>Hello &amp; 𝄞</p><script>x</script></body></html>';
        const stream = new ParserStream();
        stream.on('script', (_el, _write, resume) => resume());

        stream.end(input);
        await finished(stream);

        assert.deepEqual(stream.document, parse(input));
    });

    it('keeps the release path fast for a large queued input', () => {
        // 64 MiB of compact repetitive markup, fed as many chunks behind a script pause.
        const unit = '<p>0123456789abcdef</p>'; // 25 UTF-16 units
        const targetBytes = 64 * 1024 * 1024;
        const repeats = Math.floor(targetBytes / unit.length);
        const bulk = unit.repeat(repeats);
        assert.isAbove(bulk.length * 2, targetBytes); // strings are UTF-16: ~2 bytes per unit

        const stream = new ParserStream();
        stream.on('script', () => {
            /* never resume: every later chunk stays queued */
        });

        stream.write('<html><body><script>pause</script>');

        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < bulk.length; offset += chunkSize) {
            stream.write(bulk.slice(offset, offset + chunkSize));
        }

        const queuedUnits = stream.writableLength;
        assert.isAbove(queuedUnits, targetBytes);

        if (typeof globalThis.gc === 'function') {
            globalThis.gc();
        }

        const start = performance.now();
        const result = stream.cancel();
        const elapsed = performance.now() - start;

        assert.isBelow(elapsed, 100);
        assert.strictEqual(writableState(stream).buffered.length, 0);
        assert.strictEqual(stream.parser.tokenizer.preprocessor.html, '');
        // Only the small prefix before the script was consumed; the 64 MiB bulk is unprocessed.
        assert.isBelow(result.consumedOffset, 64);
        assert.strictEqual(stream.cancel(), result);

        if (typeof globalThis.gc === 'function') {
            globalThis.gc();
        }
    });
});
