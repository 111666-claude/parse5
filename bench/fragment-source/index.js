/*
 * Acceptance benchmark for `parseFragmentWithSource` (UID 289).
 *
 * Verifies, on a ~16 MiB table-context fragment:
 *   1. The new entry (with source locations) completes within 5 s.
 *   2. The feature's extra live memory over `parseFragment` with locations is <= 128 MiB
 *      (measured in isolated child processes with GC).
 *   3. With location info disabled, the new entry is within 5 % of `parseFragment`.
 *
 * Run after building: `npm run build && node bench/fragment-source/index.js`
 * or via `npm run bench:fragment-source`.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseFragment, parseFragmentWithSource, getSourcePosition } from '../../packages/parse5/dist/index.js';

const MB = 1024 * 1024;
const BUDGET_MS = 5000;
const EXTRA_MEMORY_LIMIT_MB = 128;
const NO_LOCATION_REGRESSION = 1.05;
const FRAGMENT_TARGET = 16 * MB;

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

const ROW_UNIT = '<tr><td>cell data &amp; more</td><td><b>bold</b></td></tr>';

function buildTableFragment(targetBytes) {
    const wrapperLength = '<tbody></tbody>'.length;
    const rows = Math.max(1, Math.floor((targetBytes - wrapperLength) / ROW_UNIT.length));
    return `<tbody>${ROW_UNIT.repeat(rows)}</tbody>`;
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function timeIt(fn) {
    const start = performance.now();
    const result = fn();
    return { elapsed: performance.now() - start, result };
}

function getTableContext() {
    return parseFragment('<table></table>', { sourceCodeLocationInfo: true }).childNodes[0];
}

// Child-process memory mode: `node --expose-gc bench/fragment-source/index.js --mem=<scenario>`.
const memMode = process.argv.find((arg) => arg.startsWith('--mem='))?.slice(6);

if (memMode) {
    const fragment = buildTableFragment(FRAGMENT_TARGET);
    const context = getTableContext();
    const base = getSourcePosition('<table>' + fragment + '</table>', '<table>'.length);

    globalThis.gc?.();
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();

    let retained;
    if (memMode === 'baseline-loc') {
        retained = parseFragment(context, fragment, { sourceCodeLocationInfo: true });
    } else if (memMode === 'source-rel') {
        retained = parseFragmentWithSource(context, fragment, {
            sourceStart: base,
            sourceCodeLocationInfo: true,
        });
    } else if (memMode === 'source-remap') {
        retained = parseFragmentWithSource(context, fragment, { sourceStart: base, remapLocations: true });
    } else {
        throw new Error(`Unknown --mem scenario: ${memMode}`);
    }

    const elapsed = performance.now() - started;
    globalThis.gc?.();
    const mem = process.memoryUsage();

    // Keep the result alive until the report is printed.
    void retained;

    console.log(
        JSON.stringify({
            scenario: memMode,
            elapsedMs: Number(elapsed.toFixed(1)),
            heapBeforeMb: Number((heapBefore / MB).toFixed(1)),
            heapUsedMb: Number((mem.heapUsed / MB).toFixed(1)),
            rssMb: Number((mem.rss / MB).toFixed(1)),
        }),
    );
    process.exit(0);
}

function runMemoryChild(scenario) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), `--mem=${scenario}`], {
            cwd: repoRoot,
            stdio: ['ignore', 'pipe', 'inherit'],
        });

        let stdout = '';
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
        });
        child.on('error', reject);
        child.on('exit', (code) => {
            if (code !== 0) {
                reject(new Error(`Memory child ${scenario} exited with code ${code}`));
                return;
            }

            const line = stdout
                .trim()
                .split('\n')
                .find((entry) => entry.startsWith('{'));
            resolve(JSON.parse(line));
        });
    });
}

async function main() {
    const fragment = buildTableFragment(FRAGMENT_TARGET);
    console.log(`Fragment size: ${(fragment.length / MB).toFixed(2)} MiB (${fragment.length} UTF-16 units)`);

    const context = getTableContext();

    // Warm up V8 and the regex/string paths with a smaller fragment.
    const warmup = buildTableFragment(1 * MB);
    parseFragment(context, warmup, { sourceCodeLocationInfo: false });
    parseFragmentWithSource(context, warmup, { sourceCodeLocationInfo: false });
    globalThis.gc?.();

    // --- Criterion 2a: location-off overhead <= 5 % ---
    const baselineOff = [];
    const sourceOff = [];
    const pairs = 4;

    for (let i = 0; i < pairs; i++) {
        // Alternate order to balance scheduling/GC drift.
        if (i % 2 === 0) {
            baselineOff.push(timeIt(() => parseFragment(context, fragment, { sourceCodeLocationInfo: false })).elapsed);
            globalThis.gc?.();
            sourceOff.push(
                timeIt(() => parseFragmentWithSource(context, fragment, { sourceCodeLocationInfo: false })).elapsed,
            );
            globalThis.gc?.();
        } else {
            sourceOff.push(
                timeIt(() => parseFragmentWithSource(context, fragment, { sourceCodeLocationInfo: false })).elapsed,
            );
            globalThis.gc?.();
            baselineOff.push(timeIt(() => parseFragment(context, fragment, { sourceCodeLocationInfo: false })).elapsed);
            globalThis.gc?.();
        }
    }

    const baselineMedian = median(baselineOff);
    const sourceOffMedian = median(sourceOff);
    const offRatio = sourceOffMedian / baselineMedian;

    console.log('\n[location off] median parseFragment:      ' + `${baselineMedian.toFixed(0)} ms`);
    console.log('[location off] median parseFragmentWithSource: ' + `${sourceOffMedian.toFixed(0)} ms`);
    console.log(`[location off] overhead ratio: ${offRatio.toFixed(3)} (limit ${NO_LOCATION_REGRESSION})`);

    // --- Criterion 2b: 16 MiB with locations on completes within 5 s ---
    const composedDoc = `<table>${fragment}</table>`;
    const base = getSourcePosition(composedDoc, '<table>'.length);

    const relativeRun = timeIt(() =>
        parseFragmentWithSource(context, fragment, { sourceStart: base, sourceCodeLocationInfo: true }),
    );
    const remapRun = timeIt(() =>
        parseFragmentWithSource(context, fragment, { sourceStart: base, remapLocations: true }),
    );

    // Functional spot check: the first row maps back to its exact source range.
    const spot = relativeRun.result;
    const tbody = spot.fragment.childNodes[0];
    const tr = tbody.childNodes[0];
    const relativeTrLoc = tr.sourceCodeLocation;
    const mappedTrLoc = spot.source.mapLocation(relativeTrLoc);
    const expectedRow = ROW_UNIT;
    const spotOk =
        fragment.slice(relativeTrLoc.startOffset, relativeTrLoc.endOffset) === expectedRow &&
        composedDoc.slice(mappedTrLoc.startOffset, mappedTrLoc.endOffset) === expectedRow;

    console.log(`\n[locations on, relative] ${relativeRun.elapsed.toFixed(0)} ms (budget ${BUDGET_MS} ms)`);
    console.log(`[locations on, remapped] ${remapRun.elapsed.toFixed(0)} ms (budget ${BUDGET_MS} ms)`);
    console.log(`[spot check] first row mapping exact: ${spotOk}`);

    // --- Criterion 2c: extra memory <= 128 MiB (isolated processes) ---
    const memReports = await Promise.all([
        runMemoryChild('baseline-loc'),
        runMemoryChild('source-rel'),
        runMemoryChild('source-remap'),
    ]);

    const memByScenario = Object.fromEntries(memReports.map((report) => [report.scenario, report]));
    const baselineHeap = memByScenario['baseline-loc'].heapUsedMb;
    const extraRel = memByScenario['source-rel'].heapUsedMb - baselineHeap;
    const extraRemap = memByScenario['source-remap'].heapUsedMb - baselineHeap;

    console.log('\n[memory, GC + retained result]');
    for (const report of memReports) {
        console.log(
            `  ${report.scenario.padEnd(16)} heap=${report.heapUsedMb.toFixed(1).padStart(8)} MiB  rss=${report.rssMb.toFixed(1).padStart(8)} MiB  time=${report.elapsedMs.toFixed(0)} ms`,
        );
    }
    console.log(
        `  extra heap vs parseFragment(loc): relative=${extraRel.toFixed(1)} MiB, remap=${extraRemap.toFixed(1)} MiB (limit ${EXTRA_MEMORY_LIMIT_MB})`,
    );

    // --- Verdict ---
    const failures = [];

    if (offRatio > NO_LOCATION_REGRESSION) {
        const regressionPct = ((offRatio - 1) * 100).toFixed(1);
        failures.push(`location-off regression ${regressionPct}% exceeds 5% (ratio ${offRatio.toFixed(3)})`);
    }
    if (relativeRun.elapsed > BUDGET_MS)
        failures.push(`relative run took ${relativeRun.elapsed.toFixed(0)} ms > ${BUDGET_MS} ms`);
    if (remapRun.elapsed > BUDGET_MS)
        failures.push(`remap run took ${remapRun.elapsed.toFixed(0)} ms > ${BUDGET_MS} ms`);
    if (!spotOk) failures.push('first-row range spot check failed');
    if (extraRel > EXTRA_MEMORY_LIMIT_MB)
        failures.push(`extra relative memory ${extraRel.toFixed(1)} MiB > ${EXTRA_MEMORY_LIMIT_MB} MiB`);
    if (extraRemap > EXTRA_MEMORY_LIMIT_MB)
        failures.push(`extra remap memory ${extraRemap.toFixed(1)} MiB > ${EXTRA_MEMORY_LIMIT_MB} MiB`);

    console.log('\n========================================');
    if (failures.length === 0) {
        console.log('PASS: all fragment-source performance/memory acceptance checks.');
    } else {
        console.log('FAIL:');
        for (const failure of failures) console.log(`  - ${failure}`);
        process.exitCode = 1;
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
