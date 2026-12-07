// SPDX-License-Identifier: EUPL-1.2
// session authoring-cost metrics: reads a pi session transcript (JSONL)
// and reports the tokens/time/tool-calls spent in the session, split at
// a boundary event (a tool call writing a given file) so the arm's
// authoring cost separates from the platform/toolchain work that
// preceded it in the same session.
//
// Counters (per slice and total):
//   turns      assistant API turns
//   toolCalls  tool invocations
//   in/out/reasoning tokens (provider-reported usage)
//   api-time   sum of reported API durations (the machine's think time;
//              human wall time includes idle gaps and is reported raw)
//   cost       provider-reported cost when present
//
// The split boundary for the slice-1 arm: the first Write/Edit of
// benchmark/uxnflo/graph.fbp — everything after it is arm authoring
// (graph + harness script + pipeline bring-up), everything before it is
// toolchain work that amortizes across all graphs.
//
// Usage: node scripts/session-metrics.mjs [transcript.jsonl]
//   defaults to PI_SESSION_FILE
import fs from 'node:fs';

const file = process.argv[2] ?? process.env.PI_SESSION_FILE;
if (!file) { console.log('no transcript given (set PI_SESSION_FILE or pass a path)'); process.exit(1); }

const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
const entries = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

const BOUNDARY = 'benchmark/uxnflo/graph.fbp';

const blank = () => ({ turns: 0, toolCalls: 0, in: 0, out: 0, reasoning: 0, apiMs: 0, cost: 0 });
const SLICES = { pre: blank(), post: blank() };
let boundaryTs = null;
let firstTs = null, lastTs = null;
let compactions = 0;

const sliceFor = (ts) => (boundaryTs !== null && ts >= boundaryTs ? 'post' : 'pre');

for (const d of entries) {
  const ts = d.timestamp ? Date.parse(d.timestamp) ?? d.timestamp : null;
  if (ts && firstTs === null) firstTs = ts;
  if (ts) lastTs = ts;
  if (d.type === 'compaction') compactions++;
  if (d.type !== 'message') continue;
  const m = d.message ?? {};
  const slice = sliceFor(ts);
  if (m.role === 'assistant') {
    const s = SLICES[slice];
    s.turns++;
    const u = m.usage ?? {};
    s.in += u.input ?? 0;
    s.out += (u.output ?? 0) + (u.reasoning ?? 0);
    s.apiMs += m.durationMs ?? 0;
    s.cost += u.cost?.total ?? 0;
    for (const c of m.content ?? []) {
      if (c?.type === 'toolCall') {
        s.toolCalls++;
        // the boundary: the first write of the arm's graph source
        if (boundaryTs === null) {
          const args = JSON.stringify(c.arguments ?? '');
          if ((c.name === 'write' || c.name === 'edit') && args.includes(BOUNDARY)) {
            boundaryTs = ts;
            // re-slice this message: it straddles the boundary, count it
            // as authoring (the turn that wrote the graph is authoring)
            s.in -= u.input ?? 0; s.out -= (u.output ?? 0) + (u.reasoning ?? 0);
            s.apiMs -= m.durationMs ?? 0; s.cost -= u.cost?.total ?? 0; s.turns--; s.toolCalls--;
            const p2 = SLICES.post;
            p2.turns++; p2.in += u.input ?? 0; p2.out += (u.output ?? 0) + (u.reasoning ?? 0);
            p2.apiMs += m.durationMs ?? 0; p2.cost += u.cost?.total ?? 0; p2.toolCalls++;
          }
        }
      }
    }
  }
}

const fmtK = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));
const fmtMs = (ms) => {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600), mnt = Math.floor((s % 3600) / 60);
  return `${h}h${String(mnt).padStart(2, '0')}m`;
};
const row = (label, s) => {
  console.log(
    pad(label, 22) +
    pad(s.turns, 8) + pad(s.toolCalls, 11) +
    pad(fmtK(s.in), 12) + pad(fmtK(s.out), 16) +
    pad(fmtMs(s.apiMs), 12) + '$' + s.cost.toFixed(2),
  );
};
const pad = (s, n) => String(s).padEnd(n);

console.log('session authoring-cost metrics (provider-reported usage)');
console.log('model: glm-5.3-flash, reasoning high — session ' + (firstTs ? new Date(firstTs).toISOString().slice(0, 16) : '?') + ' -> ' + (lastTs ? new Date(lastTs).toISOString().slice(0, 16) : '?'));
console.log('split boundary: first write of ' + BOUNDARY);
console.log('compactions: ' + compactions + ' (context resets — input tokens undercount prior context)');
console.log(
  pad('slice', 22) + pad('turns', 8) + pad('toolCalls', 11) +
  pad('in-tokens', 12) + pad('out+reason', 16) + pad('api-time', 12) + 'cost',
);
console.log('-'.repeat(86));
row('toolchain (pre)', SLICES.pre);
row('arm authoring (post)', SLICES.post);
const total = { turns: SLICES.pre.turns + SLICES.post.turns, toolCalls: SLICES.pre.toolCalls + SLICES.post.toolCalls, in: SLICES.pre.in + SLICES.post.in, out: SLICES.pre.out + SLICES.post.out, apiMs: SLICES.pre.apiMs + SLICES.post.apiMs, cost: SLICES.pre.cost + SLICES.post.cost };
console.log('-'.repeat(86));
row('session total', total);
const wallH = ((lastTs - firstTs) / 3600000).toFixed(1);
console.log(`\nwall span: ${wallH}h (includes idle; api-time is the machine's actual think time)`);
console.log('caveat: the toolchain slice built fbpc/graphc fixes that amortize across ALL graphs — the arm slice is the per-graph authoring cost the benchmark records');
