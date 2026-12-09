import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import {
    Checkpoint,
    CheckpointParser,
    IncrementalParser,
    Parser,
    createCheckpointParser,
    createParserCheckpoint,
    defaultTreeAdapter,
    parse,
    restoreParserCheckpoint,
    serialize,
    type DefaultTreeAdapterMap,
    type ParserError,
    type ParserOptions,
} from 'parse5';

function serialized(html: string): string {
    return serialize(parse(html));
}

function chunksOf(input: string, size: number): string[] {
    const chunks: string[] = [];
    for (let i = 0; i < input.length; i += size) {
        chunks.push(input.slice(i, i + size));
    }
    return chunks;
}

/** Feeds `chunks` to a fresh session and returns the serialized document. */
function runChunks(chunks: string[], options?: ParserOptions<DefaultTreeAdapterMap>): string {
    const session = new CheckpointParser<DefaultTreeAdapterMap>(options);
    for (const chunk of chunks) session.write(chunk);
    return serialize(session.end());
}

/**
 * Feeds the prefix up to `cut`, captures a checkpoint, restores a fresh session and feeds the
 * suffix. Returns the serialized restored tree and the checkpoint.
 */
function runWithCheckpointAt(
    html: string,
    cut: number,
    options?: ParserOptions<DefaultTreeAdapterMap>,
): {
    serialized: string;
    checkpoint: Checkpoint;
    session: CheckpointParser;
} {
    const session = new CheckpointParser<DefaultTreeAdapterMap>(options);
    session.write(html.slice(0, cut));
    const checkpoint = session.checkpoint();

    const restored = CheckpointParser.restore(checkpoint);
    restored.write(html.slice(cut));
    const document = restored.end();

    return { serialized: serialize(document), checkpoint, session };
}

/** Canonicalizes the default adapter tree together with source locations and template content. */
function canonicalWithLocations(node: unknown): unknown {
    if (node === null || typeof node !== 'object') return node;

    if (Array.isArray(node)) {
        return node.map((item) => canonicalWithLocations(item));
    }

    const object = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    for (const key of ['nodeName', 'tagName', 'name', 'data', 'value', 'mode']) {
        if (key in object) out[key] = object[key];
    }

    if ('attrs' in object) {
        out['attrs'] = object['attrs'];
    }

    // Distinguish an explicit `null` location (implicitly created nodes) from an absent key.
    out['loc'] = 'sourceCodeLocation' in object ? structuredClone(object['sourceCodeLocation'] ?? null) : undefined;

    if (object['tagName'] === 'template') {
        const content = defaultTreeAdapter.getTemplateContent(node as DefaultTreeAdapterMap['template']);
        if (content) out['templateContent'] = canonicalWithLocations(content);
    }

    if ('childNodes' in object) {
        out['children'] = (object['childNodes'] as unknown[]).map((child) => canonicalWithLocations(child));
    }

    return out;
}

const ADVERSARIAL_SNIPPETS: string[] = [
    '<!doctype html><html><head><title>T</title></head><body><p>Hi</p></body></html>',
    // Split inside a UTF-16 surrogate pair (emoji outside the BMP).
    '<p>before 😀 after</p>',
    // BMP multibyte characters.
    '<p>日本語テスト αβγ</p>',
    // Cut inside named/numeric character references in text.
    '<p>a &amp; b &copy; &#65; &#x41; &lt;done&gt;</p>',
    // Cut inside quoted attribute values (double and single quotes).
    '<div title="a &amp; b &quot;q&quot;" data-x=\'it&apos;s\'>text</div>',
    // Cut inside an unquoted attribute value and the tag name.
    '<img src=/img.png alt=hello width=10>',
    // Cut inside script data, including entity-like and less-than sequences.
    '<script>var a = 1; var s = "x"; if (a < 2) { // &amp; \n }</script>',
    // Rawtext / RCDATA elements.
    '<style>.a > .b { content: "</style>"; }</style>',
    '<textarea>line1\nline2 &amp; co</textarea>',
    '<title>Title &amp; caption</title>',
    // Table foster parenting and table correction.
    '<table>orphan before<tr><td>cell</td><th>head</th></tr>orphan after</table>',
    '<table><tbody><tr><td>a</td></tr></tbody></table>',
    // Template with table inside its content.
    '<template><div><span>t</span><table><tr><td>inside</td></tr></table></div></template>',
    // SVG and MathML foreign content with adjustments.
    '<svg viewBox="0 0 10 10"><g><circle cx="5" cy="5" r="4"/><foreignObject><div>fo &amp;</div></foreignObject></g></svg>',
    '<math><mrow><mi>x</mi><mo>+</mo><mn>2</mn></mrow></math>',
    // Comments and doctypes cut mid-token.
    '<!-- a comment with -- dashes and &amp; --><!DOCTYPE html PUBLIC "-//W3//EN" "x.dtd">',
    // Adoption agency / formatting reconstruction.
    '<p><b>bold <i>both</b> italic</i> tail</p>',
    // NUL characters and control-ish content.
    '<p>a\u0000b\u0000c</p><svg>\u0000\u0000\u0000</svg>',
    // Empty-ish and whitespace-only.
    '<p></p>',
    '   \n\t  ',
    '<ul><li>one<li>two<li>three</ul>',
];

describe('CheckpointParser public API', () => {
    it('exports the class, aliases and factory functions', () => {
        expect(CheckpointParser).toBe(IncrementalParser);
        expect(createCheckpointParser).toBeTypeOf('function');
        expect(createParserCheckpoint).toBeTypeOf('function');
        expect('checkpoint' in Parser.prototype).toBe(true);
        expect('restoreCheckpoint' in Parser.prototype).toBe(true);

        const session = createCheckpointParser();

        expect(session).toBeInstanceOf(CheckpointParser);
        expect(session.parser).toBeInstanceOf(Parser);
        expect(session.checkpoint()).toBeDefined();
    });

    it('rejects non-string chunks', () => {
        const session = new CheckpointParser();

        // @ts-expect-error runtime guard for non-string input
        expect(() => session.write(Buffer.from('<p>'))).toThrow(TypeError);
    });
});

describe('checkpoint equivalence to a single parse', () => {
    it('matches parse() for every possible cut of every adversarial snippet', () => {
        for (const html of ADVERSARIAL_SNIPPETS) {
            const expected = serialized(html);

            for (let cut = 0; cut <= html.length; cut++) {
                const { serialized: got } = runWithCheckpointAt(html, cut);

                expect(got, `cut ${cut} of ${JSON.stringify(html.slice(0, 80))}`).toBe(expected);
            }
        }
    }, 120_000);

    it('matches parse() for fixed 4 KiB-style chunk grids with shifted boundaries', () => {
        const html = ADVERSARIAL_SNIPPETS.join('\n');
        const expected = serialized(html);

        for (const size of [1, 2, 3, 7, 64, 257, 4095, 4096, 4097, 8192]) {
            const chunks = chunksOf(html, size);

            // No checkpoint: pure incremental feeding.
            expect(runChunks(chunks), `plain chunks size ${size}`).toBe(expected);

            // Checkpoint at every chunk boundary (restored session consumes only the suffix).
            for (let k = 1; k < chunks.length; k += size > 1024 ? 1 : 7) {
                const prefix = chunks.slice(0, k).join('');
                const cpSession = new CheckpointParser();
                cpSession.write(prefix);
                const cp = cpSession.checkpoint();

                const restored = CheckpointParser.restore(cp);
                for (let i = k; i < chunks.length; i++) restored.write(chunks[i]);

                expect(serialize(restored.end()), `checkpoint size ${size} at chunk ${k}`).toBe(expected);
            }
        }
    }, 120_000);

    it('handles cuts inside UTF-8 byte sequences via streaming TextDecoder', () => {
        const html = '<!doctype html><p>café 😀 日本語 &amp; <a title="q">x</a><script>var \u{1F600}=1;</script></p>';
        const bytes = Buffer.from(html, 'utf8');
        const expected = serialized(html);

        for (const shift of [0, 1, 2, 3, 5]) {
            const decoder = new TextDecoder('utf-8');
            const session = new CheckpointParser();
            let pos = 0;

            while (pos < bytes.length) {
                const size = pos === 0 ? 4096 - shift : 64;
                const end = Math.min(pos + size, bytes.length);
                const text = decoder.decode(bytes.subarray(pos, end), { stream: true });
                if (text) session.write(text);
                pos = end;
            }

            const tail = decoder.decode();
            if (tail) session.write(tail);

            expect(serialize(session.end()), `utf8 shift ${shift}`).toBe(expected);
        }
    });
});

describe('checkpoint repeatability and input consumption', () => {
    const html = ADVERSARIAL_SNIPPETS.slice(0, 12).join('\n');
    const expected = serialized(html);
    const chunks = chunksOf(html, 37);
    const mid = Math.floor(chunks.length / 2);

    function prefixLength(): number {
        return chunks.slice(0, mid).join('').length;
    }

    it('restores the same checkpoint repeatedly into independent sessions', () => {
        const source = new CheckpointParser();
        for (let i = 0; i < mid; i++) source.write(chunks[i]);
        const cp = source.checkpoint();

        expect(cp.offset).toBe(prefixLength());

        for (let attempt = 0; attempt < 3; attempt++) {
            const restored = CheckpointParser.restore(cp);

            expect(restored.offset).toBe(prefixLength());

            for (let i = mid; i < chunks.length; i++) restored.write(chunks[i]);

            expect(restored.offset).toBe(html.length);
            expect(serialize(restored.end()), `repeat restore ${attempt}`).toBe(expected);
        }

        // The checkpoint payload stays unchanged and reusable.
        expect(cp.offset).toBe(prefixLength());
        expect(JSON.stringify(cp.state)).toContain('"version":1');
    });

    it('supports restoring in place after the session continued past the checkpoint', () => {
        const session = new CheckpointParser();
        for (let i = 0; i < mid; i++) session.write(chunks[i]);
        const cp = session.checkpoint();

        session.write('<!-- this progress must be discarded by restore -->');

        expect(session.offset).toBeGreaterThan(cp.offset);

        session.restore(cp);

        expect(session.offset).toBe(cp.offset);

        for (let i = mid; i < chunks.length; i++) session.write(chunks[i]);

        expect(serialize(session.end())).toBe(expected);
    });

    it('works through raw Parser.checkpoint/restoreCheckpoint and standalone helpers', () => {
        const cut = Math.floor(html.length / 2);
        const parser = new Parser<DefaultTreeAdapterMap>();
        parser.tokenizer.write(html.slice(0, cut), false);

        const cp = createParserCheckpoint(parser);

        expect(cp).toBeInstanceOf(Checkpoint);
        expect(cp.toJSON()).toEqual(cp.state);

        const fresh = new Parser<DefaultTreeAdapterMap>();
        restoreParserCheckpoint(fresh, cp);
        fresh.tokenizer.write(html.slice(cut), true);

        expect(serialize(fresh.document)).toBe(expected);

        const viaPrototype = new Parser<DefaultTreeAdapterMap>();
        viaPrototype.tokenizer.write(html.slice(0, cut), false);
        const cp2 = viaPrototype.checkpoint();
        const target = new Parser<DefaultTreeAdapterMap>();
        target.restoreCheckpoint(cp2);
        target.tokenizer.write(html.slice(cut), true);

        expect(serialize(target.document)).toBe(expected);
    });
});

describe('deterministic errors and boundaries', () => {
    const html = [
        '<!doctype html><p title="bad">',
        '<table><tr><td>x</td><td>',
        '&nosuchentity; &#xZZ; <svg><bad/></svg>',
        '<script>var a = </script>',
        '<p\n',
    ].join('\n');

    it('reports the same parse errors (codes and absolute offsets) as one-shot parse', () => {
        const wholeErrors: ParserError[] = [];
        parse(html, { onParseError: (error) => wholeErrors.push(error) });

        const chunkedErrors: ParserError[] = [];
        const options = { onParseError: (error: ParserError) => chunkedErrors.push(error) };
        const chunks = chunksOf(html, 4096);
        const session = new CheckpointParser(options);
        for (const chunk of chunks) session.write(chunk);
        session.end();

        expect(chunkedErrors).toEqual(wholeErrors);

        // Checkpointed recovery routes prefix errors through the source session and suffix
        // errors through the restored session sharing the same error handler.
        const recoveredErrors: ParserError[] = [];
        const handler = (error: ParserError): void => {
            recoveredErrors.push(error);
        };

        const source = new CheckpointParser({ onParseError: handler });
        const cut = Math.floor(html.length / 2);
        source.write(html.slice(0, cut));
        const cp = source.checkpoint();
        const restored = CheckpointParser.restore(cp);
        restored.write(html.slice(cut));
        restored.end();

        expect(recoveredErrors).toEqual(wholeErrors);

        // Recovery boundary metadata is deterministic for the same cut.
        const again = runWithCheckpointAt(html, cut, { onParseError: handler });

        expect(again.checkpoint.state.offset).toBe(cut);
        expect(again.checkpoint.state.parserOffset).toBe(cp.state.parserOffset);
    });
});

describe('source location fidelity', () => {
    it('preserves locations and implicit-node null locations across checkpoint restore', () => {
        const html =
            '<!doctype html><html><body><table><tr><td>A</td><td title="q&quot;1">B</td></tr></table>' +
            '<template><div>t</div></template><svg><circle/></svg><p>café 😀 日本語</p></body></html>';
        const options: ParserOptions<DefaultTreeAdapterMap> = { sourceCodeLocationInfo: true };
        const expected = canonicalWithLocations(parse(html, options));

        for (const cut of [0, 1, 30, 70, 120, html.length]) {
            const session = new CheckpointParser(options);
            session.write(html.slice(0, cut));
            const cp = session.checkpoint();

            const restored = CheckpointParser.restore(cp);
            restored.write(html.slice(cut));
            const document = restored.end();

            expect(canonicalWithLocations(document), `location tree at cut ${cut}`).toEqual(expected);
        }
    });
});

describe('combined tree-construction coverage', () => {
    it('covers table foster parenting, template modes and SVG foreign content in one document', () => {
        const html = `<!doctype html>
<html><body>
<table>
  orphan text before rows
  <tbody>
    <tr><td>cell A</td><td title="q&quot;1">cell B</td></tr>
    <tr><td colspan="2">cell C &amp; D</td></tr>
  </tbody>
  orphan text after tbody
</table>
<template id="t">
  <table><tbody><tr><td>template cell</td></tr></tbody></table>
  <div>template div</div>
</template>
<svg xmlns="http://www.w3.org/2000/svg">
  <g><circle r="3"/></g>
  <foreignObject><div xmlns="http://www.w3.org/1999/xhtml">foreign &amp; text</div></foreignObject>
</svg>
<math><annotation-xml encoding="text/html"><p>html in math</p></annotation-xml></math>
<script>console.log("</script><script>x");</script>
<p>final &copy; paragraph</p>
</body></html>`;

        const expected = serialized(html);

        // Every cut around the structurally sensitive regions.
        const sensitiveMarkers = [
            '<table>',
            '<tbody>',
            '<tr>',
            '<template>',
            '<svg>',
            '<foreignObject>',
            '<math>',
            '<script>',
            '&amp;',
            'title="q',
        ];
        const cuts = new Set<number>([0, html.length]);
        for (const marker of sensitiveMarkers) {
            let from = 0;
            for (;;) {
                const idx = html.indexOf(marker, from);
                if (idx === -1) break;
                for (const delta of [-2, -1, 0, 1, marker.length, marker.length + 1]) {
                    const cut = idx + delta;
                    if (cut >= 0 && cut <= html.length) cuts.add(cut);
                }
                from = idx + marker.length;
            }
        }

        for (const cut of [...cuts].sort((a, b) => a - b)) {
            const { serialized: got } = runWithCheckpointAt(html, cut);

            expect(got, `sensitive cut ${cut}`).toBe(expected);
        }

        // And the 4 KiB grid.
        expect(runChunks(chunksOf(html, 4096))).toBe(expected);
    });
});

describe('two interleaved checkpoint parsers', () => {
    it('keeps two sessions and their checkpoints isolated when fed alternately', () => {
        // Table foster-parenting fixture (ADVERSARIAL_SNIPPETS[9]).
        const tableInput = ADVERSARIAL_SNIPPETS[9];
        // SVG + MathML foreign-content fixture (ADVERSARIAL_SNIPPETS[12]).
        const foreignInput = ADVERSARIAL_SNIPPETS[12];
        const tableChunks = chunksOf(tableInput, 13);
        const foreignChunks = chunksOf(foreignInput, 17);

        const parserA = new CheckpointParser();
        const parserB = new CheckpointParser();

        const aMid = Math.floor(tableChunks.length / 2);
        const bMid = Math.floor(foreignChunks.length / 2);

        // Interleave chunk writes A/B until both reach their checkpoint points.
        for (let i = 0; i < Math.max(aMid, bMid); i++) {
            if (i < aMid) parserA.write(tableChunks[i]);
            if (i < bMid) parserB.write(foreignChunks[i]);
        }

        const cpA = parserA.checkpoint();
        const cpB = parserB.checkpoint();

        // Continue the originals interleaved to completion as a cross-check.
        for (let i = aMid; i < tableChunks.length; i++) parserA.write(tableChunks[i]);
        for (let i = bMid; i < foreignChunks.length; i++) parserB.write(foreignChunks[i]);

        expect(serialize(parserA.end())).toBe(serialized(tableInput));
        expect(serialize(parserB.end())).toBe(serialized(foreignInput));

        // Restore both checkpoints into fresh sessions and feed suffixes interleaved.
        const recoveredA = CheckpointParser.restore(cpA);
        const recoveredB = CheckpointParser.restore(cpB);

        for (let i = aMid; i < tableChunks.length; i++) recoveredA.write(tableChunks[i]);
        for (let i = bMid; i < foreignChunks.length; i++) recoveredB.write(foreignChunks[i]);

        expect(serialize(recoveredA.end())).toBe(serialized(tableInput));
        expect(serialize(recoveredB.end())).toBe(serialized(foreignInput));

        // Cross-restoring is not supported/required, but checkpoints must not share state:
        // restoring cpA twice yields two independent identical trees.
        const secondA = CheckpointParser.restore(cpA);
        for (let i = aMid; i < tableChunks.length; i++) secondA.write(tableChunks[i]);

        expect(serialize(secondA.end())).toBe(serialized(tableInput));
    });
});

describe('empty chunks and cancellation', () => {
    it('treats empty writes as no-ops around checkpoints', () => {
        const html = '<p>hello</p>';
        const session = new CheckpointParser();
        session.write('');
        session.write('<p>');
        session.write('');
        session.checkpoint();
        session.write('hello');
        session.write('');
        session.write('</p>');
        session.write('');

        expect(serialize(session.end())).toBe(serialized(html));

        const cut = 5;
        const cpSession = new CheckpointParser();
        cpSession.write(html.slice(0, cut));
        cpSession.write('');
        const cp = cpSession.checkpoint();
        cpSession.write('');
        const restored = CheckpointParser.restore(cp);
        restored.write('');
        restored.write(html.slice(cut));
        restored.write('');

        expect(serialize(restored.end())).toBe(serialized(html));
    });

    it('keeps a captured checkpoint restorable after abort/cancel', () => {
        const html = '<table><tr><td>x</td></tr></table>';
        const session = new CheckpointParser();
        session.write('<table><tr><td>');
        const cp = session.checkpoint();

        session.abort();

        expect(session.isAborted).toBe(true);
        expect(() => session.write('x')).toThrow(/aborted/);
        expect(() => session.end()).toThrow(/aborted/);

        const recovered = CheckpointParser.restore(cp);
        recovered.write('x</td></tr></table>');

        expect(serialize(recovered.end())).toBe(serialized(html));

        // `cancel` is an alias and a fresh checkpoint still works after a cancelled session.
        const other = new CheckpointParser();
        other.write('<svg><circle/></svg>');
        const cp2 = other.checkpoint();
        other.cancel();
        const recovered2 = CheckpointParser.restore(cp2);
        recovered2.end();

        expect(serialize(recovered2.document)).toBe(serialized('<svg><circle/></svg>'));
    });
});

/** Builds a deterministic ~5.6 MiB table-heavy document with the required feature mix. */
function buildLargeSample(): string {
    const parts: string[] = [
        '<!doctype html><html><head><meta charset="utf-8"><title>large checkpoint sample</title></head><body>',
        '<table><thead><tr><th>#</th><th>name</th><th>note</th></tr></thead><tbody>',
    ];

    const rowCount = 45_000;
    for (let r = 0; r < rowCount; r++) {
        parts.push(
            `<tr><td>${r}</td><td title="cell ${r} &amp; &quot;q&quot;">item-${r}-αβγ-😀</td>` +
                `<td>note ${r} &copy; <b>bold</b></td></tr>`,
        );
        if (r % 100 === 0) {
            parts.push(`<tr><td colspan="3">section ${r}</td></tr>table orphan ${r} 日本語<span>x</span>`);
        }
    }

    parts.push('</tbody></table>');

    for (let t = 0; t < 120; t++) {
        parts.push(
            `<template id="t${t}"><div><table><tr><td>t${t}</td></tr></table>` +
                `<svg><circle r="2"/><text>Ω${t}</text></svg></div></template>`,
        );
    }

    for (let s = 0; s < 200; s++) {
        parts.push(
            `<svg><g><rect width="2" height="2"/></g><foreignObject><div>fo ${s} &amp;</div></foreignObject></svg>`,
        );
    }

    for (let a = 0; a < 300; a++) {
        parts.push(`<p title="q${a} &amp; &#65;">para ${a} &#128512;</p>`);
    }

    parts.push('</body></html>');
    return parts.join('');
}

describe('5.6 MiB throughput and checkpoint bounds', () => {
    const largeHtml = buildLargeSample();
    const largeBytes = Buffer.byteLength(largeHtml, 'utf8');

    it('is a ~5.6 MiB sample', () => {
        expect(largeBytes).toBeGreaterThan(5.4 * 1024 * 1024);
    });

    it('feeds 4 KiB chunks within 1.5s, keeps checkpoint control state under 1 MiB and matches parse', () => {
        const chunks = chunksOf(largeHtml, 4096);
        const expected = serialize(parse(largeHtml));

        const started = performance.now();
        const session = new CheckpointParser();
        for (const chunk of chunks) session.write(chunk);
        const document = session.end();
        const feedMs = performance.now() - started;

        expect(feedMs).toBeLessThan(1500);
        expect(serialize(document)).toBe(expected);

        // Checkpoint at the midpoint of the chunk grid.
        const mid = Math.floor(chunks.length / 2);
        const midSession = new CheckpointParser();
        for (let i = 0; i < mid; i++) midSession.write(chunks[i]);
        const cp = midSession.checkpoint();

        const stateJson = JSON.stringify(cp.state);

        expect(Buffer.byteLength(stateJson, 'utf8')).toBeLessThan(1024 * 1024);
        // The tokenizer's retained working buffer is bounded (dense markup triggers drops);
        // the checkpoint never stores the consumed full input.
        expect(cp.snapshot.preprocessorState.html.length).toBeLessThan(256 * 1024);
        expect(cp.offset).toBe(chunks.slice(0, mid).join('').length);

        // Recover and consume only the suffix.
        const recovered = CheckpointParser.restore(cp);
        for (let i = mid; i < chunks.length; i++) recovered.write(chunks[i]);

        expect(serialize(recovered.end())).toBe(expected);
    }, 30_000);
});
