import { describe, expect, it } from 'vitest';
import { parse, serialize, CheckpointParser } from 'parse5';
import { ParserStream } from '../lib/index.js';

const STREAM_HTML = `<!doctype html><html><body>
<table><tr><td>cell &amp; co</td></tr></table>
<template><div>tpl</div></template>
<svg><circle r="2"/></svg>
<p title="q&quot;1">script-ish <script>var a = 1;</script> end</p>
</body></html>`;

function fixedChunks(input: string, size: number): string[] {
    const chunks: string[] = [];
    for (let i = 0; i < input.length; i += size) chunks.push(input.slice(i, i + size));
    return chunks;
}

describe('ParserStream checkpoints', () => {
    it('captures and restores a checkpoint between synchronous writes', () => {
        const chunks = fixedChunks(STREAM_HTML, 11);
        const mid = Math.floor(chunks.length / 2);
        const expected = serialize(parse(STREAM_HTML));

        const source = new ParserStream();
        source.parser.tokenizer.preprocessor.bufferWaterline = 8;

        for (let i = 0; i < mid; i++) {
            source.write(chunks[i]);
        }

        const checkpoint = source.checkpoint();

        expect(checkpoint).toBeDefined();
        expect(JSON.stringify(checkpoint.state).length).toBeLessThan(1024 * 1024);

        // Restore onto a fresh stream and consume only the suffix.
        const recovered = new ParserStream();
        recovered.parser.tokenizer.preprocessor.bufferWaterline = 8;
        recovered.restoreCheckpoint(checkpoint);

        for (let i = mid; i < chunks.length - 1; i++) {
            recovered.write(chunks[i]);
        }

        recovered.end(chunks[chunks.length - 1]);

        expect(serialize(recovered.document)).toBe(expected);

        // The same checkpoint also works through the standalone CheckpointParser entry.
        const viaCore = CheckpointParser.restore(checkpoint);
        for (let i = mid; i < chunks.length; i++) viaCore.write(chunks[i]);
        viaCore.end();

        expect(serialize(viaCore.document)).toBe(expected);
    });

    it('keeps ordinary ParserStream behavior unchanged without checkpoints', () => {
        const chunks = fixedChunks(STREAM_HTML, 4096);
        const stream = new ParserStream();

        for (const chunk of chunks.slice(0, -1)) stream.write(chunk);
        stream.end(chunks[chunks.length - 1]);

        expect(serialize(stream.document)).toBe(serialize(parse(STREAM_HTML)));
    });
});
