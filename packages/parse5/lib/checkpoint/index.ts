import { Parser, type ParserOptions } from '../parser/index.js';
import type { DefaultTreeAdapterMap } from '../tree-adapters/default.js';
import type { TreeAdapterTypeMap } from '../tree-adapters/interface.js';
import { applyCheckpoint, captureCheckpoint, type CapturedCheckpoint, type CheckpointStateInfo } from './snapshot.js';

/**
 * A recoverable parsing checkpoint captured by {@link CheckpointParser.checkpoint}.
 *
 * The handle is an in-process snapshot: it retains the parser's machine state and an
 * independent clone of the partially built tree, but never the consumed input. The compact
 * {@link Checkpoint.toJSON} payload (and {@link Checkpoint.state}) is the bounded control
 * state used for size checks and diagnostics.
 *
 * The same checkpoint can be restored any number of times; every restoration yields an
 * independent parser session at the captured boundary.
 */
export class Checkpoint<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap> {
    /** @internal Snapshot data used by {@link CheckpointParser.restore}. */
    readonly snapshot: CapturedCheckpoint<T>;

    /** The normalized options of the captured session (tree adapter and error handler kept). */
    readonly options: ParserOptions<T>;

    /** @internal */
    constructor(snapshot: CapturedCheckpoint<T>) {
        this.snapshot = snapshot;
        this.options = snapshot.options;
    }

    /** Total UTF-16 code units fed to the session at the checkpoint boundary. */
    get offset(): number {
        return this.snapshot.offset;
    }

    /** Parse5's absolute parser offset at the boundary (stable across chunk splits). */
    get parserOffset(): number {
        return this.snapshot.info.parserOffset;
    }

    /** Compact, JSON-safe machine-state description (never includes the DOM tree). */
    get state(): CheckpointStateInfo {
        return this.snapshot.info;
    }

    /** JSON representation of the compact control state. */
    toJSON(): CheckpointStateInfo {
        return this.snapshot.info;
    }
}

/**
 * Incremental HTML parser with recoverable checkpoints.
 *
 * Feed network blocks with {@link CheckpointParser.write}, capture a boundary with
 * {@link CheckpointParser.checkpoint}, and resume from a checkpoint with
 * {@link CheckpointParser.restore} (in place) or the static {@link CheckpointParser.restore}
 * (a fresh independent session). Input already consumed before a checkpoint is never re-fed:
 * restoration reconstructs the parser and its tree from the snapshot.
 *
 * @example
 *
 * ```ts
 * import { CheckpointParser } from 'parse5';
 *
 * const parser = new CheckpointParser();
 * for (const block of blocks) parser.write(block);
 * const cp = parser.checkpoint();
 *
 * // Recover a fresh session at the checkpoint and continue with later blocks only.
 * const recovered = CheckpointParser.restore(cp);
 * for (const block of laterBlocks) recovered.write(block);
 * const document = recovered.end();
 * ```
 */
export class CheckpointParser<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap> {
    /** The underlying parse5 tree parser. */
    readonly parser: Parser<T>;

    private fedCodeUnits = 0;
    private aborted = false;

    constructor(options?: ParserOptions<T>) {
        this.parser = new Parser<T>(options);
    }

    /**
     * Feeds a chunk of HTML. Chunks may split anywhere, including inside a UTF-16 surrogate
     * pair, a character reference, an attribute value or a `script` element; the tokenizer
     * retains the unfinished state until the next chunk.
     */
    write(chunk: string): this {
        if (typeof chunk !== 'string') {
            throw new TypeError('CheckpointParser can work only with string chunks.');
        }

        if (this.aborted) {
            throw new Error('CheckpointParser has been aborted; restore a checkpoint to continue.');
        }

        this.fedCodeUnits += chunk.length;
        this.parser.tokenizer.write(chunk, false);
        return this;
    }

    /**
     * Feeds the final chunk (if any) and finishes parsing. Returns the resulting document.
     * Calling `end()` without an argument flushes the end-of-input marker.
     */
    end(chunk?: string): T['document'] {
        if (this.aborted) {
            throw new Error('CheckpointParser has been aborted; restore a checkpoint to continue.');
        }

        if (this.parser.stopped) {
            return this.parser.document;
        }

        if (chunk === undefined) {
            this.parser.tokenizer.write('', true);
        } else {
            if (typeof chunk !== 'string') {
                throw new TypeError('CheckpointParser can work only with string chunks.');
            }

            this.fedCodeUnits += chunk.length;
            this.parser.tokenizer.write(chunk, true);
        }

        return this.parser.document;
    }

    /** The document built so far (and the final document after {@link end}). */
    get document(): T['document'] {
        return this.parser.document;
    }

    /** Total UTF-16 code units fed to this session. */
    get offset(): number {
        return this.fedCodeUnits;
    }

    /** Whether {@link abort} was called. */
    get isAborted(): boolean {
        return this.aborted;
    }

    /**
     * Captures a recoverable checkpoint at the current quiescent boundary. The checkpoint can
     * be restored repeatedly and does not retain the consumed input.
     */
    checkpoint(): Checkpoint<T> {
        return new Checkpoint<T>(captureCheckpoint(this.parser, this.fedCodeUnits));
    }

    /**
     * Restores this session to the given checkpoint in place, replacing its tree and parser
     * state. The checkpoint itself is not consumed and can be restored again afterwards.
     */
    restore(checkpoint: Checkpoint<T>): this {
        applyCheckpoint(this.parser, checkpoint.snapshot);
        this.fedCodeUnits = checkpoint.offset;
        this.aborted = false;
        return this;
    }

    /**
     * Aborts the session. Parsing stops and further `write`/`end` calls throw; checkpoints
     * captured before the abort remain fully restorable via {@link CheckpointParser.restore}.
     */
    abort(): void {
        this.aborted = true;
        this.parser.tokenizer.pause();
    }

    /** Alias for {@link abort}. */
    cancel(): void {
        this.abort();
    }

    /**
     * Creates a fresh session restored from a checkpoint. The checkpoint is cloned into an
     * independent tree, so restoring the same checkpoint multiple times yields independent
     * parsers that produce identical results.
     */
    static restore<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap>(
        checkpoint: Checkpoint<T>,
        options?: ParserOptions<T>,
    ): CheckpointParser<T> {
        const session = new CheckpointParser<T>(options ?? checkpoint.options);
        session.restore(checkpoint);
        return session;
    }
}

/** Creates a new {@link CheckpointParser} with the given options. */
export function createCheckpointParser<T extends TreeAdapterTypeMap = DefaultTreeAdapterMap>(
    options?: ParserOptions<T>,
): CheckpointParser<T> {
    return new CheckpointParser<T>(options);
}

/**
 * Creates a checkpoint directly from a raw {@link Parser} instance (for users driving the
 * tokenizer themselves).
 */
export function createParserCheckpoint<T extends TreeAdapterTypeMap>(parser: Parser<T>): Checkpoint<T> {
    return new Checkpoint<T>(captureCheckpoint(parser));
}

/** Restores a checkpoint onto an existing raw {@link Parser} instance. */
export function restoreParserCheckpoint<T extends TreeAdapterTypeMap>(
    parser: Parser<T>,
    checkpoint: Checkpoint<T>,
): Parser<T> {
    applyCheckpoint(parser, checkpoint.snapshot);
    return parser;
}

// Convenience aliases for the most common naming of the incremental session.
export { CheckpointParser as IncrementalParser };
export { createCheckpointParser as createIncrementalParser };

// Expose checkpoint/restore directly on `Parser` as well, so code that already drives a raw
// `Parser` can capture and recover without switching classes. The augmentation is additive and
// does not change `Parser.parse` or the existing streaming APIs.
declare module '../parser/index.js' {
    interface Parser<T extends TreeAdapterTypeMap> {
        checkpoint(): Checkpoint<T>;
        restoreCheckpoint(checkpoint: Checkpoint<T>): this;
        restore(checkpoint: Checkpoint<T>): this;
    }
}

Parser.prototype.checkpoint = function checkpoint<T extends TreeAdapterTypeMap>(this: Parser<T>): Checkpoint<T> {
    return createParserCheckpoint(this);
};

Parser.prototype.restoreCheckpoint = function restoreCheckpoint<T extends TreeAdapterTypeMap>(
    this: Parser<T>,
    checkpoint: Checkpoint<T>,
): Parser<T> {
    restoreParserCheckpoint(this, checkpoint);
    return this;
};

Parser.prototype.restore = function restore<T extends TreeAdapterTypeMap>(
    this: Parser<T>,
    checkpoint: Checkpoint<T>,
): Parser<T> {
    return this.restoreCheckpoint(checkpoint);
};

// Re-export the compact state type for consumers that inspect checkpoint metadata.
export type { CheckpointStateInfo } from './snapshot.js';
